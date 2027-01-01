import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import {
  collect,
  evidenceDir,
  knownKey,
  latestFile,
  normalizeSlot,
  openRun,
  readLatest,
  slotKey
} from '../src/evidence.js'

const line = (id: string, boundary: string, executorIndex?: number): string =>
  JSON.stringify(
    executorIndex === undefined
      ? { id, boundary, vacuous: false, status: 'passed' }
      : { id, boundary, executorIndex, vacuous: false, status: 'passed' }
  )

const tempRoot = (): string => mkdtempSync(join(tmpdir(), 'krudo-evidence-'))

it.effect('a run folder is gathered into the latest evidence, then removed', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const dir = yield* openRun(root, 'run-1')
    writeFileSync(
      join(dir, '1.jsonl'),
      [line('shopping-cart.a', 'domain'), 'not json', '', line('shopping-cart.a', 'api')].join('\n')
    )
    writeFileSync(join(dir, '2.jsonl'), line('catalog.b', 'api') + '\n')
    writeFileSync(join(dir, 'ignored.txt'), 'a runner would not write this')

    const collected = yield* collect(root, dir, true)

    expect(collected.unreadable).toBe(1)
    expect(collected.evidence.root).toBe(root)
    expect(collected.evidence.records).toEqual([
      { id: 'shopping-cart.a', boundary: 'domain', executorIndex: 0, vacuous: false, status: 'passed' },
      { id: 'shopping-cart.a', boundary: 'api', executorIndex: 0, vacuous: false, status: 'passed' },
      { id: 'catalog.b', boundary: 'api', executorIndex: 0, vacuous: false, status: 'passed' }
    ])
    expect(collected.evidence.known).toEqual({
      [knownKey('shopping-cart.a')]: ['domain#0', 'api#0'],
      [knownKey('catalog.b')]: ['api#0']
    })
    expect(existsSync(dir)).toBe(false)

    const latest = readLatest(root)
    expect(latest?.records).toEqual(collected.evidence.records)
    expect(latest?.known).toEqual(collected.evidence.known)
    expect(latest?.at).toBe(collected.evidence.at)
  })
)

it.effect('a failed run cannot shrink what a claim is known to be proven at; a clean run redefines it', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const key = knownKey('shopping-cart.a')
    const gather = (id: string, boundaries: ReadonlyArray<string>, clean: boolean) =>
      Effect.gen(function* () {
        const dir = yield* openRun(root, id)
        writeFileSync(join(dir, '1.jsonl'), boundaries.map((b) => line('shopping-cart.a', b)).join('\n') + '\n')
        return yield* collect(root, dir, clean)
      })

    expect((yield* gather('run-1', ['domain', 'api', 'browser'], true)).evidence.known[key]).toEqual([
      'domain#0',
      'api#0',
      'browser#0'
    ])
    // The test script stopped early: the browser tests never ran.
    const failed = yield* gather('run-2', ['domain'], false)
    expect(failed.evidence.records.map((r) => r.boundary)).toEqual(['domain'])
    expect(failed.evidence.known[key]).toEqual(['domain#0', 'api#0', 'browser#0'])
    expect((yield* gather('run-3', ['domain'], true)).evidence.known[key]).toEqual(['domain#0'])
  })
)

it.effect('two executors on the same boundary are remembered as separate slots', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const dir = yield* openRun(root, 'run-1')
    writeFileSync(
      join(dir, '1.jsonl'),
      [line('shopping-cart.a', 'Cli', 0), line('shopping-cart.a', 'Cli', 1)].join('\n') + '\n'
    )
    const collected = yield* collect(root, dir, true)
    expect(collected.evidence.known[knownKey('shopping-cart.a')]).toEqual(['Cli#0', 'Cli#1'])
  })
)

it.effect('a record without executorIndex is remembered as slot 0', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const dir = yield* openRun(root, 'run-1')
    writeFileSync(join(dir, '1.jsonl'), line('shopping-cart.a', 'Cli') + '\n')
    const collected = yield* collect(root, dir, true)
    expect(collected.evidence.known[knownKey('shopping-cart.a')]).toEqual(['Cli#0'])
  })
)

it.effect('slots are named by boundary and index; old bare entries normalize to slot 0', () =>
  Effect.sync(() => {
    expect(slotKey('Cli')).toBe('Cli#0')
    expect(slotKey('Cli', 2)).toBe('Cli#2')
    expect(normalizeSlot('Cli')).toBe('Cli#0')
    expect(normalizeSlot('Cli#1')).toBe('Cli#1')
  })
)

it.effect('without a run, there is no evidence', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    expect(readLatest(root)).toBeUndefined()
    yield* openRun(root, 'run-1')
    writeFileSync(latestFile(root), '{ not json')
    expect(readLatest(root)).toBeUndefined()
  })
)

it.effect('a record with executorIndex 1 round-trips with its slot, and known holds the compound key', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const dir = yield* openRun(root, 'run-1')
    writeFileSync(join(dir, '1.jsonl'), line('shopping-cart.a', 'Cli', 1) + '\n')

    const collected = yield* collect(root, dir, true)

    expect(collected.evidence.records).toEqual([
      { id: 'shopping-cart.a', boundary: 'Cli', executorIndex: 1, vacuous: false, status: 'passed' }
    ])
    expect(collected.evidence.known).toEqual({ [knownKey('shopping-cart.a')]: ['Cli#1'] })

    const latest = readLatest(root)
    expect(latest?.records).toEqual([
      { id: 'shopping-cart.a', boundary: 'Cli', executorIndex: 1, vacuous: false, status: 'passed' }
    ])
    expect(latest?.known).toEqual({ [knownKey('shopping-cart.a')]: ['Cli#1'] })
  })
)

it.effect('a legacy record and a legacy known list read as executor index 0', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    // A latest.json hand-written before executorIndex existed: no slot anywhere.
    mkdirSync(evidenceDir(root), { recursive: true })
    writeFileSync(
      latestFile(root),
      JSON.stringify({
        at: '2026-12-31T00:00:00.000Z',
        root,
        records: [{ id: 'shopping-cart.a', boundary: 'Cli', vacuous: false, status: 'passed' }],
        known: { 'shopping-cart.a': ['Cli'] }
      })
    )

    const latest = yield* Effect.sync(() => readLatest(root))

    expect(latest?.records).toEqual([
      { id: 'shopping-cart.a', boundary: 'Cli', executorIndex: 0, vacuous: false, status: 'passed' }
    ])
    expect(latest?.known).toEqual({ 'shopping-cart.a': ['Cli#0'] })
  })
)

it.effect('two executors on one boundary are known as two slots', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const dir = yield* openRun(root, 'run-1')
    writeFileSync(
      join(dir, '1.jsonl'),
      [line('shopping-cart.a', 'Cli', 0), line('shopping-cart.a', 'Cli', 1)].join('\n') + '\n'
    )

    const collected = yield* collect(root, dir, true)

    expect(collected.evidence.known[knownKey('shopping-cart.a')]).toEqual(['Cli#0', 'Cli#1'])
  })
)
