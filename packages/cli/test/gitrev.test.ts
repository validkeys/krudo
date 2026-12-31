import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { batchReadBlobs, GitError, parseGitCatFileBatch } from '../src/gitrev.js'

// ---------------------------------------------------------------------------
// parseGitCatFileBatch — synthetic framed input, no git: the framing is pinned
// by git-cat-file(1) — `<sha> <type> <size>\n<bytes>\n`, `<request> missing\n`
// where git holds nothing, answers in the order of the requests
// ---------------------------------------------------------------------------

/** One found answer, framed: `<40-hex> blob <size>\n` + the bytes + `\n`. */
const framed = (blob: Buffer, sha: string): Buffer =>
  Buffer.concat([Buffer.from(`${sha} blob ${blob.length}\n`), blob, Buffer.from('\n')])

/** A blob whose bytes vary by position, so a shift or a short read cannot pass unnoticed. */
const bytes = (size: number): Buffer => {
  const content = Buffer.alloc(size)
  for (let i = 0; i < size; i++) content[i] = i % 251
  return content
}

describe('parseGitCatFileBatch', () => {
  it('one blob: the header, the bytes, the separator — one entry with the exact bytes', () => {
    const content = Buffer.from('package domain\n\nvar X = 1\n')
    const answers = parseGitCatFileBatch(framed(content, 'a'.repeat(40)), ['internal/domain/x.go'])
    expect(answers).toHaveLength(1)
    expect(answers[0]).toEqual(content)
  })

  it('several blobs back to back, sizes unaligned to each other, in the requests order', () => {
    const first = bytes(3)
    const second = Buffer.from('export const y = 2\n')
    const third = bytes(17)
    const stream = Buffer.concat([
      framed(first, 'b'.repeat(40)),
      framed(second, 'c'.repeat(40)),
      framed(third, 'd'.repeat(40))
    ])
    const answers = parseGitCatFileBatch(stream, ['a.go', 'b.ts', 'c.py'])
    expect(answers).toEqual([first, second, third])
  })

  it('a missing answer between found answers: undefined in the right position, neighbors intact', () => {
    const before = Buffer.from('before\n')
    const after = Buffer.from('after\n')
    const stream = Buffer.concat([
      framed(before, 'b'.repeat(40)),
      Buffer.from('internal/domain/gone.go missing\n'),
      framed(after, 'd'.repeat(40))
    ])
    const answers = parseGitCatFileBatch(stream, ['a.go', 'internal/domain/gone.go', 'c.go'])
    expect(answers).toEqual([before, undefined, after])
  })

  it('a large blob (~300 KB) round-trips whole', () => {
    const content = bytes(300 * 1024)
    const answers = parseGitCatFileBatch(framed(content, 'a'.repeat(40)), ['big.bin'])
    expect(answers[0]?.length).toBe(content.length)
    expect(answers[0]).toEqual(content)
  })

  it('a declared size larger than the buffer is out of frame: GitError', () => {
    const stream = Buffer.from(`${'a'.repeat(40)} blob ${300 * 1024}\nshort\n`)
    expect(() => parseGitCatFileBatch(stream, ['big.bin'])).toThrow(GitError)
  })

  it('a header of another shape is out of frame: GitError', () => {
    expect(() => parseGitCatFileBatch(Buffer.from('not a header\n'), ['a.go'])).toThrow(GitError)
  })

  it('bytes left over after the last answer are out of frame: GitError', () => {
    const content = Buffer.from('x\n')
    const stream = Buffer.concat([framed(content, 'a'.repeat(40)), Buffer.from('trailing\n')])
    expect(() => parseGitCatFileBatch(stream, ['a.go'])).toThrow(GitError)
  })

  it('a truncated stream — fewer headers than requests — is out of frame: GitError', () => {
    const stream = framed(Buffer.from('x\n'), 'a'.repeat(40))
    expect(() => parseGitCatFileBatch(stream, ['a.go', 'b.go'])).toThrow(GitError)
  })

  it('a header that never ends is out of frame: GitError', () => {
    expect(() => parseGitCatFileBatch(Buffer.from(`${'a'.repeat(40)} blob 5`), ['a.go'])).toThrow(GitError)
  })
})

// ---------------------------------------------------------------------------
// batchReadBlobs — one `git cat-file --batch` process per call, against a real
// temp repository (the scratch, git, write, commit idiom of rulelint.test.ts)
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A temp directory that is removed after the test. */
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-gitrev-'))
  dirs.push(dir)
  return dir
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** Stages everything and commits; returns the commit. */
const commit = (root: string, message: string): string => {
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

describe('batchReadBlobs', () => {
  it('every committed path maps to the exact committed text', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'internal/domain/old.go', 'package domain\n\nvar OLD = 1\n')
    write(root, 'internal/app/app.go', 'package app\n\nvar APP = 2\n')
    const revision = commit(root, 'init')
    const blobs = batchReadBlobs(root, revision, ['internal/domain/old.go', 'internal/app/app.go'])
    expect(blobs.get('internal/domain/old.go')?.toString('utf8')).toBe('package domain\n\nvar OLD = 1\n')
    expect(blobs.get('internal/app/app.go')?.toString('utf8')).toBe('package app\n\nvar APP = 2\n')
  })

  it('a path never committed is absent from the Map, not undefined-valued', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'a.txt', 'a\n')
    const revision = commit(root, 'init')
    const blobs = batchReadBlobs(root, revision, ['a.txt', 'never.txt'])
    expect(blobs.has('never.txt')).toBe(false)
    expect(blobs.get('a.txt')?.toString('utf8')).toBe('a\n')
  })

  it('a path committed at one revision and gone at another is absent at that other', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'gone.txt', 'still here\n')
    const first = commit(root, 'with the file')
    rmSync(join(root, 'gone.txt'))
    const second = commit(root, 'without it')
    expect(batchReadBlobs(root, first, ['gone.txt']).get('gone.txt')?.toString('utf8')).toBe('still here\n')
    expect(batchReadBlobs(root, second, ['gone.txt']).has('gone.txt')).toBe(false)
  })

  it('empty paths: an empty Map without spawning git — a root that is no repository still answers empty', () => {
    expect(batchReadBlobs(scratch(), 'HEAD', [])).toEqual(new Map())
  })

  it('a large committed file (~300 KB) round-trips whole', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    const content = bytes(300 * 1024)
    // Real bytes, written as bytes: a string would be UTF-8-encoded and grow past the blob.
    writeFileSync(join(root, 'big.bin'), content)
    const revision = commit(root, 'big')
    const blobs = batchReadBlobs(root, revision, ['big.bin'])
    expect(blobs.get('big.bin')?.length).toBe(content.length)
    expect(blobs.get('big.bin')).toEqual(content)
  })

  it('a path with a space in its name round-trips', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'docs/a file with a space.md', 'kept whole\n')
    const revision = commit(root, 'space')
    expect(
      batchReadBlobs(root, revision, ['docs/a file with a space.md'])
        .get('docs/a file with a space.md')
        ?.toString('utf8')
    ).toBe('kept whole\n')
  })

  it('a root that is not a git repository throws GitError', () => {
    expect(() => batchReadBlobs(scratch(), 'HEAD', ['a.txt'])).toThrow(GitError)
  })

  it('stderr output on a clean exit is a GitError, not a quoted curiosity', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'a.txt', 'a\n')
    const revision = commit(root, 'init')
    // GIT_TRACE makes git narrate to stderr while the batch run itself succeeds,
    // which is exactly the failure signal the typed error must carry.
    process.env['GIT_TRACE'] = '1'
    try {
      expect(() => batchReadBlobs(root, revision, ['a.txt'])).toThrow(GitError)
    } finally {
      delete process.env['GIT_TRACE']
    }
    // The same pass is clean again once git has nothing to say.
    expect(batchReadBlobs(root, revision, ['a.txt']).get('a.txt')?.toString('utf8')).toBe('a\n')
  })

  it('a path holding a newline is refused as GitError: the protocol cannot frame it', () => {
    const root = scratch()
    git(root, 'init', '-q', '-b', 'main')
    write(root, 'a.txt', 'a\n')
    const revision = commit(root, 'init')
    try {
      batchReadBlobs(root, revision, ['a.txt', 'tricky\nname.txt'])
      expect.unreachable('a newline path must be refused before any request is written')
    } catch (error) {
      expect(error).toBeInstanceOf(GitError)
      expect((error as Error).message).toContain('tricky\nname.txt')
    }
  })
})
