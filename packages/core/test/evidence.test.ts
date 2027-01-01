import { Context, Effect, Layer } from 'effect'
import { expect, it } from '@effect/vitest'
import { executor, feature, requirement } from '../src/index.js'
import { evidence, plan } from '../src/plan.js'

// ---------------------------------------------------------------------------
// Minimal test fixture: a stub Test value
// ---------------------------------------------------------------------------

/** A minimal Test stub — only the fields evidence() reads. */
const makeTest = (overrides?: object) => ({
  id: 'cart.add-to-cart',
  code: 'CART-R.add-to-cart',
  boundary: 'Web',
  executorIndex: 0,
  vacuous: false,
  ...overrides
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it.effect('evidence of a failed test with a message carries it', () =>
  Effect.sync(() => {
    const test = makeTest() as any
    const ev = evidence(test, 'failed', 'Expected button but got timeout\nLine 2\nLine 3')
    expect(ev.status).toBe('failed')
    expect(ev.error).toBe('Expected button but got timeout\nLine 2\nLine 3')
  })
)

it.effect('evidence of a passed test has no error, even when a message is given', () =>
  Effect.sync(() => {
    const test = makeTest() as any
    const ev = evidence(test, 'passed', 'some message')
    expect(ev.status).toBe('passed')
    expect(ev.error).toBeUndefined()
  })
)

it.effect('a message of ten lines keeps only its first five', () =>
  Effect.sync(() => {
    const test = makeTest() as any
    const tenLines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join('\n')
    const ev = evidence(test, 'failed', tenLines)
    expect(ev.status).toBe('failed')
    const lines = (ev.error ?? '').split('\n')
    expect(lines).toHaveLength(5)
    expect(lines[0]).toBe('Line 1')
    expect(lines[4]).toBe('Line 5')
  })
)

it.effect('evidence of a passed test is exactly the base shape plus executorIndex, with no error field', () =>
  Effect.sync(() => {
    const test = makeTest() as any
    const ev = evidence(test, 'passed')
    // No error field at all — only the base fields and the forwarded executorIndex.
    expect(ev).toEqual({
      id: 'cart.add-to-cart',
      code: 'CART-R.add-to-cart',
      boundary: 'Web',
      executorIndex: 0,
      vacuous: false,
      status: 'passed'
    })
  })
)

it.effect('evidence forwards the executorIndex of the test it records, failed or passed', () =>
  Effect.sync(() => {
    const test = makeTest({ executorIndex: 2 }) as any
    const failed = evidence(test, 'failed', 'boom')
    const passed = evidence(test, 'passed')
    expect(failed.executorIndex).toBe(2)
    expect(passed.executorIndex).toBe(2)
  })
)

it.effect('the type of a record written by evidence() has error as optional', () =>
  Effect.sync(() => {
    const test = makeTest() as any
    // This test checks the shape at the type level by reading the produced record.
    // If error were required, the previous test (which checks toEqual without it)
    // would fail.  Here we confirm the field is absent on a pass, and present on a fail.
    const passed = evidence(test, 'passed')
    const failed = evidence(test, 'failed', 'msg')
    expect('error' in passed).toBe(false)
    expect('error' in failed).toBe(true)
  })
)

// ---------------------------------------------------------------------------
// Same-boundary executors: two registrations sharing one tag key (issue 128)
// ---------------------------------------------------------------------------

/** The executor handle both registrations share; its key is the boundary `Cli`. */
class Cli extends Context.Service<Cli, Cli>()('Cli') {}

/** Layer.empty lifted past the contravariant output, the same cast givensLayer needs. */
const noExecutors = Layer.empty as unknown as Layer.Layer<any, any, any>

const F = feature('fixtures')

/** A requirement registered twice at the same boundary, as two Cli executors would be. */
const twoCli = requirement('two cli', F).pipe(
  executor(Cli, { act: Effect.map(Cli, () => undefined), observe: Effect.void }),
  executor(Cli, { act: Effect.map(Cli, () => undefined), observe: Effect.void })
)

it.effect('two registrations on one boundary are planned with executor indexes 0 and 1', () =>
  Effect.sync(() => {
    const tests = plan(twoCli, { executors: noExecutors, vacuity: false })
    expect(tests.map((t) => t.boundary)).toEqual(['Cli', 'Cli'])
    expect(tests.map((t) => t.executorIndex)).toEqual([0, 1])
  })
)

it.effect('evidence of the second same-boundary test carries its executor index', () =>
  Effect.sync(() => {
    const tests = plan(twoCli, { executors: noExecutors, vacuity: false })
    const ev = evidence(tests[1]!, 'passed')
    expect(ev.boundary).toBe('Cli')
    expect(ev.executorIndex).toBe(1)
  })
)
