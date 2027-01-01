import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { expandPass, pairPass, readReasonFile, vacuousReason } from '../src/pass.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-pass-'))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// expandPass
// ---------------------------------------------------------------------------

describe('expandPass', () => {
  it('expands one token: a single number or a comma list', () => {
    expect(expandPass(['1,2'])).toEqual([1, 2])
    expect(expandPass(['1'])).toEqual([1])
  })

  it('expands a range', () => {
    expect(expandPass(['2-4'])).toEqual([2, 3, 4])
  })

  it('sorts ascending and dedupes across tokens', () => {
    expect(expandPass(['3', '1'])).toEqual([1, 3])
    expect(expandPass(['1', '1,2'])).toEqual([1, 2])
  })

  it('ignores non-numeric parts, and expands nothing without tokens', () => {
    expect(expandPass(['abc'])).toEqual([])
    expect(expandPass([])).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// pairPass
// ---------------------------------------------------------------------------

describe('pairPass', () => {
  it('pairs nothing when no pass tokens are given, whatever the reasons', () => {
    expect(pairPass([], ['a', 'b'], undefined)).toEqual({ ok: true, items: [] })
    expect(pairPass([], [], undefined)).toEqual({ ok: true, items: [] })
  })

  it('gives one shared reason to every item', () => {
    expect(pairPass(['1,2'], ['why'], undefined)).toEqual({
      ok: true,
      items: [
        { n: 1, reason: 'why' },
        { n: 2, reason: 'why' }
      ]
    })
  })

  it('gives each token its own reason when the reasons match the tokens', () => {
    expect(pairPass(['1', '2'], ['a', 'b'], undefined)).toEqual({
      ok: true,
      items: [
        { n: 1, reason: 'a' },
        { n: 2, reason: 'b' }
      ]
    })
    // A range inside one token shares that token's reason.
    expect(pairPass(['1,2', '3'], ['a', 'b'], undefined)).toEqual({
      ok: true,
      items: [
        { n: 1, reason: 'a' },
        { n: 2, reason: 'a' },
        { n: 3, reason: 'b' }
      ]
    })
  })

  it('gives reasons by position when they match the item count', () => {
    expect(pairPass(['1,2'], ['a', 'b'], undefined)).toEqual({
      ok: true,
      items: [
        { n: 1, reason: 'a' },
        { n: 2, reason: 'b' }
      ]
    })
  })

  it('takes the lines of a reason file in place of --reason values', () => {
    expect(pairPass(['1,2'], [], ['first', 'second'])).toEqual({
      ok: true,
      items: [
        { n: 1, reason: 'first' },
        { n: 2, reason: 'second' }
      ]
    })
  })

  it('refuses counts that pair no other way, naming the counts and the three forms', () => {
    const result = pairPass(['1', '2', '3'], ['a', 'b'], undefined)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('3 --pass')
    expect(result.message).toContain('2 --reason')
    expect(result.message).toContain('3 item')
    expect(result.message).toContain('one --reason for all')
    expect(result.message).toContain('one --reason per --pass')
    expect(result.message).toContain('--reason-file with one line per item')
  })

  it('names that a reason is required when none is given', () => {
    const result = pairPass(['1,2'], [], undefined)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('reason is required')
  })
})

// ---------------------------------------------------------------------------
// vacuousReason
// ---------------------------------------------------------------------------

describe('vacuousReason', () => {
  it('one word of assent says nothing, with or without a full stop, in any case', () => {
    for (const reason of ['ok', 'fine.', 'yes', 'done', 'noted']) {
      expect(vacuousReason(reason)).toBe(true)
    }
  })

  it('fewer than three words says nothing either', () => {
    expect(vacuousReason('Not ok')).toBe(true)
  })

  it('a reason of three words or more is a sentence', () => {
    expect(vacuousReason('No source for the types here')).toBe(false)
    expect(vacuousReason('skip: no source')).toBe(false)
  })

  it('leading and trailing spaces are trimmed first', () => {
    expect(vacuousReason('   ok   ')).toBe(true)
    expect(vacuousReason('  skip: no source  ')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// readReasonFile
// ---------------------------------------------------------------------------

describe('readReasonFile', () => {
  it('reads the trimmed non-empty lines of a file', () => {
    const path = join(scratch(), 'reasons.txt')
    writeFileSync(path, '  first  \n\tsecond\n\n')
    expect(readReasonFile(path)).toEqual({ ok: true, lines: ['first', 'second'] })
  })

  it('names the path when the file is missing', () => {
    const path = join(scratch(), 'no-such-file.txt')
    const result = readReasonFile(path)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('no-such-file.txt')
  })
})
