import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Evidence } from '@krudo/core'
import { type Claim } from '../src/claims.js'
import { format, judge, toJson, type Verdict } from '../src/done.js'
import { type EvidenceFile, knownKey } from '../src/evidence.js'

const claim = (name: string, dir = 'packages/shop'): Claim => ({
  name,
  export: name,
  file: `${dir}/features/claims.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  givens: []
})

const record = (
  name: string,
  boundary: string,
  status: Evidence['status'],
  vacuous = false,
  cwd = 'packages/shop'
): Evidence => ({ claim: name, boundary, vacuous, status, cwd })

const run = (records: ReadonlyArray<Evidence>, at = '2026-12-08T21:00:00.000Z'): EvidenceFile => ({
  at,
  root: '/repo',
  records,
  known: {}
})

const registration = (v: Verdict, name: string) => v.claims.find(({ claim }) => claim.name === name)?.registrations

it.effect('a claim is done when it passes at every executor that ran it', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], run([record('a', 'domain', 'passed'), record('a', 'api', 'passed', true)]))
    expect(v.done).toBe(true)
    expect(v.evidenceAt).toBe('2026-12-08T21:00:00.000Z')
    expect(registration(v, 'a')).toEqual([
      { boundary: 'domain', status: 'passed' },
      { boundary: 'api', status: 'passed' }
    ])
    expect(v.reasons).toEqual([])
  })
)

it.effect('a failing test fails the claim at that executor', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], run([record('a', 'domain', 'passed'), record('a', 'api', 'failed')]))
    expect(v.done).toBe(false)
    expect(registration(v, 'a')).toEqual([
      { boundary: 'domain', status: 'passed' },
      { boundary: 'api', status: 'failed' }
    ])
    expect(v.reasons).toEqual(['a (packages/shop) fails at api'])
  })
)

it.effect('a claim that still passes when act does nothing is vacuous', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], run([record('a', 'browser', 'passed'), record('a', 'browser', 'failed', true)]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'browser', status: 'vacuous' }])
    expect(v.reasons).toEqual(['a (packages/shop) still passes at browser when act does nothing'])
  })
)

it.effect('a claim no executor ran is not done', () =>
  Effect.sync(() => {
    const v = judge([claim('a'), claim('b')], run([record('a', 'api', 'passed')]))
    expect(registration(v, 'b')).toEqual([])
    expect(v.reasons).toEqual([
      'b (packages/shop) was never run: no executor is registered for it, or its tests were not run'
    ])
  })
)

it.effect('with no evidence, nothing is done', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], undefined)
    expect(v.done).toBe(false)
    expect(v.evidenceAt).toBeUndefined()
    expect(v.reasons[0]).toBe('there is no evidence yet: run "krudo run" first')
  })
)

it.effect('the same claim in two packages is told apart by directory', () =>
  Effect.sync(() => {
    const v = judge([claim('a', 'packages/shop'), claim('a', 'packages/store')], run([record('a', 'api', 'passed')]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'api', status: 'passed' }])
    expect(v.claims[1]?.registrations).toEqual([])
    expect(v.reasons).toEqual([
      'a (packages/store) was never run: no executor is registered for it, or its tests were not run'
    ])
  })
)

it.effect('a record from an unknown directory is matched by name when the name is unique', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], run([record('a', 'api', 'passed', false, '/somewhere/else')]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'api', status: 'passed' }])
  })
)

it.effect('records for claims that no longer exist are listed as stale', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], run([record('a', 'api', 'passed'), record('old', 'api', 'failed')]))
    expect(v.done).toBe(true)
    expect(v.stale).toEqual(['old (packages/shop)'])
  })
)

it.effect('an executor that ran before but not this time is named', () =>
  Effect.sync(() => {
    const evidence: EvidenceFile = {
      ...run([record('a', 'domain', 'passed')]),
      known: { [knownKey('packages/shop', 'a')]: ['domain', 'browser'] }
    }
    const v = judge([claim('a')], evidence)
    expect(v.claims[0]?.registrations).toEqual([{ boundary: 'domain', status: 'passed' }])
    expect(v.claims[0]?.notRun).toEqual(['browser'])
    expect(v.done).toBe(false)
    expect(v.reasons).toEqual(['a (packages/shop) was not run at browser in this run'])
    expect(format(v)).toContain('domain ok, browser not run')
  })
)

it.effect('with retries, the last attempt is the one that counts', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], run([record('a', 'api', 'failed'), record('a', 'api', 'passed')]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'api', status: 'passed' }])
  })
)

it.effect('text shows each claim with its executors, then why it is not done', () =>
  Effect.sync(() => {
    const text = format(
      judge([claim('a')], run([record('a', 'api', 'passed'), record('a', 'browser', 'failed', true)]))
    )
    expect(text).toContain('evidence from 2026-12-08T21:00:00.000Z')
    expect(text).toContain('packages/shop  a')
    expect(text).toContain('api ok, browser VACUOUS')
    expect(text).toContain('not done:')
  })
)

it.effect('JSON flattens each claim next to its registrations', () =>
  Effect.sync(() => {
    const parsed = JSON.parse(toJson(judge([claim('a')], run([record('a', 'api', 'passed')])))) as Verdict & {
      claims: ReadonlyArray<Claim & { registrations: unknown }>
    }
    expect(parsed.done).toBe(true)
    expect(parsed.claims[0]).toMatchObject({ name: 'a', dir: 'packages/shop' })
    expect(parsed.claims[0]?.registrations).toEqual([{ boundary: 'api', status: 'passed' }])
  })
)
