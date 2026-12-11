import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { init } from '../src/init.js'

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

/** Build a minimal two-package workspace. Returns root path. Package 'a' has a krudo folder. */
const makeWorkspace = (): string => {
  const root = scratch()
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, name: 'ws-root' }) + '\n')
  for (const name of ['a', 'b']) {
    mkdirSync(join(root, 'packages', name), { recursive: true })
    writeFileSync(join(root, 'packages', name, 'package.json'), JSON.stringify({ name: `@ws/${name}` }) + '\n')
  }
  // Package 'a' has a krudo folder, so it qualifies for a project rules file
  mkdirSync(join(root, 'packages', 'a', 'krudo'), { recursive: true })
  return root
}

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  stdout = ''
  stderr = ''
  capture()
  return init.main(args, cwd)
}

describe('krudo init (first run)', () => {
  it('creates the skill folder with SKILL.md, krudo/AGENTS.md in qualifying package, and root AGENTS.md with pointer', async () => {
    const root = makeWorkspace()
    const exit = await run(['--root', root], root)
    expect(exit).toBe(0)
    // The krudo-done skill is installed
    expect(existsSync(join(root, '.agents', 'skills', 'krudo-done', 'SKILL.md'))).toBe(true)
    // krudo/AGENTS.md is created for package 'a' (has krudo folder)
    expect(existsSync(join(root, 'packages', 'a', 'krudo', 'AGENTS.md'))).toBe(true)
    // krudo/AGENTS.md is NOT created for package 'b' (no krudo folder)
    expect(existsSync(join(root, 'packages', 'b', 'krudo', 'AGENTS.md'))).toBe(false)
    // Root AGENTS.md is created with the pointer block
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    const rootAgents = readFileSync(join(root, 'AGENTS.md'), 'utf8')
    expect(rootAgents).toContain('krudo/AGENTS.md')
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
      hooks: undefined
    }
    expect(result).toHaveProperty('skills')
    expect(result).toHaveProperty('projectRules')
    expect(result).toHaveProperty('pointer')
    // No --hooks flag, so hooks is not in the output (or is null/undefined)
    expect(result.hooks == null).toBe(true)
    expect(result.skills.every((s: { path: string }) => typeof s.path === 'string')).toBe(true)
  })
})

describe('krudo init -- project rules not overwritten', () => {
  it('leaves a krudo/AGENTS.md that has other text unchanged', async () => {
    const root = makeWorkspace()
    const customContent = '# My custom AGENTS\n\nProject-specific content here.\n'
    writeFileSync(join(root, 'packages', 'a', 'krudo', 'AGENTS.md'), customContent)
    await run(['--root', root], root)
    const content = readFileSync(join(root, 'packages', 'a', 'krudo', 'AGENTS.md'), 'utf8')
    expect(content).toBe(customContent)
    // Output should say 'skipped'
    expect(stdout).toContain('skipped')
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

describe('krudo init -- scope', () => {
  it('run from inside one package, only that package gets its krudo/AGENTS.md', async () => {
    const root = makeWorkspace()
    // Add krudo folder to both packages so both would qualify
    mkdirSync(join(root, 'packages', 'b', 'krudo'), { recursive: true })
    // Run from inside package 'a'
    const exit = await run([], join(root, 'packages', 'a'))
    expect(exit).toBe(0)
    expect(existsSync(join(root, 'packages', 'a', 'krudo', 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(root, 'packages', 'b', 'krudo', 'AGENTS.md'))).toBe(false)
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
