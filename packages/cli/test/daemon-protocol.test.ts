import { describe, expect, it } from 'vitest'
import { decode, encode, isRequest, type Request, type Response } from '../src/daemon-protocol.js'

const request: Request = {
  id: 1,
  verb: 'claims',
  args: ['--json'],
  cwd: '/home/user/project'
}

const response: Response = {
  id: 1,
  exit: 0,
  result: { claims: [] },
  text: '',
  diagnostics: ['a note'],
  cached: false
}

describe('encode / decode round-trip', () => {
  it('a request survives encode then decode', () => {
    const decoded = decode(encode(request))
    expect(decoded).toEqual(request)
  })

  it('a response with diagnostics and cached: true survives encode then decode', () => {
    const r: Response = { ...response, cached: true }
    const decoded = decode(encode(r))
    expect(decoded).toEqual(r)
  })

  it('the encoded line has exactly one newline, at the end', () => {
    const line = encode(request)
    expect(line.indexOf('\n')).toBe(line.length - 1)
    expect(line.endsWith('\n')).toBe(true)
  })
})

describe('decode rejects bad input', () => {
  it('an empty line decodes to undefined', () => {
    expect(decode('')).toBeUndefined()
    expect(decode('   ')).toBeUndefined()
  })

  it('text that is not JSON decodes to undefined', () => {
    expect(decode('not json at all')).toBeUndefined()
  })

  it('JSON without an id decodes to undefined', () => {
    expect(decode('{"verb":"claims","args":[]}')).toBeUndefined()
  })
})

describe('isRequest', () => {
  it('tells a request from a response', () => {
    expect(isRequest(request)).toBe(true)
    expect(isRequest(response)).toBe(false)
  })
})
