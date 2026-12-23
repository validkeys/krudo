import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { call, serve } from '../src/daemon.js'
import { main, verbs } from '../src/index.js'
import { evidenceImportsVerb } from '../src/evidenceimports.js'
import { evidenceCallersVerb, evidenceImplementationsVerb, evidenceSearchVerb } from '../src/evidencesource.js'
import { recallSearchVerb } from '../src/recall.js'
import { agentLspAnswers, answersFile, stdioCommand } from './sourcestub.js'
import { designVerbs } from '../src/design.js'
import { saveDesign } from '../src/designstore.js'
import { type RuleLintResult, ruleLintVerb } from '../src/rulelint.js'
import { skillLintVerb, skillListVerb, skillShowVerb } from '../src/skill.js'

// ---------------------------------------------------------------------------
// A fixture repository with one uncommitted violation
// ---------------------------------------------------------------------------

const krudoBin = join(import.meta.dirname, '../bin/krudo.mjs')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-parity-'))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const fixture = (): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
  write(
    root,
    'krudo/architecture/rules.yaml',
    `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`
  )
  write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
  write(root, 'internal/domain/order.go', 'package domain\n\nvar _ = 1\n')
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
  // The violation is in the working tree only, so it is new.
  write(
    root,
    'internal/domain/order.go',
    'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n'
  )
  return root
}

/** Runs the CLI with stdout and stderr captured and returns what it printed on stdout. */
const throughCli = async (args: ReadonlyArray<string>, cwd: string): Promise<{ exit: number; stdout: string }> => {
  let stdout = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const exit = await main(args, cwd)
  vi.restoreAllMocks()
  return { exit, stdout }
}

const execFileAsync = promisify(execFile)

interface ChildRun {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Runs the real binary as a user would: no VITEST, CI or KRUDO_DAEMON in its
 * environment, so it routes through the daemon on `socket` when one answers.
 * Asynchronous on purpose: the daemon of the test runs in this process's
 * event loop, which a synchronous spawn would freeze.
 */
const throughDaemon = async (socket: string, args: ReadonlyArray<string>, cwd: string): Promise<ChildRun> => {
  const env = { ...(process.env as Record<string, string | undefined>) }
  for (const key of ['VITEST', 'CI', 'KRUDO_DAEMON', 'KRUDO_SESSION']) delete env[key]
  return execFileAsync('node', [krudoBin, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...env, KRUDO_SOCKET: socket }
  }).then(
    ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
    (error: Error & { code?: number | string; stdout?: string; stderr?: string }): ChildRun => ({
      status: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? ''
    })
  )
}

describe('the CLI through the daemon prints what the in-process CLI prints (P1)', () => {
  it('--json prints JSON, no flag prints the text, and a usage error prints only diagnostics', async () => {
    const root = fixture()
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      // In-process reference.
      vi.stubEnv('KRUDO_DAEMON', 'off')
      const inProcess = await ruleLintVerb.run(['--json', '--root', root], root)
      vi.unstubAllEnvs()

      // Through the daemon: --json.
      const json = await throughDaemon(socket, ['rule', 'lint', '--json', '--root', root], root)
      expect(json.status, json.stderr).toBe(1)
      expect(JSON.parse(json.stdout)).toEqual(inProcess.result)

      // Through the daemon: the text.
      const text = await throughDaemon(socket, ['rule', 'lint', '--root', root], root)
      expect(text.status, text.stderr).toBe(1)
      expect(text.stdout).toContain('internal/domain/order.go:3  domain/internal/storage')
      expect(text.stdout).toContain('coverage: go 1 import resolved')

      // Through the daemon: a usage error prints nothing on stdout, the diagnostic on stderr.
      const usage = await throughDaemon(socket, ['rule', 'lint', 'a', 'b', '--root', root], root)
      expect(usage.status).toBe(2)
      expect(usage.stdout).toBe('')
      expect(usage.stderr).toContain('at most one path')
      // The daemon really answered: it opened a session for the fixture.
      // macOS hands out /var/... where the daemon resolves /private/var/...
      expect(daemon.sessions().map((s) => s.root)).toEqual([realpathSync(root)])
    } finally {
      await daemon.close()
    }
  }, 90_000)
})

describe('one verb, three doors (P1): krudo rule lint', () => {
  it('the CLI --json, the verb, the daemon and MCP answer the same result', async () => {
    const root = fixture()

    // The verb itself.
    const verb = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(verb.exit).toBe(1)
    expect((verb.result as { findings: ReadonlyArray<unknown> }).findings).toHaveLength(1)

    // The CLI.
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['rule', 'lint', '--json', '--root', root], root)
    expect(cli.exit).toBe(1)
    expect(JSON.parse(cli.stdout)).toEqual(verb.result)

    // The daemon.
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const response = await call({ id: 1, verb: 'rule_lint', args: ['--json', '--root', root], cwd: root }, { socket })
      expect(response.exit).toBe(1)
      expect(response.result).toEqual(verb.result)
    } finally {
      await daemon.close()
    }

    // MCP, through the real binary.
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    try {
      const listed = (await client.listTools()).tools.find((t) => t.name === 'krudo_rule_lint')
      expect(listed?.annotations?.readOnlyHint).toBe(true)
      expect(listed?.description).toMatch(/^Deterministic checks, re-runnable at head\. Never calls a model\./)
      const answer = await client.callTool({ name: 'krudo_rule_lint', arguments: { root } })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toEqual(verb.result)
    } finally {
      await client.close().catch(() => {})
    }
  }, 60_000)

  it('the CLI prints the text when --json is not given, and the exit is the same', async () => {
    const root = fixture()
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['rule', 'lint', '--root', root], root)
    expect(cli.exit).toBe(1)
    expect(cli.stdout).toContain('internal/domain/order.go:3  domain/internal/storage')
    expect(cli.stdout).toContain('coverage: go 1 import resolved')
  })

  it('a path is relative to the current directory on every door; one outside the krudo root, or not there, is a usage error', async () => {
    const root = fixture()
    const inside = join(root, 'internal')
    const go = { imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 }

    // The verb itself, run from a folder of the krudo root: the path is relative to where the command ran.
    const verb = await ruleLintVerb.run(['--json', 'domain'], inside)
    expect(verb.exit).toBe(1)
    const result = verb.result as RuleLintResult
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/order.go'])
    expect(result.coverage).toEqual([{ language: 'go', files: 1, ...go }])
    // `.` is that folder.
    const dot = await ruleLintVerb.run(['--json', '.'], inside)
    expect(dot.exit).toBe(1)
    expect((dot.result as RuleLintResult).coverage).toEqual([{ language: 'go', files: 2, ...go }])

    // The CLI, in process, from the same folder.
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['rule', 'lint', 'domain', '--json'], inside)
    expect(cli.exit).toBe(1)
    expect(JSON.parse(cli.stdout)).toEqual(verb.result)

    // The daemon, and the real binary through it from the folder: --json is honoured, and the text is byte for byte.
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call({ id: 1, verb: 'rule_lint', args: ['--json', 'domain'], cwd: inside }, { socket })
      expect(called.exit).toBe(1)
      expect(called.result).toEqual(verb.result)
      const json = await throughDaemon(socket, ['rule', 'lint', 'domain', '--json'], inside)
      expect(json.status, json.stderr).toBe(1)
      expect(JSON.parse(json.stdout)).toEqual(verb.result)
      const text = await throughDaemon(socket, ['rule', 'lint', 'domain'], inside)
      expect(text.status, text.stderr).toBe(1)
      expect(text.stdout).toBe(`\n${verb.text}\n`)
      // A path outside the krudo root, or one that is not there, is a usage error on this door too: nothing on stdout.
      const elsewhere = scratch()
      const outside = await throughDaemon(socket, ['rule', 'lint', elsewhere], inside)
      expect(outside.status).toBe(2)
      expect(outside.stdout).toBe('')
      expect(outside.stderr).toContain('is outside the krudo root')
      // Read from the folder the command ran in, as on the other doors.
      const missing = await throughDaemon(socket, ['rule', 'lint', 'nope'], inside)
      expect(missing.status).toBe(2)
      expect(missing.stdout).toBe('')
      expect(missing.stderr).toContain('nothing at internal/nope under the krudo root')

      // MCP, the server started in the folder: the path is relative to where the server runs.
      const transport = new StdioClientTransport({
        command: 'node',
        args: [krudoBin, 'daemon', 'mcp'],
        env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
        cwd: inside,
        stderr: 'pipe'
      })
      const client = new Client({ name: 'test', version: '0.0.0' })
      await client.connect(transport)
      try {
        const answer = await client.callTool({ name: 'krudo_rule_lint', arguments: { path: 'domain' } })
        expect(answer.isError).toBeFalsy()
        expect(answer.structuredContent).toEqual(verb.result)
        const refused = await client.callTool({ name: 'krudo_rule_lint', arguments: { path: elsewhere } })
        expect(refused.isError).toBe(true)
        const content = refused.content as Array<{ text?: string }>
        expect(content[0]!.text).toContain('is outside the krudo root')
      } finally {
        await client.close().catch(() => {})
      }
    } finally {
      await daemon.close()
    }
  }, 120_000)

  it('a usage error through MCP is an error answer, not a crash', async () => {
    const root = scratch()
    write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    try {
      const answer = await client.callTool({ name: 'krudo_rule_lint', arguments: {} })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      const parsed = JSON.parse(content[0]!.text!) as Record<string, unknown>
      expect(parsed['error']).toBe(true)
      expect(parsed['blocked']).toBeUndefined()
      expect(content[0]!.text).toContain('krudo/architecture/rules.yaml')
    } finally {
      await client.close().catch(() => {})
    }
  }, 60_000)
})

// ---------------------------------------------------------------------------
// A project with skills in every root, one bad file and two bindings
// ---------------------------------------------------------------------------

const skillFile = (name: string, description: string, body: string): string =>
  ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n')

const skillsProject = (): string => {
  const root = scratch()
  write(root, 'package.json', '{"name":"@test/pkg","type":"module"}\n')
  write(
    root,
    'krudo/skills/ship-it/SKILL.md',
    skillFile('ship-it', 'Use before a release.', 'Ship only what is green.')
  )
  write(root, '.agents/skills/krudo-done/SKILL.md', skillFile('krudo-done', 'From .agents.', 'Done from .agents.'))
  write(root, '.claude/skills/broken/SKILL.md', 'no frontmatter here')
  write(root, 'krudo.config.ts', `export default { runners: [], skills: { review: 'ship-it', planner: 'nope' } }\n`)
  const userHome = scratch()
  write(userHome, 'mine/SKILL.md', skillFile('mine', 'Mine alone.', '# Mine\n\nOnly mine.'))
  vi.stubEnv('KRUDO_SKILLS_HOME', userHome)
  return root
}

// Each skill verb with the first line its tool's description derives from the verb (P8).
const reads = 'Reads. Never calls a model.'
const skillCalls = [
  { tool: 'krudo_skill_list', verb: 'skill_list', args: [], firstLine: reads, run: skillListVerb.run },
  { tool: 'krudo_skill_show', verb: 'skill_show', args: ['ship-it'], firstLine: reads, run: skillShowVerb.run },
  {
    tool: 'krudo_skill_lint',
    verb: 'skill_lint',
    args: [],
    firstLine: 'Deterministic checks, re-runnable at head. Never calls a model.',
    run: skillLintVerb.run
  }
]

describe('one verb, three doors (P1): krudo skill list, skill show and skill lint', () => {
  it('the CLI --json, the verb, the daemon and MCP answer the same result', async () => {
    const root = skillsProject()

    // The daemon, and the real binary routed through it.
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      for (const { verb, args, run } of skillCalls) {
        const own = [...args, '--root', root]
        // The verb itself is the reference.
        const reference = await run([...own, '--json'], root)
        expect(reference.diagnostics, verb).toEqual([])

        // The CLI, in process.
        vi.stubEnv('KRUDO_DAEMON', 'off')
        vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
        const cli = await throughCli(['skill', verb.slice('skill_'.length), '--json', ...own], root)
        expect(cli.exit, verb).toBe(reference.exit)
        expect(JSON.parse(cli.stdout), verb).toEqual(reference.result)

        // The daemon.
        const called = await call({ id: 1, verb, args: [...own, '--json'], cwd: root }, { socket })
        expect(called.exit, verb).toBe(reference.exit)
        expect(called.result, verb).toEqual(reference.result)

        // The real binary through the daemon door: --json is honoured, and the text when it is not given.
        const [noun, name] = ['skill', verb.slice('skill_'.length)]
        const json = await throughDaemon(socket, [noun, name, '--json', ...own], root)
        expect(json.status, `${verb}: ${json.stderr}`).toBe(reference.exit)
        expect(JSON.parse(json.stdout), verb).toEqual(reference.result)
        const text = await throughDaemon(socket, [noun, name, ...own], root)
        expect(text.status, verb).toBe(reference.exit)
        expect(text.stdout, verb).toBe(reference.text.includes('\n') ? `\n${reference.text}\n` : `${reference.text}\n`)
      }
      expect(daemon.sessions().map((s) => s.root)).toEqual([realpathSync(root)])
    } finally {
      await daemon.close()
    }
  }, 90_000)

  it('MCP answers the same result for each tool, and a name that resolves to nothing is an error answer', async () => {
    const root = skillsProject()
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    try {
      for (const { tool, args, firstLine, run } of skillCalls) {
        const reference = await run([...args, '--root', root], root)
        const answer = await client.callTool({
          name: tool,
          arguments: { root, ...(args.length > 0 ? { name: args[0] } : {}) }
        })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
        // The first line of the description is the one the verb derives.
        const listed = (await client.listTools()).tools.find((t) => t.name === tool)!
        expect(listed.description?.split('\n')[0], tool).toBe(firstLine)
        expect(listed.annotations?.readOnlyHint, tool).toBe(true)
      }
      const missing = await client.callTool({ name: 'krudo_skill_show', arguments: { name: 'no-such-skill' } })
      expect(missing.isError).toBe(true)
      const content = missing.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({ error: true })
      expect(content[0]!.text).toContain('krudo skill list')
    } finally {
      await client.close().catch(() => {})
    }
  }, 60_000)
})

// ---------------------------------------------------------------------------
// A TypeScript project: one import placed, one a package, one a tsconfig path alias
// ---------------------------------------------------------------------------

const tsProject = (): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n')
  write(root, 'src/app/storage.ts', 'export const store = 1\n')
  write(
    root,
    'src/app/order.ts',
    "import react from 'react'\nimport { store } from './storage.js'\nimport { config } from '@/config'\n"
  )
  return root
}

const evidenceArgs = (root: string): ReadonlyArray<string> => ['--root', root, 'src/app/order.ts']

describe('one verb, three doors (P1): krudo evidence imports', () => {
  it('the CLI --json, the verb, the daemon, the real binary through it, and MCP answer the same result', async () => {
    const root = tsProject()

    // The verb itself is the reference.
    const own = evidenceArgs(root)
    const reference = await evidenceImportsVerb.run([...own, '--json'], root)
    expect(reference.exit).toBe(1)
    expect(reference.diagnostics).toEqual([])
    expect(reference.result.imports).toHaveLength(3)

    // The CLI, in process.
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['evidence', 'imports', '--json', ...own], root)
    expect(cli.exit).toBe(1)
    expect(JSON.parse(cli.stdout)).toEqual(reference.result)

    // The daemon, and the real binary routed through it: --json is honoured, and the text is byte for byte.
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call({ id: 1, verb: 'evidence_imports', args: [...own, '--json'], cwd: root }, { socket })
      expect(called.exit).toBe(1)
      expect(called.result).toEqual(reference.result)
      const json = await throughDaemon(socket, ['evidence', 'imports', '--json', ...own], root)
      expect(json.status, json.stderr).toBe(1)
      expect(JSON.parse(json.stdout)).toEqual(reference.result)
      const text = await throughDaemon(socket, ['evidence', 'imports', ...own], root)
      expect(text.status, text.stderr).toBe(1)
      expect(text.stdout).toBe(`\n${reference.text}\n`)
      const usage = await throughDaemon(socket, ['evidence', 'imports', '--root', root], root)
      expect(usage.status).toBe(2)
      expect(usage.stdout).toBe('')
      expect(usage.stderr).toContain('evidence imports takes one path')
    } finally {
      await daemon.close()
    }

    // MCP, through the real binary.
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    try {
      const listed = (await client.listTools()).tools.find((t) => t.name === 'krudo_evidence_imports')!
      expect(listed.annotations?.readOnlyHint).toBe(true)
      expect(listed.description?.split('\n')[0]).toBe('A question about code or memory. Never calls a model.')
      const answer = await client.callTool({
        name: 'krudo_evidence_imports',
        arguments: { root, path: 'src/app/order.ts' }
      })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toEqual(reference.result)
      // A path the schema refuses never reaches the verb; one the verb refuses comes back as an error answer, and the server keeps serving.
      const refused = await client.callTool({ name: 'krudo_evidence_imports', arguments: { root } })
      expect(refused.isError).toBe(true)
      const outside = await client.callTool({
        name: 'krudo_evidence_imports',
        arguments: { root, path: '../elsewhere.ts' }
      })
      expect(outside.isError).toBe(true)
      const content = outside.content as Array<{ text?: string }>
      expect(content[0]!.text).toContain('is outside the krudo root')
      const again = await client.callTool({
        name: 'krudo_evidence_imports',
        arguments: { root, path: 'src/app/storage.ts' }
      })
      expect(again.isError).toBeFalsy()
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)
})

// ---------------------------------------------------------------------------
// A polyglot tree: Go, TypeScript, Python, Java and Kotlin break the same rule
// ---------------------------------------------------------------------------

const POLYGLOT: Record<string, string> = {
  'go.mod': 'module github.com/x/mod\n',
  'krudo/architecture/rules.yaml': `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**", "**/internal/domain/**"]
    forbid_import:
      - targets: ["internal/**"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`,
  'internal/storage/store.go': 'package storage\n',
  'internal/storage/store.ts': 'export const x = 1\n',
  'internal/storage/__init__.py': '',
  'internal/storage/repo.py': 'X = 1\n',
  'src/main/java/com/x/mod/internal/storage/Store.java': 'package com.x.mod.internal.storage;\npublic class Store {}\n',
  'src/main/kotlin/com/x/mod/internal/storage/Repo.kt': 'package com.x.mod.internal.storage\n',
  'internal/domain/order.go': 'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n',
  'internal/domain/order.ts': "import { x } from '../storage/store.js'\n",
  'internal/domain/order.py': 'from ..storage.repo import X\n',
  'src/main/java/com/x/mod/internal/domain/Order.java':
    'package com.x.mod.internal.domain;\nimport com.x.mod.internal.storage.Store;\npublic class Order {}\n',
  'src/main/kotlin/com/x/mod/internal/domain/Order.kt':
    'package com.x.mod.internal.domain\nimport com.x.mod.internal.storage.*\n'
}

const polyglot = (): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  for (const [path, text] of Object.entries(POLYGLOT)) write(root, path, text)
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
  git(root, 'branch', '-q', '-m', 'trunk')
  return root
}

describe('one verb, three doors (P1): krudo rule lint over five languages', () => {
  it('every door gives the same findings, in the five languages, and twenty-eight tools are served', async () => {
    const root = polyglot()
    const reference = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(reference.exit).toBe(1)
    const result = reference.result as RuleLintResult
    expect(result.coverage.map((c) => c.language)).toEqual(['go', 'ts', 'python', 'java', 'kotlin'])
    expect(result.findings).toHaveLength(5)

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['rule', 'lint', '--json', '--root', root], root)
    expect(cli.exit).toBe(1)
    expect(JSON.parse(cli.stdout)).toEqual(reference.result)

    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call({ id: 1, verb: 'rule_lint', args: ['--json', '--root', root], cwd: root }, { socket })
      expect(called.result).toEqual(reference.result)
      const text = await throughDaemon(socket, ['rule', 'lint', '--root', root], root)
      expect(text.status).toBe(1)
      expect(text.stdout).toBe(`\n${reference.text}\n`)
    } finally {
      await daemon.close()
    }

    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    try {
      const tools = (await client.listTools()).tools
      expect(tools).toHaveLength(28)
      expect(tools.slice(13, 22).map((t) => t.name)).toEqual([
        'krudo_rule_lint',
        'krudo_skill_list',
        'krudo_skill_show',
        'krudo_skill_lint',
        'krudo_evidence_imports',
        'krudo_evidence_callers',
        'krudo_evidence_implementations',
        'krudo_evidence_search',
        'krudo_recall_search'
      ])
      const answer = await client.callTool({ name: 'krudo_rule_lint', arguments: { root } })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toEqual(reference.result)
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)
})

// ---------------------------------------------------------------------------
// A project with one stub source, and a brief with a passed-over gap
// ---------------------------------------------------------------------------

/** A git repository with a TypeScript file, agent-lsp as a stub source named in krudo.config.ts, and a brief. */
const sourcedProject = (): { root: string; home: string } => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'package.json', '{"name":"@x/mod","type":"module"}\n')
  write(
    root,
    'src/app/cart.ts',
    '// The sum of a cart.\n\nexport const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n'
  )
  const answers = answersFile(agentLspAnswers())
  write(
    root,
    'krudo.config.ts',
    `export default { runners: [], designs: { sources: { agentLsp: ${JSON.stringify(stdioCommand('agent-lsp', answers))} } } }\n`
  )
  mkdirSync(join(root, 'krudo', 'briefs'), { recursive: true })
  write(
    root,
    'krudo/briefs/b_a1b2c3d4e5f6.json',
    JSON.stringify({
      id: 'b_a1b2c3d4e5f6',
      package: '@x/mod',
      openedAt: '2026-12-20T08:00:00.000Z',
      state: 'frozen',
      text: 'Let a shopper add items',
      rounds: [],
      questions: [],
      requirements: [],
      overlapping: [],
      proposals: [
        {
          n: 1,
          sentence: 'A shopper cannot add more than the stock allows',
          kind: 'limit-reached',
          feature: 'Shopping cart',
          why: '',
          status: 'passed-over',
          passedOverReason: 'Not worth a claim'
        }
      ],
      changeRequests: [],
      applied: [],
      ruleOverrides: []
    })
  )
  const home = scratch()
  vi.stubEnv('KRUDO_MEMORY_HOME', home)
  return { root, home }
}

/** Each new verb: its tool, its command, what its tool is given, and what its verb is given for it. */
const sourceCalls = [
  {
    tool: 'krudo_evidence_callers',
    verb: 'evidence_callers',
    command: ['evidence', 'callers'],
    input: { symbol: 'total' },
    args: ['total'],
    run: evidenceCallersVerb.run
  },
  {
    tool: 'krudo_evidence_implementations',
    verb: 'evidence_implementations',
    command: ['evidence', 'implementations'],
    input: { interface: 'Store' },
    args: ['Store'],
    run: evidenceImplementationsVerb.run
  },
  {
    tool: 'krudo_evidence_search',
    verb: 'evidence_search',
    command: ['evidence', 'search'],
    input: { query: 'ord' },
    args: ['ord'],
    run: evidenceSearchVerb.run
  },
  {
    tool: 'krudo_recall_search',
    verb: 'recall_search',
    command: ['recall', 'search'],
    input: { query: 'stock' },
    args: ['stock'],
    run: recallSearchVerb.run
  }
]

describe('one verb, three doors (P1): krudo evidence callers, implementations, search and krudo recall search', () => {
  it('the CLI --json, the verb, the daemon, the real binary through it, and MCP answer the same result', async () => {
    const { root } = sourcedProject()
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      for (const { verb, command, args, run } of sourceCalls) {
        const own = ['--root', root, ...args]
        // The verb itself is the reference.
        const reference = await run([...own, '--json'], root)
        expect(reference.diagnostics, verb).toEqual([])

        // The CLI, in process.
        vi.stubEnv('KRUDO_DAEMON', 'off')
        vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
        const cli = await throughCli([...command, '--json', ...own], root)
        expect(cli.exit, verb).toBe(reference.exit)
        expect(JSON.parse(cli.stdout), verb).toEqual(reference.result)

        // The daemon, and the real binary routed through it: --json is honoured, and the text is byte for byte.
        const called = await call({ id: 1, verb, args: [...own, '--json'], cwd: root }, { socket })
        expect(called.exit, verb).toBe(reference.exit)
        expect(called.result, verb).toEqual(reference.result)
        const json = await throughDaemon(socket, [...command, '--json', ...own], root)
        expect(json.status, `${verb}: ${json.stderr}`).toBe(reference.exit)
        expect(JSON.parse(json.stdout), verb).toEqual(reference.result)
        const text = await throughDaemon(socket, [...command, ...own], root)
        expect(text.status, verb).toBe(reference.exit)
        expect(text.stdout, verb).toBe(`\n${reference.text}\n`)
      }
      expect(daemon.sessions().map((s) => s.root)).toEqual([realpathSync(root)])
    } finally {
      await daemon.close()
    }

    // MCP, through the real binary.
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    try {
      for (const { tool, verb, input, args, run } of sourceCalls) {
        const reference = await run(['--root', root, ...args], root)
        const answer = await client.callTool({ name: tool, arguments: { root, ...input } })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
        // The first line of the description is the one the verb derives (P8).
        const listed = (await client.listTools()).tools.find((t) => t.name === tool)!
        expect(listed.description?.split('\n')[0], tool).toBe('A question about code or memory. Never calls a model.')
        expect(listed.annotations?.readOnlyHint, tool).toBe(true)
        expect(verb, tool).toBe(tool.replace(/^krudo_/, ''))
      }
      // A call the schema refuses never reaches the verb; the server keeps serving.
      const refused = await client.callTool({ name: 'krudo_evidence_callers', arguments: { root } })
      expect(refused.isError).toBe(true)
      const again = await client.callTool({
        name: 'krudo_recall_search',
        arguments: { root, query: 'stock', tag: 'Shopping cart' }
      })
      expect(again.isError).toBeFalsy()
      expect((again.structuredContent as { hits: ReadonlyArray<unknown> }).hits).toHaveLength(1)
    } finally {
      await client.close().catch(() => {})
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// The design noun: a krudo root with the rules and a clean domain
// ---------------------------------------------------------------------------

const DESIGN_GOAL = 'Keep the domain clean'

/** A git repository on `main` with the rules file and a domain that keeps them: a design can be proposed, linted and agreed over it. */
const designRoot = (): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
  write(
    root,
    'krudo/architecture/rules.yaml',
    `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`
  )
  write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
  write(root, 'internal/domain/order.go', 'package domain\n\nvar _ = 1\n')
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
  return root
}

const PROPOSAL = {
  summary: 'The domain gets a Save port.',
  interfaces: [
    {
      name: 'Save',
      signature: 'Save(key string): Promise<void>',
      path: 'internal/domain/order.go',
      new: false,
      callers: 1,
      rules: ['domain/internal/storage']
    }
  ],
  phases: [
    {
      name: 'Port',
      goal: 'The domain saves through a port.',
      tasks: [{ id: 'T1', title: 'Declare the port', paths: [{ path: 'internal/domain/order.go', new: false }] }]
    }
  ],
  decisions: []
}

/** A design already written, as `design open` would have left it, with its shape agreed. */
const writtenDesign = (root: string, state: 'proposed' | 'shape-agreed'): string => {
  const id = 'd_0123456789ab'
  saveDesign(root, {
    id,
    goal: DESIGN_GOAL,
    openedAt: '2026-12-22T10:00:00.000Z',
    baseCommit: 'none',
    source: 'planner',
    state,
    summary: PROPOSAL.summary,
    decisions: [],
    interfaces: PROPOSAL.interfaces,
    phases: PROPOSAL.phases
  })
  return id
}

/** A design id and the paths that hold it differ from one run to the next; everything else must be the same on every door. */
const moduloId = (json: string): string => json.replace(/d_[0-9a-f]{12}/g, 'd_X')

const replayOf = (answer: unknown): void => {
  const file = join(scratch(), 'replay.json')
  writeFileSync(file, JSON.stringify({ answers: Array(8).fill(answer) }))
  vi.stubEnv('KRUDO_MODEL_REPLAY', file)
}

const mcpClient = async (cwd: string) => {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [krudoBin, 'daemon', 'mcp'],
    env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
    cwd,
    stderr: 'pipe'
  })
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(transport)
  return client
}

describe('one verb, three doors (P1): krudo design open, list, lint, agree, review and import', () => {
  it('open answers the same design on the verb, the CLI and MCP, a scripted Planner through the replay file, modulo the id', async () => {
    replayOf(PROPOSAL)
    const root = designRoot()
    const verb = await designVerbs.open.run(['--json', '--root', root, DESIGN_GOAL], root)
    // No source is configured: the blast-radius gate cannot run, and the design is still written.
    expect(verb.exit).toBe(1)
    expect((verb.result as { design: string }).design).toMatch(/^d_[0-9a-f]{12}$/)

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['design', 'open', '--json', '--root', root, DESIGN_GOAL], root)
    expect(cli.exit).toBe(1)
    expect(moduloId(cli.stdout.trimEnd())).toBe(moduloId(JSON.stringify(verb.result, null, 2)))

    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_design_open', arguments: { root, goal: DESIGN_GOAL } })
      expect(answer.isError).toBeFalsy()
      expect(moduloId(JSON.stringify(answer.structuredContent, null, 2))).toBe(
        moduloId(JSON.stringify(verb.result, null, 2))
      )
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)

  it('with no model behind it, open is refused the same way in process and through the daemon, and nothing is written', async () => {
    const root = designRoot()
    const verb = await designVerbs.open.run(['--json', '--root', root, DESIGN_GOAL], root)
    expect(verb.exit).toBe(1)
    expect(verb.diagnostics.join('\n')).toContain('the Planner refused')
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call(
        { id: 1, verb: 'design_open', args: ['--json', '--root', root, DESIGN_GOAL], cwd: root },
        { socket }
      )
      expect(called.exit).toBe(1)
      expect(called.result).toEqual(verb.result)
      expect(called.diagnostics.join('\n')).toContain('the Planner refused')
      const binary = await throughDaemon(socket, ['design', 'open', '--json', '--root', root, DESIGN_GOAL], root)
      expect(binary.status).toBe(1)
      expect(JSON.parse(binary.stdout)).toEqual(verb.result)
    } finally {
      await daemon.close()
    }
    expect(existsSync(join(root, 'krudo', 'designs'))).toBe(false)
  }, 90_000)

  it('list, lint and a refused agree are the same on every door; the text through the daemon is byte for byte', async () => {
    const root = designRoot()
    const id = writtenDesign(root, 'proposed')
    const own = ['--root', root]
    const calls = [
      { tool: 'krudo_design_list', verb: 'design_list', command: ['design', 'list'], args: [...own], input: { root } },
      {
        tool: 'krudo_design_lint',
        verb: 'design_lint',
        command: ['design', 'lint'],
        args: [...own, id],
        input: { root, design: id }
      },
      {
        tool: 'krudo_design_agree',
        verb: 'design_agree',
        command: ['design', 'agree'],
        args: [...own, id, 'shape'],
        input: { root, design: id, part: 'shape' }
      }
    ]
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      for (const { verb, command, args } of calls) {
        const reference = await verbs[verb]!.run([...args, '--json'], root)
        // A list is not a check: it exits 0. The lint and the agreement meet an unverified check and exit 1.
        expect(reference.exit, verb).toBe(verb === 'design_list' ? 0 : 1)
        vi.stubEnv('KRUDO_DAEMON', 'off')
        vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
        const cli = await throughCli([...command, '--json', ...args], root)
        expect(cli.exit, verb).toBe(reference.exit)
        expect(JSON.parse(cli.stdout), verb).toEqual(reference.result)
        const called = await call({ id: 1, verb, args: [...args, '--json'], cwd: root }, { socket })
        expect(called.result, verb).toEqual(reference.result)
        const json = await throughDaemon(socket, [...command, '--json', ...args], root)
        expect(json.status, `${verb}: ${json.stderr}`).toBe(reference.exit)
        expect(JSON.parse(json.stdout), verb).toEqual(reference.result)
        const text = await throughDaemon(socket, [...command, ...args], root)
        expect(text.status, verb).toBe(reference.exit)
        expect(text.stdout, verb).toBe(`\n${reference.text}\n`)
      }
    } finally {
      await daemon.close()
    }
    // MCP: the read tools answer as the verb does; the gated one never runs without the user.
    const client = await mcpClient(root)
    try {
      for (const { tool, input, verb, args } of calls) {
        if (verb === 'design_agree') {
          const gated = await client.callTool({ name: tool, arguments: input })
          expect(gated.isError).toBe(true)
          const told = JSON.parse((gated.content as Array<{ text?: string }>)[0]!.text!) as {
            blocked?: boolean
            next?: string
          }
          expect(told).toMatchObject({ blocked: true })
          expect(told.next).toContain(`krudo design agree`)
          expect(told.next).toContain(`${id} shape`)
          continue
        }
        const reference = await verbs[verb]!.run([...args, '--json'], root)
        const answer = await client.callTool({ name: tool, arguments: input })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
      }
      const tools = (await client.listTools()).tools
      expect(tools).toHaveLength(28)
      expect(tools.slice(22).map((t) => t.name)).toEqual([
        'krudo_design_open',
        'krudo_design_list',
        'krudo_design_lint',
        'krudo_design_agree',
        'krudo_design_review',
        'krudo_design_import'
      ])
    } finally {
      await client.close().catch(() => {})
    }
  }, 180_000)

  it('review needs the shape agreed on every door (exit 2); agreed, with a scripted review, the verb, the CLI and MCP answer the same', async () => {
    const root = designRoot()
    const id = writtenDesign(root, 'proposed')
    const usage = await designVerbs.review.run(['--json', '--root', root, id], root)
    expect(usage.exit).toBe(2)
    expect(usage.diagnostics.join('\n')).toContain(`krudo design agree ${id} shape`)

    saveDesign(root, {
      id,
      goal: DESIGN_GOAL,
      openedAt: '2026-12-22T10:00:00.000Z',
      baseCommit: 'none',
      source: 'planner',
      state: 'shape-agreed',
      summary: PROPOSAL.summary,
      decisions: [],
      interfaces: PROPOSAL.interfaces,
      phases: PROPOSAL.phases
    })
    replayOf({ onCourse: true, summary: 'The port is declared.', findings: [] })
    const verb = await designVerbs.review.run(['--json', '--root', root, id], root)
    expect(verb.exit).toBe(1)
    expect((verb.result as { readonly unverified: ReadonlyArray<unknown> }).unverified).toHaveLength(1)
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['design', 'review', '--json', '--root', root, id], root)
    expect(cli.exit).toBe(1)
    expect(JSON.parse(cli.stdout)).toEqual(verb.result)
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_design_review', arguments: { root, design: id } })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toEqual(verb.result)
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)

  it('import gives the same design on the verb, the CLI and MCP, and calls no model', async () => {
    const root = designRoot()
    const change = scratch()
    write(change, 'proposal.md', '# Add a save port\n\nThe domain saves through a port.\n')
    write(
      change,
      'design.md',
      '# Design\n\n## The port\n\nIn `internal/domain/order.go`:\n\n```ts\nsave(key: string): Promise<void>\n```\n'
    )
    write(change, 'tasks.md', '## Phase 1\n\n- [ ] 1.1 Declare the port in `internal/domain/order.go`\n')
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const verb = await designVerbs.import.run(['--json', '--root', root, change], root)
    expect(verb.exit).toBe(1)
    const cli = await throughCli(['design', 'import', '--json', '--root', root, change], root)
    expect(cli.exit).toBe(1)
    expect(moduloId(cli.stdout.trimEnd())).toBe(moduloId(JSON.stringify(verb.result, null, 2)))
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_design_import', arguments: { root, folder: change } })
      expect(answer.isError).toBeFalsy()
      expect(moduloId(JSON.stringify(answer.structuredContent, null, 2))).toBe(
        moduloId(JSON.stringify(verb.result, null, 2))
      )
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)
})
