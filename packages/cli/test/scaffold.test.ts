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
    expect(await run(['setup', 'scaffold'], dir)).toBe(0)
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
    expect(await run(['setup', 'scaffold'], dir)).toBe(0)
    expect(await run(['setup', 'scaffold'], dir)).toBe(0)
    expect(stdout).not.toContain('created')
    expect(stdout).toContain('skipped')
  })

  it('--json emits a parseable array of { path, action }', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), '{ "name": "my-app", "type": "module" }\n')
    expect(await run(['setup', 'scaffold', '--json'], dir)).toBe(0)
    const result = JSON.parse(stdout) as Array<{ path: string; action: string }>
    expect(result).toHaveLength(4)
    expect(result.every((r) => r.action === 'created')).toBe(true)
    expect(result.every((r) => typeof r.path === 'string')).toBe(true)
    // Paths are posix-relative (no absolute paths, no backslashes)
    expect(result.every((r) => !r.path.startsWith('/'))).toBe(true)
  })

  it('creates the krudo folder at the root of a fresh workspace that has several packages, and in none of them', async () => {
    // Nothing in this repository uses krudo yet, so the repository root is the krudo root.
    const root = scratch()
    writeFileSync(join(root, 'package.json'), '{ "private": true, "workspaces": ["packages/*"] }\n')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    for (const name of ['a', 'b']) {
      mkdirSync(join(root, 'packages', name), { recursive: true })
      writeFileSync(join(root, 'packages', name, 'package.json'), `{ "name": "${name}", "type": "module" }\n`)
    }
    expect(await run(['setup', 'scaffold', '--root', root], root)).toBe(0)
    for (const file of ['krudo/executors/.gitkeep', 'krudo/env.ts', 'krudo/index.ts', 'krudo.config.ts']) {
      expect(existsSync(join(root, file)), file).toBe(true)
    }
    for (const name of ['a', 'b']) expect(existsSync(join(root, 'packages', name, 'krudo'))).toBe(false)
    // Found from inside a package of the repository, it is still the root.
    expect(await run(['setup', 'scaffold'], join(root, 'packages', 'a'))).toBe(0)
    expect(stdout).not.toContain('created')
    expect(existsSync(join(root, 'packages', 'a', 'krudo'))).toBe(false)
  })

  it('scaffolds where a package already uses krudo: from inside it, and when it is named from the top', async () => {
    const root = scratch()
    writeFileSync(join(root, 'package.json'), '{ "private": true, "workspaces": ["packages/*"] }\n')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    for (const name of ['shop', 'store']) {
      mkdirSync(join(root, 'packages', name), { recursive: true })
      writeFileSync(join(root, 'packages', name, 'package.json'), `{ "name": "${name}", "type": "module" }\n`)
    }
    mkdirSync(join(root, 'packages', 'shop', 'krudo'), { recursive: true })
    writeFileSync(join(root, 'packages', 'shop', 'krudo', 'AGENTS.md'), '# How shop tests\n')
    const shop = join(root, 'packages', 'shop')
    // From inside the package that uses krudo, and from the top, where it is the only one that does.
    expect(await run(['setup', 'scaffold'], shop)).toBe(0)
    expect(await run(['setup', 'scaffold'], root)).toBe(0)
    expect(existsSync(join(shop, 'krudo.config.ts'))).toBe(true)
    expect(existsSync(join(root, 'krudo.config.ts'))).toBe(false)
    expect(existsSync(join(root, 'packages', 'store', 'krudo.config.ts'))).toBe(false)
    // A package that does not use krudo cannot be named.
    expect(await run(['setup', 'scaffold', 'store'], root)).toBe(1)
    expect(stderr).toContain('store does not use krudo. krudo keeps one folder, krudo/, at the root of the repository')
    expect(existsSync(join(root, 'packages', 'store', 'krudo'))).toBe(false)
  })

  it('from the top of a repository where two packages use krudo, refuses and names both', async () => {
    const root = scratch()
    writeFileSync(join(root, 'package.json'), '{ "private": true, "workspaces": ["packages/*"] }\n')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    for (const name of ['a', 'b']) {
      mkdirSync(join(root, 'packages', name, 'krudo'), { recursive: true })
      writeFileSync(join(root, 'packages', name, 'package.json'), `{ "name": "${name}", "type": "module" }\n`)
      writeFileSync(join(root, 'packages', name, 'krudo', 'AGENTS.md'), `# How ${name} tests\n`)
    }
    expect(await run(['setup', 'scaffold'], root)).toBe(1)
    expect(stderr).toContain(
      'several packages use krudo: packages/a, packages/b. krudo keeps one folder, krudo/, at the root of the repository; run from inside one of them to work there'
    )
    expect(existsSync(join(root, 'krudo.config.ts'))).toBe(false)
  })
})
