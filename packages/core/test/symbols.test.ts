import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import type { SymbolHit, SymbolKind, SymbolTable } from '../src/index.js'

// ---------------------------------------------------------------------------
// Fixtures: a sample hit of every kind, and a table whose lookup returns them
// ---------------------------------------------------------------------------

const kinds: ReadonlyArray<SymbolKind> = ['function', 'class', 'interface', 'method', 'type', 'constant']

/** One hit per kind, on consecutive lines, read half by oxc and half by the grammar. */
const sampleHits: ReadonlyArray<SymbolHit> = kinds.map((kind, index) => ({
  name: `${kind}Sample`,
  kind,
  path: 'krudo/sample.ts',
  line: index + 1,
  // oxc reads the TS/JS declarations; the tree-sitter grammar reads the rest.
  source: index % 2 === 0 ? 'oxc' : 'tree-sitter'
}))

/** An exact name answers alone; either flag widens the answer to every hit. */
const sampleTable: SymbolTable = {
  lookup: (query, options) =>
    options?.fuzzy === true || options?.prefix === true ? sampleHits : sampleHits.filter((hit) => hit.name === query)
}

// ---------------------------------------------------------------------------
// 1. A sample hit of every SymbolKind carries its fields
// ---------------------------------------------------------------------------

it.effect('a sample hit of every kind carries name, kind, path, line and source', () =>
  Effect.sync(() => {
    expect(sampleHits.map((hit) => hit.kind)).toEqual(kinds)
    for (const hit of sampleHits) {
      expect(hit.name).toBe(`${hit.kind}Sample`)
      expect(hit.path).toBe('krudo/sample.ts')
      // The line is 1-based, so the first hit sits on line 1.
      expect(hit.line).toBeGreaterThanOrEqual(1)
      expect(['oxc', 'tree-sitter']).toContain(hit.source)
    }
    // Both sides of the source union are exercised.
    expect(new Set(sampleHits.map((hit) => hit.source))).toEqual(new Set(['oxc', 'tree-sitter']))
  })
)

// ---------------------------------------------------------------------------
// 2. A SymbolTable's lookup answers the hits, with and without options
// ---------------------------------------------------------------------------

it.effect('lookup answers the hits and accepts the fuzzy and prefix options', () =>
  Effect.sync(() => {
    const exact = sampleTable.lookup('interfaceSample')
    expect(exact).toEqual([
      { name: 'interfaceSample', kind: 'interface', path: 'krudo/sample.ts', line: 3, source: 'oxc' }
    ])

    // The flags exist from the start so consumers never need an interface change.
    expect(sampleTable.lookup('Sample', { prefix: true })).toEqual(sampleHits)
    expect(sampleTable.lookup('interfacSmaple', { fuzzy: true })).toEqual(sampleHits)
    expect(sampleTable.lookup('interfacSmaple', { fuzzy: true, prefix: true })).toEqual(sampleHits)
  })
)
