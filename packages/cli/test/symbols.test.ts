import { describe, expect, it } from 'vitest'
import { tsJsSymbols } from '../src/symbols.js'

const tsFixture = `export function alpha(): number {
  return 1
}

function beta(): string {
  return 'b'
}

class Widget {
  start(): void {}
  stop(): void {}
}

interface Part {
  name: string
}

type Alias = string | number

enum Tone {
  High,
  Low
}

export const LIMIT = 10

const hidden = 5
`

const jsFixture = `export function gamma() {
  return 1
}

function delta() {}

class Cog {
  spin() {}
}

export const TOP = 3

var loose = 1
let moved = 2
`

const tsxFixture = `export function Badge({ label }: { readonly label: string }) {
  return <span>{label}</span>
}
`

const brokenFixture = `function broken( {
  return 1
`

describe('tsJsSymbols', () => {
  it('reads every declaration of a TypeScript source with its kind, line and source', () => {
    expect(tsJsSymbols(tsFixture, 'src/thing.ts')).toEqual([
      { name: 'alpha', kind: 'function', path: 'src/thing.ts', line: 1, source: 'oxc' },
      { name: 'beta', kind: 'function', path: 'src/thing.ts', line: 5, source: 'oxc' },
      { name: 'Widget', kind: 'class', path: 'src/thing.ts', line: 9, source: 'oxc' },
      { name: 'start', kind: 'method', path: 'src/thing.ts', line: 10, source: 'oxc' },
      { name: 'stop', kind: 'method', path: 'src/thing.ts', line: 11, source: 'oxc' },
      { name: 'Part', kind: 'interface', path: 'src/thing.ts', line: 14, source: 'oxc' },
      { name: 'Alias', kind: 'type', path: 'src/thing.ts', line: 18, source: 'oxc' },
      { name: 'Tone', kind: 'type', path: 'src/thing.ts', line: 20, source: 'oxc' },
      { name: 'LIMIT', kind: 'constant', path: 'src/thing.ts', line: 25, source: 'oxc' }
    ])
  })

  it('counts declarations whether exported or not, and export matters only for constants', () => {
    const hits = tsJsSymbols(tsFixture, 'src/thing.ts')
    // beta, Widget, Part, Alias and Tone are not exported and still count.
    expect(hits.some((hit) => hit.name === 'beta')).toBe(true)
    // A plain const is not a constant of the table; only export const is.
    expect(hits.some((hit) => hit.name === 'hidden')).toBe(false)
  })

  it('reads a JavaScript source the same way, without the type shapes', () => {
    expect(tsJsSymbols(jsFixture, 'src/cog.js')).toEqual([
      { name: 'gamma', kind: 'function', path: 'src/cog.js', line: 1, source: 'oxc' },
      { name: 'delta', kind: 'function', path: 'src/cog.js', line: 5, source: 'oxc' },
      { name: 'Cog', kind: 'class', path: 'src/cog.js', line: 7, source: 'oxc' },
      { name: 'spin', kind: 'method', path: 'src/cog.js', line: 8, source: 'oxc' },
      { name: 'TOP', kind: 'constant', path: 'src/cog.js', line: 11, source: 'oxc' }
    ])
  })

  it('parses a .tsx component function', () => {
    expect(tsJsSymbols(tsxFixture, 'src/Badge.tsx')).toEqual([
      { name: 'Badge', kind: 'function', path: 'src/Badge.tsx', line: 1, source: 'oxc' }
    ])
  })

  it('gives nothing for a source with a syntax error, without throwing', () => {
    // The pinned posture: an unparseable file yields [], never partial symbols.
    expect(tsJsSymbols(brokenFixture, 'src/broken.ts')).toEqual([])
  })
})
