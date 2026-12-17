import { afterEach, describe, expect, it, vi } from 'vitest'
import { coloursOn, head, quiet, cmd, good, caution, bad } from '../src/style.js'
import { emit, type VerbResult } from '../src/verb.js'
import { err } from '../src/command.js'

const ENV_KEYS = ['NO_COLOR', 'FORCE_COLOR'] as const

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  vi.restoreAllMocks()
})

describe('colours', () => {
  it('NO_COLOR keeps every helper plain, even with FORCE_COLOR set', () => {
    process.env['NO_COLOR'] = '1'
    process.env['FORCE_COLOR'] = '1'
    expect(coloursOn()).toBe(false)
    expect(head('Brief x')).toBe('Brief x')
    expect(cmd('krudo done')).toBe('krudo done')
  })

  it('FORCE_COLOR turns colour on without a terminal', () => {
    process.env['FORCE_COLOR'] = '1'
    expect(coloursOn()).toBe(true)
    expect(head('Brief x')).toBe('\x1b[1mBrief x\x1b[22m')
    expect(quiet('Why:')).toBe('\x1b[2mWhy:\x1b[22m')
    expect(cmd('krudo done')).toBe('\x1b[36mkrudo done\x1b[39m')
    expect(good('settled')).toBe('\x1b[32msettled\x1b[39m')
    expect(caution('[gap]')).toBe('\x1b[33m[gap]\x1b[39m')
    expect(bad('krudo:')).toBe('\x1b[31mkrudo:\x1b[39m')
  })

  it('without a terminal and without FORCE_COLOR, colour is off and the text is plain', () => {
    // The test runner captures stdout: it is not a TTY.
    expect(coloursOn()).toBe(false)
    expect(head('x')).toBe('x')
    expect(quiet('x')).toBe('x')
  })
})

describe('emit', () => {
  const result = (text: string): VerbResult<Record<string, never>> => ({
    exit: 0,
    result: {},
    text,
    diagnostics: []
  })

  const capture = (): { written: string } => {
    const holder = { written: '' }
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      holder.written += String(t)
      return true
    })
    return holder
  }

  it('a multi-line text block gets a blank line of its own before it', () => {
    const out = capture()
    emit(result('a\nb'), false)
    expect(out.written).toBe('\na\nb\n')
  })

  it('a single line sits flush, as before', () => {
    const out = capture()
    emit(result('one line'), false)
    expect(out.written).toBe('one line\n')
  })

  it('json mode is untouched: no leading blank, exactly the result', () => {
    const out = capture()
    emit(result('ignored'), true)
    expect(out.written).toBe('{}\n')
  })
})

describe('err', () => {
  it('the krudo: prefix is red when colour is on, and plain when it is off', () => {
    let written = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      written += String(t)
      return true
    })
    process.env['FORCE_COLOR'] = '1'
    err('krudo: no brief here')
    expect(written).toBe('\x1b[31mkrudo:\x1b[39m no brief here\n')
    delete process.env['FORCE_COLOR']
    written = ''
    err('krudo: no brief here')
    expect(written).toBe('krudo: no brief here\n')
  })
})
