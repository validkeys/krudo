import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { collect, knownKey, latestFile, openRun, readLatest } from '../src/evidence.js'

const line = (claim: string, boundary: string, cwd = 'packages/shop'): string =>
  JSON.stringify({ claim, boundary, vacuous: false, status: 'passed', cwd })

const tempRoot = (): string => mkdtempSync(join(tmpdir(), 'krudo-evidence-'))

it.effect('a run folder is gathered into the latest evidence, then removed', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const dir = yield* openRun(root, 'run-1')
    writeFileSync(join(dir, '1.jsonl'), [line('a', 'domain'), 'not json', '', line('a', 'api')].join('\n'))
    writeFileSync(join(dir, '2.jsonl'), line('b', 'api', '/elsewhere') + '\n')
    writeFileSync(join(dir, 'ignored.txt'), 'a runner would not write this')

    const collected = yield* collect(root, dir, true)

    expect(collected.unreadable).toBe(1)
    expect(collected.evidence.root).toBe(root)
    expect(collected.evidence.records).toEqual([
      { claim: 'a', boundary: 'domain', vacuous: false, status: 'passed', cwd: 'packages/shop' },
      { claim: 'a', boundary: 'api', vacuous: false, status: 'passed', cwd: 'packages/shop' },
      { claim: 'b', boundary: 'api', vacuous: false, status: 'passed', cwd: '/elsewhere' }
    ])
    expect(collected.evidence.known).toEqual({
      [knownKey('packages/shop', 'a')]: ['domain', 'api'],
      [knownKey('/elsewhere', 'b')]: ['api']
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
    const key = knownKey('packages/shop', 'a')
    const gather = (id: string, boundaries: ReadonlyArray<string>, clean: boolean) =>
      Effect.gen(function* () {
        const dir = yield* openRun(root, id)
        writeFileSync(join(dir, '1.jsonl'), boundaries.map((b) => line('a', b)).join('\n') + '\n')
        return yield* collect(root, dir, clean)
      })

    expect((yield* gather('run-1', ['domain', 'api', 'browser'], true)).evidence.known[key]).toEqual([
      'domain',
      'api',
      'browser'
    ])
    // The test script stopped early: the browser tests never ran.
    const failed = yield* gather('run-2', ['domain'], false)
    expect(failed.evidence.records.map((r) => r.boundary)).toEqual(['domain'])
    expect(failed.evidence.known[key]).toEqual(['domain', 'api', 'browser'])
    expect((yield* gather('run-3', ['domain'], true)).evidence.known[key]).toEqual(['domain'])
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
