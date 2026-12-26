import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { execSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { init } from '../src/init.js'
import { skills } from '../src/skills.js'
import { POINTER_BEGIN } from '../src/projectrules.js'

let stdout: string
let stderr: string

const capture = () => {
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

afterEach(() => vi.restoreAllMocks())

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-init-')))
  dirs.push(dir)
  return dir
}

/** Build a minimal two-package workspace. Returns root path. Nothing in it uses krudo yet. */
const makeWorkspace = (): string => {
  const root = scratch()
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, name: 'ws-root' }) + '\n')
  for (const name of ['a', 'b']) {
    mkdirSync(join(root, 'packages', name), { recursive: true })
    writeFileSync(join(root, 'packages', name, 'package.json'), JSON.stringify({ name: `@ws/${name}` }) + '\n')
  }
  return root
}

/** Gives a package of the workspace a krudo folder with a file in it, so it uses krudo. */
const useKrudo = (root: string, name: string): string => {
  const pkg = join(root, 'packages', name)
  mkdirSync(join(pkg, 'krudo'), { recursive: true })
  writeFileSync(join(pkg, 'krudo', 'index.ts'), 'export {}\n')
  return pkg
}

/** The variables that tell init which agent host it runs inside. */
const HOST_ENV = ['CLAUDECODE', 'OPENCODE', 'PI_CODING_AGENT'] as const

/**
 * Runs init with no agent host in the environment, so a test never depends on
 * the harness the test suite itself runs in. `env` names the hosts to pretend.
 */
const run = async (args: ReadonlyArray<string>, cwd: string, env: Record<string, string> = {}): Promise<number> => {
  stdout = ''
  stderr = ''
  capture()
  const saved = HOST_ENV.map((key) => [key, process.env[key]] as const)
  for (const key of HOST_ENV) delete process.env[key]
  Object.assign(process.env, env)
  try {
    return await init.main(args, cwd)
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('krudo init (first run)', () => {
  it('creates the skills and krudo/AGENTS.md at the krudo root, and AGENTS.md there with the pointer', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    // The krudo-done skill is installed
    expect(existsSync(join(root, '.agents', 'skills', 'krudo-done', 'SKILL.md'))).toBe(true)
    // krudo/AGENTS.md is created once, at the krudo root, and in no package beside it
    expect(existsSync(join(root, 'krudo', 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(root, 'packages', 'a', 'krudo', 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(root, 'packages', 'b', 'krudo', 'AGENTS.md'))).toBe(false)
    // AGENTS.md at the krudo root is created with the pointer block
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    const rootAgents = readFileSync(join(root, 'AGENTS.md'), 'utf8')
    expect(rootAgents).toContain('Read `krudo/AGENTS.md` before writing or judging tests.')
    // The note says what krudo is and where to start
    expect(rootAgents).toContain('krudo brief')
  })

  it('a fresh repository gets everything at its root, whether init runs there or inside a package', async () => {
    const root = makeWorkspace()
    for (const from of [root, join(root, 'packages', 'b')]) {
      expect(await run([], from)).toBe(0)
      expect(existsSync(join(root, 'krudo', 'AGENTS.md'))).toBe(true)
      expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
      expect(existsSync(join(root, '.mcp.json'))).toBe(true)
      expect(existsSync(join(root, 'packages', 'b', 'AGENTS.md'))).toBe(false)
      expect(existsSync(join(root, 'packages', 'b', 'krudo'))).toBe(false)
    }
  })

  it('the project rules are written once: an existing krudo/AGENTS.md is never overwritten', async () => {
    const root = makeWorkspace()
    const rules = join(root, 'krudo', 'AGENTS.md')
    const customContent = '# My custom AGENTS\n\nProject-specific content here.\n'
    mkdirSync(join(root, 'krudo'), { recursive: true })
    writeFileSync(rules, customContent)
    expect(await run(['--root', root], root)).toBe(0)
    expect(readFileSync(rules, 'utf8')).toBe(customContent)
    expect(stdout).toContain('skipped  krudo/AGENTS.md')
    expect(stdout).not.toContain('created  krudo/AGENTS.md')
  })

  it('a project with no agent host gets the Claude Code entry', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    expect(existsSync(join(root, '.mcp.json'))).toBe(true)
    expect(existsSync(join(root, 'opencode.json'))).toBe(false)
  })

  it('when the krudo tools are registered, the last line says to start a new session', async () => {
    const root = makeWorkspace()
    expect(await run(['--root', root], root)).toBe(0)
    // A host loads tools when a session opens; one that is already open does not get them.
    expect(stdout.trimEnd().split('\n').at(-1)).toBe(
      'Start a new session in your agent host for it to load the krudo tools.'
    )
    // Said only when something was registered: a second run changes no entry.
    expect(await run(['--root', root], root)).toBe(0)
    expect(stdout).not.toContain('Start a new session')
  })
})

describe('krudo init (second run)', () => {
  it('reports kept for skills and writes nothing new', async () => {
    const root = makeWorkspace()
    await run(['--root', root], root)
    stdout = ''
    stderr = ''
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    // No "created" on second run
    expect(stdout).not.toContain('created')
  })
})

describe('krudo init --dry-run', () => {
  it('writes nothing and lists paths', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root, '--dry-run'], root)
    expect(exit).toBe(0)
    // Nothing was written
    expect(existsSync(join(root, '.agents', 'skills', 'krudo-done', 'SKILL.md'))).toBe(false)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    // Stdout shows what would be written
    expect(stdout).toContain('krudo-done')
    expect(stdout).toContain('SKILL.md')
  })
})

describe('krudo init --json', () => {
  it('prints JSON with skills, projectRules, pointer and hooks keys', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root, '--json'], root)
    expect(exit).toBe(0)
    const result = JSON.parse(stdout) as {
      skills: Array<{ path: string; action: string }>
      projectRules: Array<{ path: string; action: string }>
      pointer: { path: string; action: string }
      claudeMd: null
      mcp: { path: string; action: string }
      agentHosts: Array<{ path: string; action: string }>
      hooks: undefined
    }
    expect(result).toHaveProperty('skills')
    expect(result).toHaveProperty('projectRules')
    expect(result).toHaveProperty('pointer')
    expect(result).toHaveProperty('agentHosts')
    // A project with no CLAUDE.md gets no entry for it
    expect(result.claudeMd).toBeNull()
    expect(result.agentHosts).toEqual([{ path: '.mcp.json', action: 'created' }])
    // The older key still names the Claude Code entry
    expect(result.mcp).toEqual({ path: '.mcp.json', action: 'created' })
    // Exactly one project-rules file, at the krudo root
    expect(result.projectRules).toEqual([{ path: 'krudo/AGENTS.md', action: 'created' }])
    // No --hooks flag, so hooks is not in the output (or is null/undefined)
    expect(result.hooks == null).toBe(true)
    expect(result.skills.every((s: { path: string }) => typeof s.path === 'string')).toBe(true)
  })
})

describe('krudo init --hooks', () => {
  it('writes .claude/settings.json with the stop hook', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root, '--hooks'], root)
    expect(exit).toBe(0)
    const settingsPath = join(root, '.claude', 'settings.json')
    expect(existsSync(settingsPath)).toBe(true)
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: { Stop: unknown } }
    expect(settings.hooks).toHaveProperty('Stop')
  })

  it('a second run leaves the settings file identical', async () => {
    const root = makeWorkspace()
    await run(['--root', root, '--hooks'], root)
    const settingsPath = join(root, '.claude', 'settings.json')
    const after1 = readFileSync(settingsPath, 'utf8')
    await run(['--root', root, '--hooks'], root)
    const after2 = readFileSync(settingsPath, 'utf8')
    expect(after2).toBe(after1)
  })

  it('a .claude/settings.json that is not JSON gives exit 1 and a diagnostic', async () => {
    const root = makeWorkspace()
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude', 'settings.json'), 'not json at all')
    const exit = await run(['--root', root, '--hooks'], root)
    expect(exit).toBe(1)
    expect(stderr).toContain('not valid JSON')
  })
})

describe('krudo init -- where the krudo root is', () => {
  it('run inside a package that uses krudo, everything is written there and nothing at the top of the repository', async () => {
    const root = makeWorkspace()
    const a = useKrudo(root, 'a')
    // An empty krudo folder does not make a package use krudo.
    mkdirSync(join(root, 'packages', 'b', 'krudo'), { recursive: true })
    expect(await run([], a)).toBe(0)
    for (const file of ['krudo/AGENTS.md', 'AGENTS.md', '.mcp.json', '.agents/skills/krudo-done/SKILL.md']) {
      expect(existsSync(join(a, file)), file).toBe(true)
    }
    for (const file of [
      'AGENTS.md',
      'krudo',
      '.mcp.json',
      '.agents',
      'packages/b/AGENTS.md',
      'packages/b/krudo/AGENTS.md'
    ]) {
      expect(existsSync(join(root, file)), file).toBe(false)
    }
  })

  it('run at the top of a repository where one package uses krudo, everything is written there and nothing at the top', async () => {
    const root = makeWorkspace()
    const a = useKrudo(root, 'a')
    // Stale evidence at the top does not make the top use krudo.
    mkdirSync(join(root, 'krudo', 'evidence'), { recursive: true })
    writeFileSync(join(root, 'krudo', 'evidence', 'latest.json'), '{ "records": [] }\n')
    expect(await run([], root)).toBe(0)
    expect(existsSync(join(a, 'krudo', 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(a, 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(a, '.mcp.json'))).toBe(true)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
    expect(existsSync(join(root, '.agents'))).toBe(false)
  })

  it('run at the top of a repository where two packages use krudo, nothing is written and both are named', async () => {
    const root = makeWorkspace()
    useKrudo(root, 'a')
    useKrudo(root, 'b')
    // init.main is called directly here, so the dispatcher that prints the message is not in the way.
    await expect(run([], root)).rejects.toThrow(
      'several packages use krudo: packages/a, packages/b. krudo keeps one folder, krudo/, at the root of the repository; run from inside one of them to work there'
    )
    for (const file of [
      'AGENTS.md',
      'krudo',
      '.mcp.json',
      '.agents',
      'packages/a/AGENTS.md',
      'packages/a/krudo/AGENTS.md'
    ]) {
      expect(existsSync(join(root, file)), file).toBe(false)
    }
  })

  it('run inside a new example folder, before it has krudo, everything is written there and nothing at the top', async () => {
    const root = makeWorkspace()
    const example = join(root, 'examples', 'cart')
    mkdirSync(example, { recursive: true })
    expect(await run([], example)).toBe(0)
    for (const file of ['krudo/AGENTS.md', 'AGENTS.md', '.mcp.json', '.agents/skills/krudo-done/SKILL.md']) {
      expect(existsSync(join(example, file)), file).toBe(true)
    }
    for (const file of ['AGENTS.md', 'krudo', '.mcp.json', '.agents']) {
      expect(existsSync(join(root, file)), file).toBe(false)
    }
  })

  it('--dry-run inside a new example folder lists only paths under it and writes nothing', async () => {
    const root = makeWorkspace()
    const example = join(root, 'examples', 'cart')
    mkdirSync(example, { recursive: true })
    expect(await run(['--dry-run'], example)).toBe(0)
    // Nothing was written, in the example or at the top.
    expect(existsSync(join(example, 'krudo'))).toBe(false)
    expect(existsSync(join(example, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(root, 'krudo'))).toBe(false)
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
    // The paths the dry run would write are relative to the example.
    expect(stdout).toContain('krudo/AGENTS.md')
    expect(stdout).toContain('.mcp.json')
  })

  it('an old krudo note at the repository top is warned about and left alone, when the krudo root sits deeper', async () => {
    // A git repository whose top carries the managed note from an init run
    // before the one-root rule, and whose krudo root is an example deeper down.
    const root = scratch()
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - examples/*\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, name: 'ws-root' }) + '\n')
    writeFileSync(
      join(root, 'AGENTS.md'),
      '# My repo\n\n<!-- krudo:pointer:begin -->\nold note content\n<!-- krudo:pointer:end -->\n'
    )
    const example = join(root, 'examples', 'cart')
    mkdirSync(join(example, 'krudo'), { recursive: true })
    writeFileSync(join(example, 'package.json'), JSON.stringify({ name: 'cart' }) + '\n')
    writeFileSync(join(example, 'krudo', 'index.ts'), 'export {}\n')
    execSync('git init', { cwd: root })
    execSync('git -C ' + root + ' add -A', { cwd: root })
    execSync('git -C ' + root + ' commit -q -m init', { cwd: root })

    expect(await run([], example)).toBe(0)

    // The warning names the stale note and the real krudo root.
    expect(stderr).toContain('an old krudo note sits in')
    expect(stderr).toContain('krudo left it alone')
    // The note is untouched, byte for byte.
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(
      '# My repo\n\n<!-- krudo:pointer:begin -->\nold note content\n<!-- krudo:pointer:end -->\n'
    )
  })

  it('run at the top with two examples that use krudo, both are named', async () => {
    const root = scratch()
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - examples/*\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, name: 'ws-root' }) + '\n')
    const useKrudoInExample = (name: string): string => {
      const example = join(root, 'examples', name)
      mkdirSync(join(example, 'krudo'), { recursive: true })
      writeFileSync(join(example, 'package.json'), JSON.stringify({ name }) + '\n')
      writeFileSync(join(example, 'krudo', 'index.ts'), 'export {}\n')
      return example
    }
    useKrudoInExample('cart')
    useKrudoInExample('shop')
    await expect(run([], root)).rejects.toThrow(
      'several packages use krudo: examples/cart, examples/shop. krudo keeps one folder, krudo/, at the root of the repository; run from inside one of them to work there'
    )
  })
})

// ---------------------------------------------------------------------------
// m10-010: krudo init writes .mcp.json
// ---------------------------------------------------------------------------

describe('krudo init -- MCP entry (m10-010)', () => {
  it('a first run creates .mcp.json with the krudo entry', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    const mcpPath = join(root, '.mcp.json')
    expect(existsSync(mcpPath)).toBe(true)
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(mcp.mcpServers).toHaveProperty('krudo')
  })

  it('a second run leaves .mcp.json identical', async () => {
    const root = makeWorkspace()
    await run(['--root', root], root)
    const mcpPath = join(root, '.mcp.json')
    const after1 = readFileSync(mcpPath, 'utf8')
    await run(['--root', root], root)
    const after2 = readFileSync(mcpPath, 'utf8')
    expect(after2).toBe(after1)
  })

  it('--dry-run lists .mcp.json and writes nothing', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root, '--dry-run'], root)
    expect(exit).toBe(0)
    // .mcp.json should NOT be written
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
    // Stdout should mention .mcp.json
    expect(stdout).toContain('.mcp.json')
  })
})

// ---------------------------------------------------------------------------
// krudo init in a project that already has an agent host
// ---------------------------------------------------------------------------

describe('krudo init -- agent hosts', () => {
  it('a project with opencode.json gets the krudo server there and nowhere else', async () => {
    const root = makeWorkspace()
    const existing = {
      mcp: { servers: { context7: { type: 'remote', url: 'https://mcp.context7.com/mcp' } } }
    }
    writeFileSync(join(root, 'opencode.json'), JSON.stringify(existing, null, 2))
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    const config = JSON.parse(readFileSync(join(root, 'opencode.json'), 'utf8')) as {
      mcp: { servers: Record<string, unknown> }
    }
    expect(config.mcp.servers).toHaveProperty('context7')
    expect(config.mcp.servers.krudo).toEqual({
      type: 'local',
      command: ['npx', '--no-install', 'krudo', 'daemon', 'mcp']
    })
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
    expect(stdout).toContain('updated  opencode.json')
  })

  it('a project with several hosts gets an entry in each', async () => {
    const root = makeWorkspace()
    mkdirSync(join(root, '.pi'))
    mkdirSync(join(root, '.cursor'))
    writeFileSync(join(root, 'CLAUDE.md'), '# Rules\n\nKeep it small.\n')
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    const serversOf = (file: string): Record<string, unknown> =>
      (JSON.parse(readFileSync(join(root, file), 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers
    expect(serversOf('.mcp.json')).toHaveProperty('krudo')
    expect(serversOf('.pi/mcp.json')).toHaveProperty('krudo')
    expect(serversOf('.cursor/mcp.json')).toHaveProperty('krudo')
    expect(existsSync(join(root, 'opencode.json'))).toBe(false)
  })

  it('a second run leaves every host file identical', async () => {
    const root = makeWorkspace()
    mkdirSync(join(root, '.pi'))
    mkdirSync(join(root, '.opencode'))
    writeFileSync(join(root, '.opencode', 'opencode.json'), '{ "model": "some/model" }\n')
    await run(['--root', root], root)
    const files = ['.opencode/opencode.json', '.pi/mcp.json']
    const before = files.map((file) => readFileSync(join(root, file), 'utf8'))
    stdout = ''
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    expect(files.map((file) => readFileSync(join(root, file), 'utf8'))).toEqual(before)
    expect(stdout).not.toContain('created')
  })

  it('a project with a CLAUDE.md gets the krudo note there, around its own text', async () => {
    const root = makeWorkspace()
    writeFileSync(join(root, 'CLAUDE.md'), '# Rules\n\nKeep it small.\n')
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    const claude = readFileSync(join(root, 'CLAUDE.md'), 'utf8')
    expect(claude.startsWith('# Rules\n\nKeep it small.\n')).toBe(true)
    expect(claude).toContain(POINTER_BEGIN)
    expect(claude).toContain('krudo brief')
    expect(stdout).toContain('updated  CLAUDE.md')
  })

  it('a CLAUDE.md that links to AGENTS.md is not written twice', async () => {
    const root = makeWorkspace()
    await run(['--root', root], root)
    symlinkSync(join(root, 'AGENTS.md'), join(root, 'CLAUDE.md'))
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    expect(stdout).not.toContain('CLAUDE.md')
  })

  it('run inside a host, the entry goes to that host', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root], root, { OPENCODE: '1' })
    expect(exit).toBe(0)
    const config = readFileSync(join(root, 'opencode.json'), 'utf8')
    expect(config).toContain('"$schema": "https://opencode.ai/config.json"')
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
  })

  it('--agent names the hosts and no others are written', async () => {
    const root = makeWorkspace()
    // .cursor is on disk, but the flag decides
    mkdirSync(join(root, '.cursor'))
    const exit = await run(['--root', root, '--agent', 'opencode,pi'], root)
    expect(exit).toBe(0)
    expect(existsSync(join(root, 'opencode.json'))).toBe(true)
    expect(existsSync(join(root, '.pi', 'mcp.json'))).toBe(true)
    expect(existsSync(join(root, '.cursor', 'mcp.json'))).toBe(false)
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
  })

  it('--agent with an unknown host is a usage error and writes nothing', async () => {
    const root = makeWorkspace()
    await expect(run(['--root', root, '--agent', 'windsurf'], root)).rejects.toThrow('unknown agent host "windsurf"')
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false)
  })

  it('a host that keeps its servers in TOML is reported and not written', async () => {
    const root = makeWorkspace()
    mkdirSync(join(root, '.codex'))
    const exit = await run(['--root', root, '--json'], root)
    expect(exit).toBe(0)
    const result = JSON.parse(stdout) as { agentHosts: Array<{ path: string; action: string }> }
    expect(result.agentHosts).toEqual([{ path: '~/.codex/config.toml', action: 'manual' }])
    expect(stderr).toContain('[mcp_servers.krudo]')
  })

  it('a host file that is not JSON gives exit 1 and leaves the other hosts written', async () => {
    const root = makeWorkspace()
    mkdirSync(join(root, '.pi'))
    writeFileSync(join(root, '.pi', 'mcp.json'), 'not json at all')
    const exit = await run(['--root', root, '--agent', 'pi,opencode'], root)
    expect(exit).toBe(1)
    expect(stderr).toContain('existing .pi/mcp.json is not valid JSON')
    expect(existsSync(join(root, 'opencode.json'))).toBe(true)
  })

  it('--dry-run lists the host file and writes nothing', async () => {
    const root = makeWorkspace()
    mkdirSync(join(root, '.pi'))
    const exit = await run(['--root', root, '--dry-run'], root)
    expect(exit).toBe(0)
    expect(existsSync(join(root, '.pi', 'mcp.json'))).toBe(false)
    expect(stdout).toContain('.pi/mcp.json')
  })
})

// ---------------------------------------------------------------------------
// Ownership (S4): krudo writes only krudo-* skills under .agents/skills
// ---------------------------------------------------------------------------

describe('krudo init owns only krudo-* skills under .agents/skills (S4)', () => {
  const OWN = "---\nname: code-review\ndescription: Review the changes.\n---\n\nThe project's own skill.\n"
  const THEIRS = "---\nname: their-skill\ndescription: Written by another tool.\n---\n\nNot krudo's to touch.\n"

  const withOtherSkills = (root: string): { own: string; theirs: string } => {
    const own = join(root, '.agents', 'skills', 'code-review', 'SKILL.md')
    const theirs = join(root, '.claude', 'skills', 'their-skill', 'SKILL.md')
    for (const [file, text] of [
      [own, OWN],
      [theirs, THEIRS]
    ] as const) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text, 'utf8')
    }
    return { own, theirs }
  }

  it('every skill path it writes is .agents/skills/krudo-*/SKILL.md; a skill of another name there, and anything under .claude/skills, is left byte for byte', async () => {
    const root = makeWorkspace()
    const { own, theirs } = withOtherSkills(root)

    expect(await run(['--root', root, '--json'], root)).toBe(0)

    const result = JSON.parse(stdout) as { skills: Array<{ path: string; action: string }> }
    expect(result.skills.length).toBeGreaterThan(0)
    for (const entry of result.skills) expect(entry.path).toMatch(/^\.agents\/skills\/krudo-[a-z0-9-]+\/SKILL\.md$/)
    expect(readFileSync(own, 'utf8')).toBe(OWN)
    expect(readFileSync(theirs, 'utf8')).toBe(THEIRS)
    expect(readdirSync(join(root, '.claude', 'skills'))).toEqual(['their-skill'])
    expect(readdirSync(join(root, '.agents', 'skills')).sort()).toEqual(
      [...skills.map((skill) => skill.name), 'code-review'].sort()
    )
  })

  it('with --hooks the one file under .claude is settings.json, and still no skill', async () => {
    const root = makeWorkspace()
    const { theirs } = withOtherSkills(root)

    expect(await run(['--root', root, '--hooks'], root)).toBe(0)

    expect(existsSync(join(root, '.claude', 'settings.json'))).toBe(true)
    expect(readFileSync(theirs, 'utf8')).toBe(THEIRS)
    expect(readdirSync(join(root, '.claude', 'skills'))).toEqual(['their-skill'])
  })
})

describe('the help of setup init agrees with what it writes', () => {
  it('names every skill it installs, and its example lists each one', () => {
    for (const skill of skills) {
      expect(init.help, skill.name).toContain(skill.name)
      expect(init.help, skill.name).toContain(`.agents/skills/${skill.name}/SKILL.md`)
    }
    const words = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']
    expect(init.help).toContain(`${words[skills.length]} skills`)
    // Both examples of the output list every skill: one as created, one as skipped.
    for (const skill of skills) {
      expect(
        init.help.match(new RegExp(`created  \\.agents/skills/${skill.name}/SKILL\\.md`, 'g')),
        skill.name
      ).toHaveLength(1)
      expect(
        init.help.match(new RegExp(`skipped  \\.agents/skills/${skill.name}/SKILL\\.md`, 'g')),
        skill.name
      ).toHaveLength(1)
    }
  })
})

// ---------------------------------------------------------------------------
// The ignore of krudo's own records (§11): a design is local, never committed
// ---------------------------------------------------------------------------

describe('setup init keeps krudo/designs/ out of the repository', () => {
  const project = (): string => {
    const dir = scratch()
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"name":"@test/init","type":"module"}\n')
    return dir
  }
  const jsonOf = async (
    args: ReadonlyArray<string>,
    cwd: string
  ): Promise<{ exit: number; result: Record<string, unknown> }> => {
    let text = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      text += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const exit = await init.main([...args, '--json'], cwd)
    vi.restoreAllMocks()
    return { exit, result: JSON.parse(text) as Record<string, unknown> }
  }
  const block =
    '# krudo: a design or a change is a local record of who agreed what; it is never committed\n**/krudo/designs/\n**/krudo/changes/\n'

  it('the .gitignore of the krudo root gains **/krudo/designs/ and **/krudo/changes/ beside what it holds, once; without one it is created', async () => {
    const root = project()
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
    const first = await jsonOf([], root)
    expect(first.exit).toBe(0)
    expect(first.result['gitignore']).toEqual({ path: '.gitignore', action: 'updated' })
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(`node_modules/\n\n${block}`)
    const again = await jsonOf([], root)
    expect(again.result['gitignore']).toEqual({ path: '.gitignore', action: 'skipped' })
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(`node_modules/\n\n${block}`)
    const bare = project()
    const created = await jsonOf([], bare)
    expect(created.result['gitignore']).toEqual({ path: '.gitignore', action: 'created' })
    expect(readFileSync(join(bare, '.gitignore'), 'utf8')).toBe(block)
  })

  it('a dry run says what it would do and writes nothing; the text output lists the file with its action', async () => {
    const root = project()
    writeFileSync(join(root, '.gitignore'), 'dist/\n')
    const dry = await jsonOf(['--dry-run'], root)
    expect(dry.result['gitignore']).toEqual({ path: '.gitignore', action: 'updated' })
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('dist/\n')
    let text = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      text += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await init.main([], root)
    expect(text).toContain('updated  .gitignore')
    expect(init.help).toContain('Writes six kinds of file')
    expect(init.help).toContain('**/krudo/designs/')
    expect(init.help).toContain('**/krudo/changes/')
  })

  it('a .gitignore that already holds the designs line from an earlier krudo gains the changes line alone, with no second comment (decision 82)', async () => {
    const root = project()
    writeFileSync(
      join(root, '.gitignore'),
      'node_modules/\n\n# krudo: a design is a local record of who agreed what; it is never committed\n**/krudo/designs/\n'
    )
    const first = await jsonOf([], root)
    expect(first.result['gitignore']).toEqual({ path: '.gitignore', action: 'updated' })
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(
      'node_modules/\n\n# krudo: a design is a local record of who agreed what; it is never committed\n**/krudo/designs/\n**/krudo/changes/\n'
    )
    const again = await jsonOf([], root)
    expect(again.result['gitignore']).toEqual({ path: '.gitignore', action: 'skipped' })
  })
})

describe('the real binary — setup init outside a git repo', () => {
  it('writes the files, exits 0 and prints nothing on stderr when there is no git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'krudo-no-git-'))
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'no-git' }) + '\n')
      const result = spawnSync(
        process.execPath,
        [join(import.meta.dirname, '../bin/krudo.mjs'), 'setup', 'init', '--root', dir],
        { encoding: 'utf8', cwd: dir }
      )
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(existsSync(join(dir, '.agents', 'skills', 'krudo-done', 'SKILL.md'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
