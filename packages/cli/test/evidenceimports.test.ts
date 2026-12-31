import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commands, main, verbs } from '../src/index.js'
import { evidenceImports, evidenceImportsVerb, type EvidenceImportsResult } from '../src/evidenceimports.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-evidence-'))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** A git repository on `main` with one commit, so a revision can be named. */
const repo = (): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  return root
}

const commit = (root: string): string => {
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
  return git(root, 'rev-parse', 'HEAD')
}

const ORDER = "import react from 'react'\nimport { store } from './storage.js'\nimport { config } from '@/config'\n"

/** A TypeScript project whose second import places and whose third is a tsconfig path alias. */
const tsProject = (): { root: string; head: string } => {
  const root = repo()
  write(root, 'tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }')
  write(root, 'src/app/storage.ts', 'export const store = 1\n')
  write(root, 'src/app/order.ts', ORDER)
  return { root, head: commit(root) }
}

const run = (args: ReadonlyArray<string>, cwd: string) => evidenceImportsVerb.run(args, cwd)

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

describe('krudo evidence imports: the answer', () => {
  it('gives every import with its line and where it resolves; one krudo could not place is unverified, with what would', async () => {
    const { root, head } = tsProject()
    const answer = await run(['--json', '--root', root, 'src/app/order.ts'], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as EvidenceImportsResult
    expect(result).toEqual({
      path: 'src/app/order.ts',
      language: 'ts',
      imports: [
        { specifier: 'react', line: 1, resolution: { kind: 'external', specifier: 'react' } },
        { specifier: './storage.js', line: 2, resolution: { kind: 'path', path: 'src/app/storage.ts' } },
        {
          specifier: '@/config',
          line: 3,
          resolution: { kind: 'unverified', reason: 'a tsconfig path alias', verifiedBy: 'a tsconfig paths resolver' }
        }
      ],
      unverified: [
        {
          path: 'src/app/order.ts',
          language: 'ts',
          reason: 'a tsconfig path alias',
          verifiedBy: 'a tsconfig paths resolver'
        }
      ],
      coverage: [{ language: 'ts', files: 1, imports: 3, resolved: 2, unresolved: 1, unverified: 1, parseErrors: 0 }],
      sources: [
        { source: 'tree-sitter', query: 'imports', revision: head, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }
      ],
      next: 'Some imports could not be placed; krudo rule lint names every file of the krudo root that could not be evaluated.',
      report: ''
    })
    expect(answer.diagnostics).toEqual([])
  })

  it('a file whose every import is placed exits 0, and a file with none says so', async () => {
    const { root } = tsProject()
    write(root, 'src/app/clean.ts', "import { store } from './storage.js'\n")
    write(root, 'src/app/empty.ts', 'export const x = 1\n')
    const clean = await run(['--json', '--root', root, 'src/app/clean.ts'], root)
    expect(clean.exit).toBe(0)
    const result = clean.result as EvidenceImportsResult
    expect(result.imports).toEqual([
      { specifier: './storage.js', line: 1, resolution: { kind: 'path', path: 'src/app/storage.ts' } }
    ])
    expect(result.unverified).toEqual([])
    expect(result.next).toBe('krudo rule lint evaluates every file against the architecture rules.')
    const empty = (await run(['--json', '--root', root, 'src/app/empty.ts'], root)).result as EvidenceImportsResult
    expect(empty.imports).toEqual([])
    expect(empty.coverage).toEqual([
      { language: 'ts', files: 1, imports: 0, resolved: 0, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
  })

  it('Go, Python, Java and Kotlin are read the same way', async () => {
    const root = repo()
    write(root, 'go.mod', 'module github.com/x/mod\n')
    write(root, 'internal/storage/store.go', 'package storage\n')
    write(root, 'app/__init__.py', '')
    write(root, 'app/storage.py', 'X = 1\n')
    write(root, 'app/order.py', 'from .storage import X\n')
    write(
      root,
      'src/main/java/com/x/mod/internal/storage/Store.java',
      'package com.x.mod.internal.storage;\npublic class Store {}\n'
    )
    write(
      root,
      'src/main/java/com/x/mod/internal/domain/Order.java',
      'package com.x.mod.internal.domain;\nimport com.x.mod.internal.storage.Store;\npublic class Order {}\n'
    )
    write(root, 'src/main/kotlin/com/x/repo/internal/storage/Repo.kt', 'package com.x.repo.internal.storage\n')
    write(
      root,
      'src/main/kotlin/com/x/repo/internal/domain/Order.kt',
      'package com.x.repo.internal.domain\nimport com.x.repo.internal.storage.*\n'
    )
    const go = (await run(['--json', '--root', root, 'internal/storage/store.go'], root))
      .result as EvidenceImportsResult
    expect([go.language, go.imports, go.unverified]).toEqual(['go', [], []])
    const python = (await run(['--json', '--root', root, 'app/order.py'], root)).result as EvidenceImportsResult
    expect(python.imports).toEqual([
      { specifier: '.storage', line: 1, resolution: { kind: 'path', path: 'app/storage.py' } }
    ])
    const java = (await run(['--json', '--root', root, 'src/main/java/com/x/mod/internal/domain/Order.java'], root))
      .result as EvidenceImportsResult
    expect(java.imports).toEqual([
      {
        specifier: 'com.x.mod.internal.storage.Store',
        line: 2,
        resolution: { kind: 'path', path: 'src/main/java/com/x/mod/internal/storage/Store.java' }
      }
    ])
    const kotlin = (await run(['--json', '--root', root, 'src/main/kotlin/com/x/repo/internal/domain/Order.kt'], root))
      .result as EvidenceImportsResult
    expect(kotlin.imports).toEqual([
      {
        specifier: 'com.x.repo.internal.storage.*',
        line: 2,
        resolution: { kind: 'path', path: 'src/main/kotlin/com/x/repo/internal/storage' }
      }
    ])
  })

  it('a file whose parse error holds an import says its list may be short', async () => {
    const root = repo()
    write(root, 'src/broken.ts', "const a = require('./x'\nimport d from './esm.js'\n")
    const answer = await run(['--json', '--root', root, 'src/broken.ts'], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as EvidenceImportsResult
    expect(result.imports).toEqual([])
    expect(result.unverified).toEqual([
      { path: 'src/broken.ts', language: 'ts', reason: 'parse error', verifiedBy: 'a ts grammar that parses this file' }
    ])
    expect(result.coverage).toEqual([
      { language: 'ts', files: 1, imports: 0, resolved: 0, unresolved: 0, unverified: 1, parseErrors: 1 }
    ])
  })

  it('an import that names no module is unverified with that reason, and the text says the list may be short', async () => {
    const root = repo()
    write(root, 'src/a.ts', 'export const a = 1\n')
    write(root, 'src/loader.ts', "import { a } from './a.js'\nconst load = (file: string) => import(file)\n")
    const answer = await run(['--json', '--root', root, 'src/loader.ts'], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as EvidenceImportsResult
    expect(result.unverified).toEqual([
      {
        path: 'src/loader.ts',
        language: 'ts',
        reason: 'an import names no module',
        verifiedBy: 'a module written where the import is'
      }
    ])
    expect(result.coverage).toEqual([
      { language: 'ts', files: 1, imports: 1, resolved: 1, unresolved: 0, unverified: 1, parseErrors: 0 }
    ])
    expect(answer.text).toContain(
      'The import list may be short: an import names no module — verified by a module written where the import is'
    )
  })

  it('a const the file names places the dynamic import it feeds, and the file is verified', async () => {
    const root = repo()
    write(root, 'src/a.ts', 'export const a = 1\n')
    write(root, 'src/loader.ts', "import { a } from './a.js'\nconst P = './a.js'\nconst m = import(P)\n")
    const answer = await run(['--json', '--root', root, 'src/loader.ts'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as EvidenceImportsResult
    expect(result.unverified).toEqual([])
    expect(result.imports).toEqual([
      { specifier: './a.js', line: 1, resolution: { kind: 'path', path: 'src/a.ts' } },
      { specifier: './a.js', line: 3, resolution: { kind: 'path', path: 'src/a.ts' } }
    ])
    expect(result.coverage).toEqual([
      { language: 'ts', files: 1, imports: 2, resolved: 2, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
  })

  it('a template that names a prefix places the directory it names, and the file is verified', async () => {
    const root = repo()
    write(root, 'src/plugins/admin.ts', 'export const a = 1\n')
    write(root, 'src/loader2.ts', 'import(`./plugins/${name}.ts`)\n')
    const answer = await run(['--json', '--root', root, 'src/loader2.ts'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as EvidenceImportsResult
    expect(result.unverified).toEqual([])
    expect(result.imports).toEqual([
      { specifier: './plugins/', line: 1, resolution: { kind: 'path', path: 'src/plugins' } }
    ])
    expect(result.coverage).toEqual([
      { language: 'ts', files: 1, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
  })

  it('a parse error after a whole import list is counted and leaves the imports placed', async () => {
    const root = repo()
    write(root, 'src/a.ts', 'export const a = 1\n')
    write(root, 'src/late.ts', "import { a } from './a.js'\n\nconst broken = = 1\n")
    const answer = await run(['--json', '--root', root, 'src/late.ts'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as EvidenceImportsResult
    expect(result.unverified).toEqual([])
    expect(result.coverage).toEqual([
      { language: 'ts', files: 1, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 1 }
    ])
  })
})

// ---------------------------------------------------------------------------
// The text
// ---------------------------------------------------------------------------

describe('krudo evidence imports: the text', () => {
  it('lists each import by its line and where it resolves, then the coverage line, the source and next', async () => {
    const { root } = tsProject()
    const { text } = await run(['--root', root, 'src/app/order.ts'], root)
    expect(text.split('\n')).toEqual([
      'src/app/order.ts (ts): 3 imports, 2 placed, 1 unverified',
      '',
      '    1  react                       package',
      '    2  ./storage.js                → src/app/storage.ts',
      '    3  @/config                    unverified: a tsconfig path alias — verified by a tsconfig paths resolver',
      '',
      'coverage: ts 2 imports resolved, 1 import unresolved, 1 file unverified (a tsconfig path alias)',
      `source: tree-sitter at ${git(root, 'rev-parse', 'HEAD').slice(0, 7)}`,
      '',
      'next: Some imports could not be placed; krudo rule lint names every file of the krudo root that could not be evaluated.'
    ])
  })

  it('a long specifier widens the column, so a space always separates it from where it resolves', async () => {
    const root = repo()
    write(root, 'go.mod', 'module github.com/x/mod\n')
    write(root, 'internal/storage/store.go', 'package storage\n')
    write(root, 'internal/app/app.go', 'package app\n')
    write(root, 'internal/domain/order.go', 'package domain\n\nimport "github.com/x/mod/internal/app"\n')
    const { text } = await run(['--root', root, 'internal/domain/order.go'], root)
    expect(text).toContain('\n    3  github.com/x/mod/internal/app  → internal/app\n')
  })

  it('a file that could not be read whole says so before its imports', async () => {
    const root = repo()
    write(root, 'src/broken.ts', "const a = require('./x'\nimport d from './esm.js'\n")
    const { text } = await run(['--root', root, 'src/broken.ts'], root)
    expect(text).toContain('src/broken.ts (ts): 0 imports, 0 placed, 1 unverified')
    expect(text).toContain('The import list may be short: parse error — verified by a ts grammar that parses this file')
  })
})

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

describe('krudo evidence imports: usage', () => {
  const usage = async (args: ReadonlyArray<string>, cwd: string, expected: string): Promise<void> => {
    const answer = await run(args, cwd)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain(expected)
    expect(answer.text).toBe('')
  }

  it('takes one path', async () => {
    const { root } = tsProject()
    await usage(['--root', root], root, 'evidence imports takes one path')
    await usage(['--root', root, 'a.ts', 'b.ts'], root, 'evidence imports takes one path')
    await usage(['--nope', '--root', root, 'a.ts'], root, '--nope')
  })

  it('the path is relative to the current directory, and must be a file under the krudo root', async () => {
    const { root } = tsProject()
    const from = join(root, 'src/app')
    expect((await run(['--json', '--root', root, 'order.ts'], from)).result).toMatchObject({ path: 'src/app/order.ts' })
    await usage(['--root', root, join(root, '..', 'elsewhere.ts')], root, 'is outside the krudo root')
    await usage(['--root', root, 'src/nope.ts'], root, 'no file at src/nope.ts under the krudo root')
  })

  it.skipIf(realpathSync(tmpdir()) === tmpdir())(
    'the root given one way and a working directory the system reports another way still find the file',
    async () => {
      // macOS hands out /var/… where the system reports /private/var/…: both name one folder.
      const { root } = tsProject()
      const canonical = realpathSync(root)
      expect(canonical).not.toBe(root)
      const oneWay = await run(['--json', '--root', root, 'src/app/order.ts'], canonical)
      expect(oneWay.exit).toBe(1)
      expect((oneWay.result as EvidenceImportsResult).path).toBe('src/app/order.ts')
      const otherWay = await run(['--json', '--root', canonical, 'src/app/order.ts'], root)
      expect(otherWay.exit).toBe(1)
      expect((otherWay.result as EvidenceImportsResult).path).toBe('src/app/order.ts')
      // An absolute path named the other way from the root is still under it.
      const absolute = await run(['--json', '--root', canonical, join(root, 'src/app/order.ts')], scratch())
      expect(absolute.exit, absolute.diagnostics.join('\n')).toBe(1)
      expect((absolute.result as EvidenceImportsResult).path).toBe('src/app/order.ts')
    }
  )

  it('a file krudo does not read, and a language outside designs.languages, are usage errors', async () => {
    const { root } = tsProject()
    write(root, 'README.md', '# hi\n')
    await usage(['--root', root, 'README.md'], root, 'krudo does not read README.md')

    write(root, 'scripts/tool.py', 'import os\n')
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { languages: ['ts'] } }\n")
    await usage(
      ['--root', root, 'scripts/tool.py'],
      root,
      'python is outside designs.languages in krudo.config.ts (ts)'
    )
    // The same file with no allowlist is read.
    rmSync(join(root, 'krudo.config.ts'))
    expect((await run(['--json', '--root', root, 'scripts/tool.py'], root)).exit).toBe(0)
  })

  it('a config that cannot be loaded is a usage error', async () => {
    const { root } = tsProject()
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { languages: ['rust'] } }\n")
    await usage(['--root', root, 'src/app/order.ts'], root, 'designs.languages in krudo.config.ts names "rust"')
  })

  it('--help prints the help and exits 0', async () => {
    const { text, exit } = await run(['--help'], process.cwd())
    expect(exit).toBe(0)
    expect(text).toContain('krudo evidence imports')
    expect(text).toContain('relative to the current directory')
    expect(text).toContain('--root')
  })
})

describe('krudo evidence imports: the door rules', () => {
  it('prints nothing itself and writes nothing (P4)', async () => {
    const { root } = tsProject()
    const before = readdirSync(root, { recursive: true }).sort()
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await run(['--json', '--root', root, 'src/app/order.ts'], root)
    await run(['--root', root, 'src/app/order.ts'], root)
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before)
    expect(readFileSync(join(root, 'src/app/order.ts'), 'utf8')).toBe(ORDER)
  })

  it('without git the source names no revision', async () => {
    const root = scratch()
    write(root, 'src/a.ts', 'export const a = 1\n')
    write(root, 'src/b.ts', "import { a } from './a.js'\n")
    const answer = await run(['--json', '--root', root, 'src/b.ts'], root)
    expect((answer.result as EvidenceImportsResult).sources).toEqual([
      { source: 'tree-sitter', query: 'imports', revision: 'none', digest: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ])
  })

  it('is a command that prints what the verb gives', async () => {
    const { root } = tsProject()
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      out += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await evidenceImports.main(['--root', root, 'src/app/order.ts'], root)).toBe(1)
    expect(out).toContain('src/app/order.ts (ts): 3 imports')
    expect(statSync(root).isDirectory()).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Through the dispatcher
// ---------------------------------------------------------------------------

describe('krudo evidence imports through the command line', () => {
  const through = async (
    args: ReadonlyArray<string>,
    cwd: string
  ): Promise<{ exit: number; stdout: string; stderr: string }> => {
    let stdout = ''
    let stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderr += String(text)
      return true
    })
    const exit = await main([...args], cwd)
    return { exit, stdout, stderr }
  }

  it('the registry names evidence_imports, and krudo evidence imports dispatches to it', () => {
    expect(verbs['evidence_imports']).toBe(evidenceImportsVerb)
    expect(commands.map((command) => command.name)).toContain('evidence imports')
    expect(evidenceImports.name).toBe('evidence imports')
  })

  it('--help prints the help of the command; the group alone prints the group help; the main help lists it', async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')
    const command = await through(['evidence', 'imports', '--help'], process.cwd())
    expect(command.exit).toBe(0)
    expect(command.stdout).toContain('krudo evidence imports: the imports of one file')
    const group = await through(['evidence'], process.cwd())
    expect(group.exit).toBe(0)
    expect(group.stdout).toContain('krudo evidence imports')
    const help = await through(['--help'], process.cwd())
    expect(help.stdout).toContain('krudo evidence imports <path>')
    expect(help.stdout).toContain('krudo evidence imports')
  })

  it('without --json it prints the text with a blank line first, with it the JSON of the result, and a usage error goes to stderr', async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const { root, head } = tsProject()
    const reference = await evidenceImportsVerb.run(['--root', root, 'src/app/order.ts'], root)
    const text = await through(['evidence', 'imports', '--root', root, 'src/app/order.ts'], root)
    expect(text.exit).toBe(1)
    expect(text.stdout).toBe(`\n${reference.text}\n`)
    const json = await through(['evidence', 'imports', '--json', '--root', root, 'src/app/order.ts'], root)
    expect(json.exit).toBe(1)
    expect(JSON.parse(json.stdout)).toEqual(reference.result)
    expect((JSON.parse(json.stdout) as { sources: { revision: string }[] }).sources[0]!.revision).toBe(head)
    const usage = await through(['evidence', 'imports', '--root', root], root)
    expect(usage.exit).toBe(2)
    expect(usage.stdout).toBe('')
    expect(usage.stderr).toContain('evidence imports takes one path')
  })
})
