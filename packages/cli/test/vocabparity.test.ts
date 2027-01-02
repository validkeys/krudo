import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { servedNext, vocabTools } from '@krudo/mcp'
import { call, serve } from '../src/daemon.js'
import { main, runVerbByName, verbNameOf, verbs } from '../src/index.js'
import type { StaleSource } from '../src/evidencefacts.js'
import { evidenceImportsVerb } from '../src/evidenceimports.js'
import { evidenceCallersVerb, evidenceImplementationsVerb, evidenceSearchVerb } from '../src/evidencesource.js'
import { recallSearchVerb } from '../src/recall.js'
import type { InboxResult } from '../src/inbox.js'
import { agentLspAnswers, answersFile, stdioCommand } from './sourcestub.js'
import { designVerbs } from '../src/design.js'
import { saveDesign } from '../src/designstore.js'
import { type RuleLintResult, ruleLintVerb } from '../src/rulelint.js'
import { skillLintVerb, skillListVerb, skillShowVerb } from '../src/skill.js'
import { saveTarget } from '../src/changestore.js'
import { open as openBrief, read as readBrief, save as saveBrief } from '../src/briefstore.js'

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

/** The fixture with the violation committed as a second commit: HEAD~1 is the clean tree. */
const fixtureCommitted = (): string => {
  const root = fixture()
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'violation')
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

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

describe('the vocabulary parity suite covers the whole registry beside parity.test.ts', () => {
  it('the vocabulary verbs plus the legacy tiers of parity.test.ts are the registry, each verb once', () => {
    // parity.test.ts classifies the verbs the vocabulary does not name into
    // its tier lists; this suite pins the vocabulary side of the partition.
    // A registry rename breaks one of the two lists instead of passing.
    // A brief command is reached by two names: the verb's own, and its name in the vocabulary, which the door translates.
    const vocab = vocabTools.map((t) => verbNameOf(`${t.noun}_${t.verb}`))
    const legacy = [
      'claims',
      'lint',
      'done',
      'guard',
      'examples',
      'claim-brief',
      'claim_next',
      'brief',
      'briefs',
      'answer',
      'agree',
      'generate',
      'gaps',
      'heal',
      'analyse',
      'review',
      'from-code',
      'ai_check',
      'ai_setup_rules'
    ]
    expect([...new Set([...vocab, ...legacy])].sort()).toEqual(Object.keys(verbs).sort())
    expect(vocab.filter((name) => legacy.includes(name)).sort()).toEqual([
      'agree',
      'answer',
      'brief',
      'briefs',
      'from-code',
      'generate',
      'review'
    ])
  })
})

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
      expect(text.stdout).toContain(
        'internal/domain/order.go:3  imports internal/storage  domain/internal/storage  [forbidden]'
      )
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
      expect(listed?.description).toMatch(
        /^Are the architecture rules kept\? Deterministic checks, re-runnable at head\. Never calls a model\./
      )
      const answer = await client.callTool({ name: 'krudo_rule_lint', arguments: { root } })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toEqual(verb.result)
    } finally {
      await client.close().catch(() => {})
    }
  }, 60_000)

  it('a relative revision --baseline is read by git on every door: HEAD~1 and HEAD^ answer the same', async () => {
    const root = fixtureCommitted()

    // One daemon and one MCP client serve every door below.
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    await client.listTools()
    try {
      for (const [i, rev] of ['HEAD~1', 'HEAD^'].entries()) {
        // The verb itself.
        const verb = await ruleLintVerb.run(['--json', '--root', root, '--baseline', rev], root)
        expect(verb.exit, rev).toBe(1)
        const result = verb.result as RuleLintResult
        expect(result.baseline.from, rev).toBe(rev)
        expect(result.baseline.how, rev).toBe('given')
        expect(JSON.stringify(verb.result), rev).not.toContain('not a revision')

        // The CLI.
        vi.stubEnv('KRUDO_DAEMON', 'off')
        vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
        const cli = await throughCli(['rule', 'lint', '--json', '--root', root, '--baseline', rev], root)
        expect(cli.exit, rev).toBe(1)
        expect(cli.stdout, rev).not.toContain('not a revision')
        expect(JSON.parse(cli.stdout), rev).toEqual(verb.result)

        // The daemon.
        const response = await call(
          { id: i + 1, verb: 'rule_lint', args: ['--json', '--root', root, '--baseline', rev], cwd: root },
          { socket }
        )
        expect(response.exit, rev).toBe(1)
        expect(JSON.stringify(response), rev).not.toContain('not a revision')
        expect(response.result, rev).toEqual(verb.result)

        // MCP.
        const answer = await client.callTool({ name: 'krudo_rule_lint', arguments: { root, baseline: rev } })
        expect(answer.isError, rev).toBeFalsy()
        expect(JSON.stringify(answer), rev).not.toContain('not a revision')
        expect(answer.structuredContent, rev).toEqual(verb.result)
        const mcpResult = answer.structuredContent as RuleLintResult
        expect(mcpResult.baseline.from, rev).toBe(rev)
        expect(mcpResult.baseline.how, rev).toBe('given')
      }
    } finally {
      await daemon.close()
      await client.close().catch(() => {})
    }
  }, 60_000)

  it('the CLI prints the text when --json is not given, and the exit is the same', async () => {
    const root = fixture()
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['rule', 'lint', '--root', root], root)
    expect(cli.exit).toBe(1)
    expect(cli.stdout).toContain(
      'internal/domain/order.go:3  imports internal/storage  domain/internal/storage  [forbidden]'
    )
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
      await client.listTools()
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
    await client.listTools()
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

// Each skill verb with the first line of its tool's description: its question, then what the verb costs (P8).
const skillCalls = [
  {
    tool: 'krudo_skill_list',
    verb: 'skill_list',
    args: [],
    firstLine: 'Which skills can I use? Never calls a model.',
    run: skillListVerb.run
  },
  {
    tool: 'krudo_skill_show',
    verb: 'skill_show',
    args: ['ship-it'],
    firstLine: 'Read one skill. Never calls a model.',
    run: skillShowVerb.run
  },
  {
    tool: 'krudo_skill_lint',
    verb: 'skill_lint',
    args: [],
    firstLine:
      'Are the skills and their bindings sound? Deterministic checks, re-runnable at head. Never calls a model.',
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
      await client.listTools()
      for (const { tool, args, firstLine, run } of skillCalls) {
        const reference = await run([...args, '--root', root], root)
        const answer = await client.callTool({
          name: tool,
          arguments: { root, ...(args.length > 0 ? { name: args[0] } : {}) }
        })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
        // The first line of the description is the tool's question, then what its verb costs.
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
      expect(listed.description?.split('\n')[0]).toBe('What does this file import? Never calls a model.')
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
  it('every door gives the same findings, in the five languages, and the registry holds them all', async () => {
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
      expect(tools).toHaveLength(47)
      expect(tools.slice(14, 25).map((t) => t.name)).toEqual([
        'krudo_rule_lint',
        'krudo_skill_list',
        'krudo_skill_show',
        'krudo_skill_lint',
        'krudo_agents_list',
        'krudo_agents_lint',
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

/** What an answer through the session's reused agent-lsp connection cannot prove, and why (issue 25). */
const SESSION_STALENESS: ReadonlyArray<StaleSource> = [
  {
    source: 'agent-lsp',
    stale: true,
    reason:
      'the answer came through a connection an earlier question opened, and agent-lsp has no revision protocol to confirm it is current'
  }
]

/** That staleness as the text doors print it: one caution line, before the sources line. */
const SESSION_STALENESS_LINE = `  agent-lsp could not confirm freshness: ${SESSION_STALENESS[0]!.reason}`

describe('one verb, three doors (P1): krudo evidence callers, implementations, search and krudo recall search', () => {
  it('the CLI --json, the verb, the daemon, the real binary through it, and MCP answer the same result', async () => {
    const { root } = sourcedProject()
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    // The daemon serves one session for the root. Its first evidence question opens the sources,
    // and every later one answers through the connection that question opened — an answer
    // agent-lsp cannot prove is current (issue 25). The doors outside the session open their own
    // source per question, so only the session doors carry that mark.
    let sessionAsked = false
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

        // What a session door expects: the reference answer, plus the staleness mark once the
        // session's sources are open — in the JSON, and as the caution line before the sources line.
        const asksSources = verb.startsWith('evidence_')
        const expected = (): unknown =>
          asksSources && sessionAsked ? { ...reference.result, staleness: SESSION_STALENESS } : reference.result
        const expectedText = (): string => {
          if (!asksSources || !sessionAsked) return `\n${reference.text}\n`
          const lines = reference.text.split('\n')
          const sources = lines.findIndex((line) => line.startsWith('sources:'))
          lines.splice(sources, 0, SESSION_STALENESS_LINE)
          return `\n${lines.join('\n')}\n`
        }

        // The daemon, and the real binary routed through it: --json is honoured, and the text is byte for byte.
        const called = await call({ id: 1, verb, args: [...own, '--json'], cwd: root }, { socket })
        expect(called.exit, verb).toBe(reference.exit)
        expect(called.result, verb).toEqual(expected())
        // This was the session's first question for the verb: its sources are open from here on.
        if (asksSources) sessionAsked = true
        const json = await throughDaemon(socket, [...command, '--json', ...own], root)
        expect(json.status, `${verb}: ${json.stderr}`).toBe(reference.exit)
        expect(JSON.parse(json.stdout), verb).toEqual(expected())
        const text = await throughDaemon(socket, [...command, ...own], root)
        expect(text.status, verb).toBe(reference.exit)
        expect(text.stdout, verb).toBe(expectedText())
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
      await client.listTools()
      for (const { tool, verb, input, args, run } of sourceCalls) {
        const reference = await run(['--root', root, ...args], root)
        const answer = await client.callTool({ name: tool, arguments: { root, ...input } })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
        // The first line of the description is the tool's own question, then what its verb costs (P8).
        const listed = (await client.listTools()).tools.find((t) => t.name === tool)!
        expect(listed.description?.split('\n')[0], tool).toBe(
          `${vocabTools.find((t) => t.name === tool)!.title} Never calls a model.`
        )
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
    },
    {
      name: 'Review & acceptance',
      goal: 'Verify the implementation is complete and clean.',
      acceptance: true,
      tasks: [
        {
          id: 'T2',
          title: 'Run krudo rule lint and the tests; fix all findings',
          paths: [{ path: 'internal/domain/order.go', new: false }],
          estimated_minutes: 60,
          tdd_checklist: ['Run: go test ./...', 'Verify: exit 0, no findings'],
          acceptance_criteria: ['rule lint finds no new violation', 'the tests pass'],
          drift_policy: 'Stop immediately if files outside the listed set are required.'
        }
      ]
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
  // Every host lists the tools before it calls one, and the official client then checks each answer
  // against the schema the server advertised. A client that never lists validates nothing.
  await client.listTools()
  return client
}

describe('one verb, three doors (P1): krudo feature plan, list, lint, agree, review and import', () => {
  it('open answers the same design on the verb, the CLI and MCP, a scripted Planner through the replay file, modulo the id', async () => {
    replayOf(PROPOSAL)
    const root = designRoot()
    const verb = await designVerbs.open.run(['--json', '--root', root, DESIGN_GOAL], root)
    // No source is configured: the blast-radius gate cannot run, and the design is still written.
    expect(verb.exit).toBe(1)
    expect((verb.result as { design: string }).design).toMatch(/^d_[0-9a-f]{12}$/)

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['feature', 'plan', '--json', '--root', root, DESIGN_GOAL], root)
    expect(cli.exit).toBe(1)
    expect(moduloId(cli.stdout.trimEnd())).toBe(moduloId(JSON.stringify(verb.result, null, 2)))

    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_feature_plan', arguments: { root, goal: DESIGN_GOAL } })
      expect(answer.isError).toBeFalsy()
      expect(moduloId(JSON.stringify(answer.structuredContent, null, 2))).toBe(
        moduloId(JSON.stringify(verb.result, null, 2))
      )
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)

  it('with no model behind it, open is refused the same way in process and through the daemon, and nothing is written', async () => {
    // Hermetic: an empty config home, so a model registered on this machine
    // cannot turn the refusal into a live Planner call.
    vi.stubEnv('KRUDO_CONFIG_HOME', join(scratch(), 'no-model-config'))
    const root = designRoot()
    const verb = await designVerbs.open.run(['--json', '--root', root, DESIGN_GOAL], root)
    expect(verb.exit).toBe(1)
    expect(verb.diagnostics.join('\n')).toContain('the Planner refused')
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call(
        { id: 1, verb: 'feature_plan', args: ['--json', '--root', root, DESIGN_GOAL], cwd: root },
        { socket }
      )
      expect(called.exit).toBe(1)
      expect(called.result).toEqual(verb.result)
      expect(called.diagnostics.join('\n')).toContain('the Planner refused')
      const binary = await throughDaemon(socket, ['feature', 'plan', '--json', '--root', root, DESIGN_GOAL], root)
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
      {
        tool: 'krudo_feature_list',
        verb: 'feature_list',
        command: ['feature', 'list'],
        args: [...own],
        input: { root }
      },
      {
        tool: 'krudo_feature_lint',
        verb: 'feature_lint',
        command: ['feature', 'lint'],
        args: [...own, id],
        input: { root, design: id }
      },
      {
        tool: 'krudo_feature_agree',
        verb: 'feature_agree',
        command: ['feature', 'agree'],
        args: [...own, id, 'shape'],
        input: { root, design: id, part: 'shape' }
      }
    ]
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      for (const { verb, command, args } of calls) {
        // Both sides name the user's word explicitly, so the parity holds in any shell.
        const reference = await verbs[verb]!.run([...args, '--json'], root, { channel: 'terminal' })
        // A list is not a check: it exits 0. The lint and the agreement meet an unverified check and exit 1.
        expect(reference.exit, verb).toBe(verb === 'feature_list' ? 0 : 1)
        vi.stubEnv('KRUDO_DAEMON', 'off')
        vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
        const cli = await throughCli([...command, '--json', ...args], root)
        expect(cli.exit, verb).toBe(reference.exit)
        expect(JSON.parse(cli.stdout), verb).toEqual(reference.result)
        const called = await call(
          { id: 1, verb, args: [...args, '--json'], cwd: root, context: { channel: 'terminal' } },
          { socket }
        )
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
    // MCP: the read tools answer as the verb does; the gated one never runs with the user's word.
    const client = await mcpClient(root)
    try {
      for (const { tool, input, verb, args } of calls) {
        if (verb === 'feature_agree') {
          const gated = await client.callTool({ name: tool, arguments: input })
          expect(gated.isError).toBe(true)
          const told = JSON.parse((gated.content as Array<{ text?: string }>)[0]!.text!) as {
            blocked?: boolean
            next?: string
          }
          expect(told).toMatchObject({ blocked: true })
          expect(told.next).toContain(`krudo feature agree`)
          expect(told.next).toContain(`${id} shape`)
          continue
        }
        const reference = await verbs[verb]!.run([...args, '--json'], root)
        const answer = await client.callTool({ name: tool, arguments: input })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
      }
      const tools = (await client.listTools()).tools
      expect(tools).toHaveLength(47)
      expect(tools.slice(25, 32).map((t) => t.name)).toEqual([
        'krudo_feature_plan',
        'krudo_feature_list',
        'krudo_feature_lint',
        'krudo_feature_agree',
        'krudo_feature_review',
        'krudo_feature_import',
        'krudo_feature_assign'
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
    expect(usage.diagnostics.join('\n')).toContain(`krudo feature agree ${id} shape`)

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
    const cli = await throughCli(['feature', 'review', '--json', '--root', root, id], root)
    expect(cli.exit).toBe(1)
    expect(JSON.parse(cli.stdout)).toEqual(verb.result)
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_feature_review', arguments: { root, design: id } })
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
    const cli = await throughCli(['feature', 'import', '--json', '--root', root, change], root)
    expect(cli.exit).toBe(1)
    expect(moduloId(cli.stdout.trimEnd())).toBe(moduloId(JSON.stringify(verb.result, null, 2)))
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_feature_import', arguments: { root, folder: change } })
      expect(answer.isError).toBeFalsy()
      expect(moduloId(JSON.stringify(answer.structuredContent, null, 2))).toBe(
        moduloId(JSON.stringify(verb.result, null, 2))
      )
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)
})

// ---------------------------------------------------------------------------
// The change noun: a git fixture with one commit on a branch, and no model at all
// ---------------------------------------------------------------------------

import { changeVerbs } from '../src/change.js'
import { SAVES, change as commitOn, repo as changeRepo } from './changefixture.js'

/** Writes a replay file with one answer per model call, in order; the cursor beside it is shared by every process that reads it. */
const replayList = (answers: ReadonlyArray<unknown>): void => {
  const file = join(scratch(), 'replay.json')
  writeFileSync(file, JSON.stringify({ answers }))
  vi.stubEnv('KRUDO_MODEL_REPLAY', file)
}

const changeRoot = (): { root: string; head: string } => {
  const { root } = changeRepo()
  const head = commitOn(root, { 'internal/domain/order.go': SAVES })
  return { root, head }
}

/** A `gh` that stands in for the GitHub CLI on `PATH`: it answers `pr view` for pull request 12 and records every call. */
const fakeGh = (): { dir: string; calls: () => ReadonlyArray<string> } => {
  const dir = scratch()
  const log = join(dir, 'gh-calls.log')
  const script = join(dir, 'gh')
  writeTextFile(
    script,
    `#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')
if (process.argv[2] === 'pr' && process.argv[3] === 'view') {
  const main = require('node:child_process').execFileSync('git', ['rev-parse', 'main'], { encoding: 'utf8' }).trim()
  const feat = require('node:child_process').execFileSync('git', ['rev-parse', 'feat'], { encoding: 'utf8' }).trim()
  process.stdout.write(JSON.stringify({ number: 12, title: 'Add a save port', url: 'https://github.com/x/mod/pull/12', state: 'OPEN', baseRefName: 'main', headRefName: 'feat', baseRefOid: main, headRefOid: feat }))
}
`
  )
  chmodSync(script, 0o755)
  return {
    dir,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter((l) => l !== '')
        : []
  }
}

const writeTextFile = (file: string, text: string): void => writeFileSync(file, text)

describe('one verb, three doors (P1): krudo change open, list, lint, review, ask, agree and reject', () => {
  it('open answers the same change on the verb, the CLI and MCP with no model at all, modulo the id; lint and list are the same on every door', async () => {
    const { root } = changeRoot()
    const verb = await changeVerbs.open.run(['--json', '--root', root, 'branch:feat'], root)
    // No source is configured and nothing is linked: every gate that ran is clean.
    expect(verb.exit).toBe(0)
    const id = verb.result.change
    expect(id).toMatch(/^c_[0-9a-f]{12}$/)

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['change', 'open', '--json', '--root', root, 'branch:feat'], root)
    expect(cli.exit).toBe(0)
    expect(moduloChange(cli.stdout.trimEnd())).toBe(moduloChange(JSON.stringify(verb.result, null, 2)))

    const own = ['--root', root]
    const calls = [
      { tool: 'krudo_change_list', verb: 'change_list', command: ['change', 'list'], args: [...own], input: { root } },
      {
        tool: 'krudo_change_lint',
        verb: 'change_lint',
        command: ['change', 'lint'],
        args: [...own, id],
        input: { root, change: id }
      }
    ]
    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      for (const { verb: name, command, args } of calls) {
        const reference = await verbs[name]!.run([...args, '--json'], root)
        // A list is not a check: it exits 0. The lint meets a missing review and exits 1.
        expect(reference.exit, name).toBe(name === 'change_list' ? 0 : 1)
        vi.stubEnv('KRUDO_DAEMON', 'off')
        vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
        const cli_ = await throughCli([...command, '--json', ...args], root)
        expect(cli_.exit, name).toBe(reference.exit)
        expect(JSON.parse(cli_.stdout), name).toEqual(reference.result)
        const called = await call({ id: 1, verb: name, args: [...args, '--json'], cwd: root }, { socket })
        expect(called.result, name).toEqual(reference.result)
        const json = await throughDaemon(socket, [...command, '--json', ...args], root)
        expect(json.status, `${name}: ${json.stderr}`).toBe(reference.exit)
        expect(JSON.parse(json.stdout), name).toEqual(reference.result)
        const text = await throughDaemon(socket, [...command, ...args], root)
        expect(text.status, name).toBe(reference.exit)
        expect(text.stdout, name).toBe(`\n${reference.text}\n`)
      }
      // A usage error on the daemon door: nothing on stdout, the diagnostic on stderr.
      const usage = await throughDaemon(socket, ['change', 'lint', '--root', root], root)
      expect(usage.status).toBe(2)
      expect(usage.stdout).toBe('')
      expect(usage.stderr).toContain('change lint takes one change id')
    } finally {
      await daemon.close()
    }

    // MCP, through the real binary.
    const client = await mcpClient(root)
    try {
      for (const { tool, input, verb: name, args } of calls) {
        const reference = await verbs[name]!.run([...args, '--json'], root)
        const answer = await client.callTool({ name: tool, arguments: input })
        expect(answer.isError, tool).toBeFalsy()
        expect(answer.structuredContent, tool).toEqual(reference.result)
      }
      const opened = await client.callTool({
        name: 'krudo_change_open',
        arguments: { root, target: 'branch:feat' }
      })
      expect(opened.isError).toBeFalsy()
      expect(moduloChange(JSON.stringify(opened.structuredContent, null, 2))).toBe(
        moduloChange(JSON.stringify(verb.result, null, 2))
      )
      const listed = (await client.listTools()).tools
      expect(listed).toHaveLength(47)
      expect(listed.slice(32, 39).map((t) => t.name)).toEqual([
        'krudo_change_open',
        'krudo_change_list',
        'krudo_change_lint',
        'krudo_change_review',
        'krudo_change_ask',
        'krudo_change_agree',
        'krudo_change_reject'
      ])
      expect(listed.find((t) => t.name === 'krudo_change_open')?.annotations?.readOnlyHint).toBe(false)
      expect(listed.find((t) => t.name === 'krudo_change_open')?.description?.split('\n')[0]).toBe(
        'What does this change break? Never calls a model.'
      )
    } finally {
      await client.close().catch(() => {})
    }
  }, 240_000)

  it('open with delivers names the tasks on the verb and MCP alike: the input maps to --delivers, the links carry it back, and the refusal is the same', async () => {
    const { root } = changeRoot()
    // A design of two tasks: the change touches the file of T1 only.
    saveDesign(root, {
      id: 'd_0123456789ab',
      goal: 'Let the domain save',
      openedAt: '2026-12-23T10:00:00.000Z',
      baseCommit: 'none',
      source: 'planner',
      state: 'agreed',
      summary: 'The domain saves.',
      decisions: [],
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          rules: []
        },
        {
          name: 'Next',
          signature: 'Next(key string): Promise<void>',
          path: 'internal/domain/next.go',
          new: true,
          rules: []
        }
      ],
      phases: [
        {
          name: 'All',
          goal: '',
          tasks: [
            { id: 'T1', title: 'Save', paths: [{ path: 'internal/domain/order.go', new: false }] },
            { id: 'T2', title: 'Next', paths: [{ path: 'internal/domain/next.go', new: true }] }
          ]
        }
      ]
    })
    const verb = await changeVerbs.open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'],
      root
    )
    // No source is configured, so the contract check of T1 cannot run: the change still is written.
    expect(verb.exit).toBe(1)
    expect(verb.result.links).toEqual({ design: 'd_0123456789ab', delivers: ['T1'] })
    expect(verb.result.contract.map((c) => [c.interface, c.status])).toEqual([['Save', 'unverified']])

    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({
        name: 'krudo_change_open',
        arguments: { root, target: 'branch:feat', design: 'd_0123456789ab', delivers: ['T1'] }
      })
      expect(answer.isError).toBeFalsy()
      expect(moduloChange(JSON.stringify(answer.structuredContent, null, 2))).toBe(
        moduloChange(JSON.stringify(verb.result, null, 2))
      )
      // The list through MCP carries what the change delivers, as the verb's answer does.
      const listed = await client.callTool({ name: 'krudo_change_list', arguments: { root } })
      const changes = (listed.structuredContent as { changes: Array<{ id: string; delivers?: Array<string> }> }).changes
      expect(changes.length).toBeGreaterThan(0)
      expect(changes[0]!.delivers).toEqual(['T1'])
      // The refusal through MCP is the refusal of the CLI, before anything is written.
      const refused = await client.callTool({
        name: 'krudo_change_open',
        arguments: { root, target: 'branch:feat', design: 'd_0123456789ab', delivers: ['T9'] }
      })
      expect(refused.isError).toBe(true)
      const content = refused.content as Array<{ text?: string }>
      expect(content[0]!.text).toContain('T9 is not a task of design d_0123456789ab (its tasks: T1, T2)')
      // An empty list is refused at the door: the tool takes at least one task id,
      // and the refusal names the field it refused.
      const empty = await client.callTool({
        name: 'krudo_change_open',
        arguments: { root, target: 'branch:feat', design: 'd_0123456789ab', delivers: [] }
      })
      expect(empty.isError).toBe(true)
      expect((empty.content as Array<{ text?: string }>)[0]!.text).toContain('delivers')
    } finally {
      await client.close().catch(() => {})
    }
  }, 120_000)

  it('a refused agree and a reject are the same on the verb, the CLI, the daemon and the real binary through it; through MCP the two decisions never run as the word of the user', async () => {
    const { root } = changeRoot()
    const opened = await changeVerbs.open.run(['--json', '--root', root, 'branch:feat'], root)
    const id = opened.result.change
    const own = ['--root', root, id]
    // The refusal is of the change's state, not of the caller: the user's own declared word meets it too.
    const refused = await changeVerbs.agree.run([...own, '--json'], root, { channel: 'terminal' })
    expect(refused.exit).toBe(1)
    expect((refused.result as { agreed: boolean }).agreed).toBe(false)

    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call(
        { id: 1, verb: 'change_agree', args: [...own, '--json'], cwd: root, context: { channel: 'terminal' } },
        { socket }
      )
      expect(called.exit).toBe(1)
      expect(called.result).toEqual(refused.result)
      const binary = await throughDaemon(socket, ['change', 'agree', '--json', ...own], root)
      expect(binary.status, binary.stderr).toBe(1)
      expect(JSON.parse(binary.stdout)).toEqual(refused.result)
      const text = await throughDaemon(socket, ['change', 'agree', ...own], root)
      expect(text.stdout).toBe(`\n${refused.text}\n`)
    } finally {
      await daemon.close()
    }

    const client = await mcpClient(root)
    try {
      for (const [tool, command] of [
        [{ name: 'krudo_change_agree', arguments: { root, change: id } }, 'krudo change agree'],
        [{ name: 'krudo_change_reject', arguments: { root, change: id, reason: 'Not yet.' } }, 'krudo change reject']
      ] as const) {
        const gated = await client.callTool(tool)
        expect(gated.isError).toBe(true)
        const told = JSON.parse((gated.content as Array<{ text?: string }>)[0]!.text!) as {
          blocked?: boolean
          next?: string
        }
        expect(told).toMatchObject({ blocked: true })
        expect(told.next).toContain(command)
        expect(told.next).toContain(id)
      }
      // A post to a target that is not a pull request cannot be asked for: the verb's usage error, not a refusal.
      const posted = await client.callTool({
        name: 'krudo_change_reject',
        arguments: { root, change: id, reason: 'Not yet.', post: true }
      })
      expect(posted.isError).toBe(true)
      const unpostable = JSON.parse((posted.content as Array<{ text?: string }>)[0]!.text!) as {
        error?: boolean
        blocked?: boolean
        message?: string
      }
      expect(unpostable).toMatchObject({ error: true, message: expect.stringContaining('--post needs a pull request') })
      expect(unpostable.blocked).toBeUndefined()
      expect(toolNames(await client.listTools()).filter((n) => n.startsWith('krudo_change_'))).toEqual([
        'krudo_change_open',
        'krudo_change_list',
        'krudo_change_lint',
        'krudo_change_review',
        'krudo_change_ask',
        'krudo_change_agree',
        'krudo_change_reject'
      ])
    } finally {
      await client.close().catch(() => {})
    }
    // Nothing was decided: every refusal through the daemon is on the record, and no agreement or rejection is.
    const decided = readFileSync(join(root, 'krudo', 'changes', id, 'decisions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { decision: string }).decision)
    expect(decided[0]).toBe('opened')
    expect(decided.slice(1).every((decision) => decision === 'agree refused')).toBe(true)
  }, 180_000)

  it('pr:12 resolves through gh on every door: a gh on the PATH answers the verb, the CLI, the daemon, the real binary and MCP alike', async () => {
    const { root } = changeRoot()
    const gh = fakeGh()
    vi.stubEnv('PATH', `${gh.dir}:${process.env['PATH'] ?? ''}`)
    const verb = await changeVerbs.open.run(['--json', '--root', root, 'pr:12'], root)
    expect(verb.exit).toBe(0)
    expect(verb.result.target).toMatchObject({ given: 'pr:12', kind: 'pr', pullRequest: { number: 12 } })

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['change', 'open', '--json', '--root', root, 'pr:12'], root)
    expect(cli.exit).toBe(0)
    expect(moduloChange(cli.stdout.trimEnd())).toBe(moduloChange(JSON.stringify(verb.result, null, 2)))

    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const binary = await throughDaemon(socket, ['change', 'open', '--json', '--root', root, 'pr:12'], root)
      expect(binary.status, binary.stderr).toBe(0)
      expect(moduloChange(binary.stdout.trimEnd())).toBe(moduloChange(JSON.stringify(verb.result, null, 2)))
    } finally {
      await daemon.close()
    }
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_change_open', arguments: { root, target: 'pr:12' } })
      expect(answer.isError).toBeFalsy()
      expect(moduloChange(JSON.stringify(answer.structuredContent, null, 2))).toBe(
        moduloChange(JSON.stringify(verb.result, null, 2))
      )
    } finally {
      await client.close().catch(() => {})
    }
    // Every door asked gh for the pull request, once per call.
    expect(gh.calls().filter((call) => call.startsWith('pr view 12'))).toHaveLength(4)
  }, 180_000)

  it('review and ask, with the roles scripted through the replay file, answer the same on the verb, the CLI and MCP', async () => {
    const { root, head } = changeRoot()
    const id = (await changeVerbs.open.run(['--json', '--root', root, 'branch:feat'], root)).result.change
    const summary = {
      summary: 'The domain learns to save.',
      files: [{ path: 'internal/domain/order.go', digest: 'Declares Save.' }]
    }
    const findings = { findings: [] }
    // Three reviews run (the verb, the CLI and MCP), two model calls each.
    replayList([summary, findings, summary, findings, summary, findings])
    const reviewed = await changeVerbs.review.run(['--json', '--root', root, id], root)
    expect(reviewed.exit).toBe(0)
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['change', 'review', '--json', '--root', root, id], root)
    expect(cli.exit).toBe(0)
    expect(JSON.parse(cli.stdout)).toEqual(reviewed.result)
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_change_review', arguments: { root, change: id } })
      expect(answer.isError).toBeFalsy()
      // A review carries the time it ran: everything else is the same on every door.
      expect(withoutReviewAt(answer.structuredContent)).toEqual(withoutReviewAt(reviewed.result))
    } finally {
      await client.close().catch(() => {})
    }
    expect(reviewed.result.revision).toBe(head)
    expect(existsSync(join(root, 'krudo', 'changes', id, 'summary.md'))).toBe(true)

    const say = { relation: 'outside', answer: 'The contract says nothing of empty keys.', citations: [] }
    replayList([say])
    const asked = await changeVerbs.ask.run(
      ['--json', '--root', root, id, 'Does Save reject an empty key?', '--at', 'internal/domain/order.go:3'],
      root
    )
    // The change links no design and no brief: there is no contract to ask about, on every door alike.
    expect(asked.exit).toBe(2)
    expect(asked.diagnostics.join('\n')).toContain('links no design and no brief')
    const cliAsk = await throughCli(
      [
        'change',
        'ask',
        '--json',
        '--root',
        root,
        id,
        'Does Save reject an empty key?',
        '--at',
        'internal/domain/order.go:3'
      ],
      root
    )
    expect(cliAsk.exit).toBe(2)
    const clientAsk = await mcpClient(root)
    try {
      const refused = await clientAsk.callTool({
        name: 'krudo_change_ask',
        arguments: { root, change: id, question: 'Does Save reject an empty key?', at: 'internal/domain/order.go:3' }
      })
      expect(refused.isError).toBe(true)
      expect((refused.content as Array<{ text?: string }>)[0]!.text).toContain('links no design and no brief')
    } finally {
      await clientAsk.close().catch(() => {})
    }
  }, 180_000)

  it('a review that could not run is a failure on every door, and the failure carries the reason', async () => {
    const { root } = changeRoot()
    const id = (await changeVerbs.open.run(['--json', '--root', root, 'branch:feat'], root)).result.change
    vi.stubEnv('KRUDO_CONFIG_HOME', join(scratch(), 'no-model-config'))
    const verb = await changeVerbs.review.run(['--json', '--root', root, id], root)
    expect(verb.exit).toBe(1)
    expect(verb.diagnostics.join('\n')).toMatch(
      /^krudo: the review could not run: the Summarizer got no answer it could read \(1 attempt\)/
    )
    expect(verb.result.next).toContain('krudo setup config ai:show')
    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_change_review', arguments: { root, change: id } })
      expect(answer.isError).toBe(true)
      const text = (answer.content as Array<{ text?: string }>)[0]!.text
      expect(text).toContain('got no answer it could read')
      expect(text).toContain('No model configured')
      expect(text).toContain('krudo setup config ai:model')
      expect(text).toContain('krudo setup config ai:show')
    } finally {
      await client.close().catch(() => {})
    }
    expect(existsSync(join(root, 'krudo', 'changes', id, 'summary.md'))).toBe(false)
  }, 90_000)
})

/** A change id and the folder it lives in differ from one run to the next; everything else must be the same on every door. */
const moduloChange = (json: string): string => json.replace(/c_[0-9a-f]{12}/g, 'c_X')

/** A review says when it ran; that is the one thing that differs between two runs of the same review. */
const withoutReviewAt = (result: unknown): unknown => {
  const text = JSON.stringify(result)
  return JSON.parse(text.replace(/"openedAt": ?"[^"]*"/g, '"openedAt": "X"'))
}

const toolNames = (listed: { tools: Array<{ name: string }> }): ReadonlyArray<string> => listed.tools.map((t) => t.name)

// ---------------------------------------------------------------------------
// The inbox on every door (I3, task 9)
// ---------------------------------------------------------------------------

describe('one verb, three doors (P1): krudo inbox list', () => {
  it('the screen reads the same on the verb, the CLI, the daemon and MCP', async () => {
    const root = scratch()
    write(root, 'package.json', '{"name":"@test/pkg","type":"module"}\n')
    mkdirSync(join(root, 'krudo'), { recursive: true })
    saveDesign(root, {
      id: 'd_0123456789ab',
      goal: DESIGN_GOAL,
      openedAt: '2026-12-22T10:00:00.000Z',
      baseCommit: 'none',
      source: 'planner',
      state: 'proposed',
      summary: PROPOSAL.summary,
      decisions: [],
      interfaces: [],
      phases: []
    })
    saveTarget(root, {
      id: 'c_0123456789ab',
      openedAt: '2026-12-22T11:00:00.000Z',
      state: 'opened',
      target: {
        given: 'branch:feat/save',
        kind: 'branch',
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
        baseLabel: 'main',
        headLabel: 'feat/save',
        files: []
      }
    })
    const brief = openBrief(root, DESIGN_GOAL, new Date('2026-12-22T09:00:00.000Z'))
    saveBrief(root, brief)

    const reference = await verbs['inbox_list']!.run(['--json', '--root', root], root)
    expect(reference.exit).toBe(0)
    expect((reference.result as InboxResult).rows).toHaveLength(3)

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['inbox', 'list', '--json', '--root', root], root)
    expect(cli.exit).toBe(0)
    expect(JSON.parse(cli.stdout)).toEqual(reference.result)

    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const called = await call({ id: 1, verb: 'inbox_list', args: ['--json', '--root', root], cwd: root }, { socket })
      expect(called.result).toEqual(reference.result)
      const json = await throughDaemon(socket, ['inbox', 'list', '--json', '--root', root], root)
      expect(json.status).toBe(0)
      expect(JSON.parse(json.stdout)).toEqual(reference.result)
      const text = await throughDaemon(socket, ['inbox', 'list', '--root', root], root)
      expect(text.status).toBe(0)
      expect(text.stdout).toBe(`\n${reference.text}\n`)
    } finally {
      await daemon.close()
    }

    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_inbox_list', arguments: { root } })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toEqual(reference.result)
    } finally {
      await client.close().catch(() => {})
    }
  }, 90_000)
})

// ---------------------------------------------------------------------------
// The brief commands on every door, under their names in the tool vocabulary
// ---------------------------------------------------------------------------

describe('one verb, three doors (P1): krudo brief list, and the brief names in the vocabulary', () => {
  const briefProject = (): { root: string; id: string } => {
    const root = scratch()
    write(root, 'package.json', '{ "name": "@test/pkg", "type": "module" }\n')
    mkdirSync(join(root, 'krudo'), { recursive: true })
    const brief = openBrief(root, DESIGN_GOAL, new Date('2026-12-22T09:00:00.000Z'))
    saveBrief(root, brief)
    return { root, id: brief.id }
  }

  it('the four names route to the verbs the commands already run, and the registry keeps its own names', async () => {
    const { root } = briefProject()
    const args = ['--json', '--root', root] as const
    for (const [name, verb] of [
      ['brief_list', 'briefs'],
      ['brief_open', 'brief'],
      ['brief_agree', 'agree'],
      ['brief_review', 'review']
    ] as const) {
      // Each answers as the verb registered under its own name does, be that a usage error or no model configured.
      expect(await runVerbByName(name, args, root)).toEqual(await runVerbByName(verb, args, root))
      expect(verbs[name], name).toBeUndefined()
    }
    expect((await runVerbByName('brief_lint', args, root)).exit).toBe(2)
  })

  it('krudo brief list reads the same under both names, on the CLI, the daemon and MCP', async () => {
    const { root, id } = briefProject()
    const reference = await runVerbByName('brief_list', ['--json', '--root', root], root)
    expect(reference.exit).toBe(0)
    const listed = (reference.result as { briefs: ReadonlyArray<{ id: string }> }).briefs.map((brief) => brief.id)
    expect(listed).toEqual([id])
    // The older name of the same verb answers the same.
    expect(await verbs['briefs']!.run(['--json', '--root', root], root)).toEqual(reference)

    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const cli = await throughCli(['brief', 'list', '--json', '--root', root], root)
    expect(cli.exit).toBe(0)
    expect(JSON.parse(cli.stdout)).toEqual(reference.result)

    const socket = join(scratch(), 'daemon.sock')
    const daemon = await serve({ socket, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      // The CLI sends the verb's own name to the daemon, as it always did.
      const called = await call({ id: 1, verb: 'briefs', args: ['--json', '--root', root], cwd: root }, { socket })
      expect(called.result).toEqual(reference.result)
      const json = await throughDaemon(socket, ['brief', 'list', '--json', '--root', root], root)
      expect(json.status).toBe(0)
      expect(JSON.parse(json.stdout)).toEqual(reference.result)
      const text = await throughDaemon(socket, ['brief', 'list', '--root', root], root)
      expect(text.stdout).toBe(`\n${reference.text}\n`)
    } finally {
      await daemon.close()
    }

    const client = await mcpClient(root)
    try {
      const answer = await client.callTool({ name: 'krudo_brief_list', arguments: { root } })
      expect(answer.isError).toBeFalsy()
      // The door adds the always-there fields; the briefs and the next step are
      // the verb's own, rewritten to the served names.
      expect(answer.structuredContent).toMatchObject({
        briefs: [{ id }],
        next: servedNext((reference.result as { next: string }).next)
      })
      // The agreement is the user's: a client that cannot be asked is told so, and nothing is agreed.
      const gated = await client.callTool({
        name: 'krudo_brief_agree',
        arguments: { brief: id, what: 'requirements' }
      })
      expect(gated.isError).toBe(true)
      const content = gated.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({
        blocked: true,
        next: `krudo brief agree ${id} requirements`
      })
    } finally {
      await client.close().catch(() => {})
    }
  }, 120_000)

  it("with the user's word, krudo_brief_agree agrees the requirements as krudo_agree does, and the answer passes the validator", async () => {
    const root = scratch()
    write(root, 'package.json', '{ "name": "@test/pkg", "type": "module" }\n')
    mkdirSync(join(root, 'krudo'), { recursive: true })
    const opened = openBrief(root, DESIGN_GOAL, new Date('2026-12-22T09:00:00.000Z'))
    const brief = {
      ...opened,
      state: 'requirements' as const,
      requirements: [
        {
          n: 1,
          name: 'I can add an item',
          outcome: 'Item appears in the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(root, brief)
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: root,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: { elicitation: {} } })
    const questions: string[] = []
    client.setRequestHandler('elicitation/create', async (request) => {
      questions.push(String((request.params as { message?: unknown }).message))
      return { action: 'accept', content: { confirmed: true } }
    })
    await client.connect(transport)
    await client.listTools()
    try {
      const answer = await client.callTool({
        name: 'krudo_brief_agree',
        arguments: { brief: brief.id, what: 'requirements' }
      })
      expect(answer.isError).toBeFalsy()
      expect(questions).toEqual([`Do you, the user, agree requirements of brief ${brief.id}? Only the user agrees.`])
      expect(answer.structuredContent).toMatchObject({
        brief: brief.id,
        state: 'agreed',
        // The verb returns `krudo brief generate <id>`; the served rewrite names the tool.
        next: `krudo_brief_generate with brief "${brief.id}"`
      })
    } finally {
      await client.close().catch(() => {})
    }
    const agreed = readBrief(root, brief.id)!
    expect(agreed.requirements.map((requirement) => requirement.agreed)).toEqual([true])
    expect(agreed.agreements?.map((agreement) => agreement.through)).toEqual(['elicitation'])
  }, 60_000)
})
