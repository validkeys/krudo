import { describe, expect, it } from 'vitest'
import { GitError, parseGitCatFileBatch } from '../src/gitrev.js'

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
