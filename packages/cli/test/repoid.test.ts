import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { it as effectIt } from '@effect/vitest'
import { gitCommonDir, gitRemote, memoryFile, memoryHome, normalizeRemote, repositoryKey } from '../src/repoid.js'

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'repoid-test-'))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env['KRUDO_MEMORY_HOME']
})

// ---------------------------------------------------------------------------
// normalizeRemote
// ---------------------------------------------------------------------------

describe('normalizeRemote', () => {
  it('gives the same key for https with .git', () => {
    expect(normalizeRemote('https://github.com/validkeys/krudo.git')).toBe('github.com/validkeys/krudo')
  })

  it('gives the same key for https without .git', () => {
    expect(normalizeRemote('https://github.com/validkeys/krudo')).toBe('github.com/validkeys/krudo')
  })

  it('gives the same key for the git@ spelling', () => {
    expect(normalizeRemote('git@github.com:validkeys/krudo.git')).toBe('github.com/validkeys/krudo')
  })

  it('gives the same key for a remote with a user in the https URL', () => {
    expect(normalizeRemote('https://user@github.com/validkeys/krudo.git')).toBe('github.com/validkeys/krudo')
    expect(normalizeRemote('https://user@github.com/validkeys/krudo')).toBe('github.com/validkeys/krudo')
  })
})

// ---------------------------------------------------------------------------
// repositoryKey with no remote: two calls on the same folder give one key,
// two folders give two keys
// ---------------------------------------------------------------------------

describe('repositoryKey', () => {
  it('with no remote, two calls on the same common folder give the same key', () => {
    const a = repositoryKey(undefined, '/tmp/some-repo/.git')
    const b = repositoryKey(undefined, '/tmp/some-repo/.git')
    expect(a).toBe(b)
  })

  it('with no remote, two different common folders give two keys', () => {
    const a = repositoryKey(undefined, '/tmp/repo-a/.git')
    const b = repositoryKey(undefined, '/tmp/repo-b/.git')
    expect(a).not.toBe(b)
  })

  it('with a remote, the key is the normalised remote regardless of the folder', () => {
    const a = repositoryKey('https://github.com/validkeys/krudo.git', '/tmp/worktree-a/.git')
    const b = repositoryKey('https://github.com/validkeys/krudo.git', '/tmp/worktree-b/.git')
    expect(a).toBe(b)
    expect(a).toBe('github.com/validkeys/krudo')
  })
})

// ---------------------------------------------------------------------------
// memoryHome and memoryFile
// ---------------------------------------------------------------------------

describe('memoryHome', () => {
  it('uses KRUDO_MEMORY_HOME when set', () => {
    process.env['KRUDO_MEMORY_HOME'] = tmpDir
    expect(memoryHome()).toBe(tmpDir)
  })

  it('defaults to memory under ~/.config/krudo', () => {
    delete process.env['KRUDO_MEMORY_HOME']
    const home = memoryHome()
    expect(home).toMatch(/\.config[/\\]krudo[/\\]memory$/)
  })
})

describe('memoryFile', () => {
  it('puts the file under the home, in a folder named after the key', () => {
    process.env['KRUDO_MEMORY_HOME'] = tmpDir
    const key = 'github.com/validkeys/krudo'
    const file = memoryFile(key)
    // the folder is derived from the key with slashes replaced by dashes
    expect(file).toContain(tmpDir)
    expect(file).toMatch(/memory\.jsonl$/)
    // the folder is named after the key (slashes → dashes or similar slug)
    expect(file).toContain('github.com')
  })
})

// ---------------------------------------------------------------------------
// A repository with no origin
// ---------------------------------------------------------------------------

it.skipIf(process.platform === 'win32')(
  'with no origin, the first remote is named however it is named: its name is one argument to git, never a shell command',
  async () => {
    const root = realpathSync(tmpDir)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
    // Through a shell, "a&b" would run one command in the background and another after it.
    execFileSync('git', ['remote', 'add', 'a&b', 'https://example.com/up.git'], { cwd: root })
    expect(await Effect.runPromise(gitRemote(root))).toBe('https://example.com/up.git')
  }
)

// ---------------------------------------------------------------------------
// This repository has a remote; its key is a stable literal
// ---------------------------------------------------------------------------

effectIt('this repository has a remote, and its key is a stable literal', () =>
  Effect.gen(function* () {
    const root = join(import.meta.dirname, '..', '..', '..')
    const remote = yield* gitRemote(root)
    expect(remote).toBeDefined()
    const commonDir = yield* gitCommonDir(root)
    expect(commonDir).toBeDefined()
    const key = repositoryKey(remote, commonDir)
    // The key for validkeys/krudo — stable across machines that share the same remote
    expect(key).toBe('github.com/validkeys/krudo')
  })
)
