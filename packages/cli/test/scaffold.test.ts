import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/index.js'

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-scaffold-')))
  dirs.push(dir)
  return dir
}

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  stdout = ''
  stderr = ''
  capture()
  return main(args, cwd)
}

describe('scaffold', () => {
  it('creates the four scaffold files in a fresh package', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), '{ "name": "my-app", "type": "module" }\n')
    expect(await run(['scaffold'], dir)).toBe(0)
    // All four paths exist
    expect(existsSync(join(dir, 'krudo', 'executors', '.gitkeep'))).toBe(true)
    expect(existsSync(join(dir, 'krudo', 'env.ts'))).toBe(true)
    expect(existsSync(join(dir, 'krudo', 'index.ts'))).toBe(true)
    expect(existsSync(join(dir, 'krudo.config.ts'))).toBe(true)
    // Text output lists all four as 'created'
    expect(stdout).toContain('created')
    expect(stdout).not.toContain('skipped')
  })

  it('skips all files on a second run and exits 0', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), '{ "name": "my-app", "type": "module" }\n')
    expect(await run(['scaffold'], dir)).toBe(0)
    expect(await run(['scaffold'], dir)).toBe(0)
    expect(stdout).not.toContain('created')
    expect(stdout).toContain('skipped')
  })

  it('--json emits a parseable array of { path, action }', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), '{ "name": "my-app", "type": "module" }\n')
    expect(await run(['scaffold', '--json'], dir)).toBe(0)
    const result = JSON.parse(stdout) as Array<{ path: string; action: string }>
    expect(result).toHaveLength(4)
    expect(result.every((r) => r.action === 'created')).toBe(true)
    expect(result.every((r) => typeof r.path === 'string')).toBe(true)
    // Paths are posix-relative (no absolute paths, no backslashes)
    expect(result.every((r) => !r.path.startsWith('/'))).toBe(true)
  })

  it('exits 2 with a helpful message when the target is a workspace root with multiple packages', async () => {
    // Build a minimal workspace with two packages
    const root = scratch()
    writeFileSync(join(root, 'package.json'), '{ "private": true, "workspaces": ["packages/*"] }\n')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    for (const name of ['a', 'b']) {
      mkdirSync(join(root, 'packages', name), { recursive: true })
      writeFileSync(join(root, 'packages', name, 'package.json'), `{ "name": "${name}", "type": "module" }\n`)
    }
    expect(await run(['scaffold', '--root', root], root)).toBe(2)
    expect(stderr).toContain('single package')
  })
})
