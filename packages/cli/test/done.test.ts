import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Evidence } from '@krudo/core'
import { type Claim } from '../src/claims.js'
import { format, judge, toJson, type Verdict } from '../src/done.js'
import { type EvidenceFile, knownKey } from '../src/evidence.js'

const claim = (name: string, dir = 'packages/shop'): Claim => ({
  id: `${dir.replace('packages/', '')}.${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}`,
  name,
  feature: 'Test feature',
  domain: undefined,
  system: undefined,
  export: name,
  file: `${dir}/features/claims.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  givens: [],
  registrationCount: 0,
  executors: [],
  meta: {},
  context: undefined
})

const record = (id: string, boundary: string, status: Evidence['status'], vacuous = false): Evidence => ({
  id,
  boundary,
  vacuous,
  status
})

const run = (records: ReadonlyArray<Evidence>, at = '2026-12-08T21:00:00.000Z'): EvidenceFile => ({
  at,
  root: '/repo',
  records,
  known: {}
})

const registration = (v: Verdict, name: string) => v.claims.find(({ claim }) => claim.name === name)?.registrations

it.effect('a claim is done when it passes at every executor that ran it', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'domain', 'passed'), record(a.id, 'api', 'passed', true)]))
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
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'domain', 'passed'), record(a.id, 'api', 'failed')]))
    expect(v.done).toBe(false)
    expect(registration(v, 'a')).toEqual([
      { boundary: 'domain', status: 'passed' },
      { boundary: 'api', status: 'failed' }
    ])
    expect(v.reasons).toEqual([`${a.id} (packages/shop) fails at api`])
  })
)

it.effect('a claim that still passes when act does nothing is vacuous', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'browser', 'passed'), record(a.id, 'browser', 'failed', true)]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'browser', status: 'vacuous' }])
    expect(v.reasons).toEqual([`${a.id} (packages/shop) still passes at browser when act does nothing`])
  })
)

it.effect('a claim no executor ran is not done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const b = claim('b')
    const v = judge([a, b], run([record(a.id, 'api', 'passed')]))
    expect(registration(v, 'b')).toEqual([])
    expect(v.reasons).toEqual([
      `${b.id} (packages/shop) was never run: no executor is registered for it, or its tests were not run`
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

it.effect('records for claims that no longer exist are listed as stale', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'passed'), record('old.old', 'api', 'failed')]))
    expect(v.done).toBe(true)
    expect(v.stale).toEqual(['old.old'])
  })
)

it.effect('an executor that ran before but not this time is named', () =>
  Effect.sync(() => {
    const a = claim('a')
    const evidence: EvidenceFile = {
      ...run([record(a.id, 'domain', 'passed')]),
      known: { [knownKey(a.id)]: ['domain', 'browser'] }
    }
    const v = judge([a], evidence)
    expect(v.claims[0]?.registrations).toEqual([{ boundary: 'domain', status: 'passed' }])
    expect(v.claims[0]?.notRun).toEqual(['browser'])
    expect(v.done).toBe(false)
    expect(v.reasons).toEqual([`${a.id} (packages/shop) was not run at browser in this run`])
    expect(format(v)).toContain('domain ok, browser not run')
  })
)

it.effect('with retries, the last attempt is the one that counts', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'failed'), record(a.id, 'api', 'passed')]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'api', status: 'passed' }])
  })
)

it.effect('text shows each claim with its executors, then why it is not done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const text = format(judge([a], run([record(a.id, 'api', 'passed'), record(a.id, 'browser', 'failed', true)])))
    expect(text).toContain('evidence from 2026-12-08T21:00:00.000Z')
    expect(text).toContain('api ok, browser VACUOUS')
    expect(text).toContain('not done:')
  })
)

it.effect('JSON flattens each claim next to its registrations', () =>
  Effect.sync(() => {
    const a = claim('a')
    const parsed = JSON.parse(toJson(judge([a], run([record(a.id, 'api', 'passed')])))) as Verdict & {
      claims: ReadonlyArray<Claim & { registrations: unknown }>
    }
    expect(parsed.done).toBe(true)
    expect(parsed.claims[0]).toMatchObject({ name: 'a', dir: 'packages/shop' })
    expect(parsed.claims[0]?.registrations).toEqual([{ boundary: 'api', status: 'passed' }])
  })
)

it.effect.fails('text names the system and the domain on the line of the claim', () =>
  Effect.sync(() => {
    // O5: format puts "system › domain" on lines[lines.length - 2], which is the blank line
    // above the claim, instead of on the claim's own line.
    const a: ReturnType<typeof claim> = {
      ...claim('a'),
      domain: 'Wing',
      system: 'Mall',
      id: 'mall.wing.test-feature.a'
    }
    const v = judge([a], run([record(a.id, 'api', 'passed')]))
    const text = format(v)
    // The claim line should read "Mall › Wing  Test feature  a".
    expect(text).toContain('Mall › Wing  Test feature  a')
    // The line before it must be blank (empty string in the joined output).
    const lines = text.split('\n')
    const claimLineIdx = lines.findIndex((l) => l.includes('Mall › Wing  Test feature  a'))
    expect(claimLineIdx).toBeGreaterThan(0)
    expect(lines[claimLineIdx - 1]).toBe('')
  })
)
