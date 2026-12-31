import { describe, expect, it } from 'vitest'
import { buildSymbolTable, tsJsSymbols } from '../src/symbols.js'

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

const tableTs = `export function alpha(): number {
  return 1
}
`

const tableGo = `package domain

func Greet(name string) string { return "hi " + name }

type Speaker struct {
	Named string
}
`

const tablePy = `class Client:
    def get(self, path):
        return path

MAX_RETRIES = 3
`

describe('buildSymbolTable', () => {
  it('assembles the hits of a mixed root, each with the source that read it', async () => {
    const sources: Record<string, string> = {
      'src/app.ts': tableTs,
      'src/domain.go': tableGo,
      'src/client.py': tablePy
    }
    const table = await buildSymbolTable('.', Object.keys(sources), { read: (path) => sources[path] })
    expect(table.lookup('alpha')).toEqual([
      { name: 'alpha', kind: 'function', path: 'src/app.ts', line: 1, source: 'oxc' }
    ])
    expect(table.lookup('Greet')).toEqual([
      { name: 'Greet', kind: 'function', path: 'src/domain.go', line: 3, source: 'tree-sitter' }
    ])
    expect(table.lookup('Speaker')).toEqual([
      { name: 'Speaker', kind: 'class', path: 'src/domain.go', line: 5, source: 'tree-sitter' }
    ])
    expect(table.lookup('Client')).toEqual([
      { name: 'Client', kind: 'class', path: 'src/client.py', line: 1, source: 'tree-sitter' }
    ])
    expect(table.lookup('MAX_RETRIES')).toEqual([
      { name: 'MAX_RETRIES', kind: 'constant', path: 'src/client.py', line: 5, source: 'tree-sitter' }
    ])
  })

  it('skips files of unknown extensions without throwing, leaving the other hits whole', async () => {
    const sources: Record<string, string> = {
      'src/app.ts': tableTs,
      'Component.vue': '<template>hi</template>',
      'notes.md': '# notes'
    }
    const table = await buildSymbolTable('.', ['src/app.ts', 'Component.vue', 'notes.md'], {
      read: (path) => sources[path]
    })
    expect(table.lookup('alpha')).toEqual([
      { name: 'alpha', kind: 'function', path: 'src/app.ts', line: 1, source: 'oxc' }
    ])
  })

  it('skips a file that cannot be read, without throwing', async () => {
    const sources: Record<string, string | undefined> = { 'src/app.ts': tableTs, 'src/gone.go': undefined }
    const table = await buildSymbolTable('.', ['src/app.ts', 'src/gone.go'], { read: (path) => sources[path] })
    expect(table.lookup('Greet')).toEqual([])
    expect(table.lookup('alpha')).toEqual([
      { name: 'alpha', kind: 'function', path: 'src/app.ts', line: 1, source: 'oxc' }
    ])
  })
})

const lookupSources: Record<string, string> = {
  'src/widget.ts': `export class MyClass {
  run() {}
}

export function myFunction() {}
`
}

describe('SymbolTable.lookup', () => {
  it('finds a symbol by its exact name', async () => {
    const table = await buildSymbolTable('.', Object.keys(lookupSources), { read: (path) => lookupSources[path] })
    expect(table.lookup('MyClass')).toEqual([
      { name: 'MyClass', kind: 'class', path: 'src/widget.ts', line: 1, source: 'oxc' }
    ])
  })

  it('matches case-insensitively, by documented choice', async () => {
    const table = await buildSymbolTable('.', Object.keys(lookupSources), { read: (path) => lookupSources[path] })
    expect(table.lookup('myclass')).toEqual([
      { name: 'MyClass', kind: 'class', path: 'src/widget.ts', line: 1, source: 'oxc' }
    ])
  })

  it('gives nothing for a bare fragment, and the fragment with prefix', async () => {
    const table = await buildSymbolTable('.', Object.keys(lookupSources), { read: (path) => lookupSources[path] })
    expect(table.lookup('my')).toEqual([])
    expect(table.lookup('my', { prefix: true })).toEqual([
      { name: 'MyClass', kind: 'class', path: 'src/widget.ts', line: 1, source: 'oxc' },
      { name: 'myFunction', kind: 'function', path: 'src/widget.ts', line: 5, source: 'oxc' }
    ])
  })

  it('forgives a typo with fuzzy', async () => {
    const table = await buildSymbolTable('.', Object.keys(lookupSources), { read: (path) => lookupSources[path] })
    expect(table.lookup('MyClas', { fuzzy: true })).toEqual([
      { name: 'MyClass', kind: 'class', path: 'src/widget.ts', line: 1, source: 'oxc' }
    ])
  })

  it('gives the same order across calls', async () => {
    const table = await buildSymbolTable('.', Object.keys(lookupSources), { read: (path) => lookupSources[path] })
    const first = table.lookup('my', { prefix: true })
    const second = table.lookup('my', { prefix: true })
    expect(second).toEqual(first)
    // The order is by (path, line), not by score.
    expect(first.map((hit) => [hit.path, hit.line])).toEqual([
      ['src/widget.ts', 1],
      ['src/widget.ts', 5]
    ])
  })
})
