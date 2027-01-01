import { Context, Effect, Layer } from 'effect'
import { expect, it } from '@effect/vitest'
import {
  executor,
  evidence,
  feature,
  given,
  givensLayer,
  plan,
  registrationName,
  requirement,
  run,
  todo,
  skip
} from '../src/index.js'

interface DoublerService {
  readonly double: (n: number) => number
}
class Doubler extends Context.Service<Doubler, DoublerService>()('doubler') {}

const DoublerLive = Layer.succeed(Doubler, { double: (n) => n * 2 })

interface CounterService {
  readonly next: () => number
}
class Counter extends Context.Service<Counter, CounterService>()('counter') {}

const CounterLive = Layer.succeed(Counter, { next: () => 1 })

const base = given(Effect.map(Doubler, (d) => ({ n: d.double(2) })))
const derived = given(Effect.map(base, (b) => ({ n: b.n + 1 })))

const F = feature('doubles')

it.effect('executor adds a registration and keeps the name and givens', () =>
  Effect.sync(() => {
    const r = requirement('doubles', F, base, derived).pipe(
      executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(3)), observe: Effect.void })
    )
    expect(r.name).toBe('doubles')
    expect(r.givens).toEqual([base, derived])
    expect(registrationName(r, r.registrations[0]!)).toBe('doubles › doubler')
    expect(r.registrations[0]!.tag).toBe(Doubler)
  })
)

it.effect('run passes what act returned to observe', () =>
  Effect.gen(function* () {
    let seen: number | undefined
    yield* run({
      tag: Doubler,
      spec: {
        act: Effect.succeed(42),
        observe: (n) =>
          Effect.sync(() => {
            seen = n
          })
      }
    })
    expect(seen).toBe(42)
  })
)

it.effect('givensLayer provides each given, and a later given can yield an earlier one', () =>
  Effect.gen(function* () {
    expect((yield* base).n).toBe(4)
    expect((yield* derived).n).toBe(5)
  }).pipe(Effect.provide(givensLayer(requirement('f', F, base, derived)).pipe(Layer.provideMerge(DoublerLive))))
)

it.effect('a given is fresh each time its layer is built', () =>
  Effect.gen(function* () {
    const counter = given(Effect.sync(() => ({ n: Math.random() })))
    const r = requirement('f', F, counter)
    const first = yield* Effect.gen(function* () {
      return (yield* counter).n
    }).pipe(Effect.provide(givensLayer(r)))
    const second = yield* Effect.gen(function* () {
      return (yield* counter).n
    }).pipe(Effect.provide(givensLayer(r)))
    expect(first).not.toBe(second)
  })
)

const doubling = requirement('doubles', F, base, derived).pipe(
  executor(Doubler, {
    act: Effect.gen(function* () {
      const { n } = yield* base
      return (yield* Doubler).double(n)
    }),
    observe: (n) => Effect.sync(() => expect(n).toBe(8))
  })
)

it.effect('plan yields each registration as a test, followed by its vacuity check', () =>
  Effect.gen(function* () {
    const [test, vacuity] = plan(doubling, { executors: DoublerLive })
    expect(test?.name).toBe('doubles › doubler')
    expect(vacuity?.name).toBe('doubles › doubler (not vacuous)')
    expect(test).toMatchObject({ claim: 'doubles', boundary: 'doubler', vacuous: false })
    expect(vacuity).toMatchObject({ claim: 'doubles', boundary: 'doubler', vacuous: true })
    yield* test!.effect
    yield* vacuity!.effect
  })
)

it.effect('evidence names the id, the boundary and the outcome of a test', () =>
  Effect.sync(() => {
    const [test] = plan(doubling, { executors: DoublerLive })
    expect(evidence(test!, 'passed')).toEqual({
      id: 'doubles.doubles',
      boundary: 'doubler',
      executorIndex: 0,
      vacuous: false,
      status: 'passed'
    })
  })
)

it.effect('plan skips the vacuity checks when asked', () =>
  Effect.sync(() => {
    expect(plan(doubling, { executors: DoublerLive, vacuity: false }).map((t) => t.name)).toEqual(['doubles › doubler'])
  })
)

it.effect('a vacuity check fails with VacuousPass when observe ignores what act did', () =>
  Effect.gen(function* () {
    const careless = requirement('careless', F, base).pipe(
      executor(Doubler, { act: Effect.map(Doubler, () => undefined), observe: Effect.void })
    )
    const [, vacuity] = plan(careless, { executors: DoublerLive })
    const error = yield* Effect.flip(vacuity!.effect)
    expect(error.test).toBe('careless › doubler')
  })
)

// ---------------------------------------------------------------------------
// executorIndex
// ---------------------------------------------------------------------------

const twice = requirement('twice', F, base).pipe(
  executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(1)), observe: Effect.void }),
  executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(2)), observe: Effect.void })
)

it.effect('plan numbers same-boundary registrations 0 and 1 by their position', () =>
  Effect.sync(() => {
    const tests = plan(twice, { executors: DoublerLive, vacuity: false })
    expect(tests.map((t) => t.boundary)).toEqual(['doubler', 'doubler'])
    expect(tests.map((t) => t.executorIndex)).toEqual([0, 1])
  })
)

it.effect('each vacuity check carries the executorIndex of its own registration', () =>
  Effect.sync(() => {
    const tests = plan(twice, { executors: DoublerLive })
    expect(tests.map((t) => [t.vacuous, t.executorIndex])).toEqual([
      [false, 0],
      [true, 0],
      [false, 1],
      [true, 1]
    ])
  })
)

it.effect('tag filtering does not renumber the surviving registrations', () =>
  Effect.sync(() => {
    const three = requirement('three', F, base).pipe(
      executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(1)), observe: Effect.void }),
      executor(Counter, { act: Effect.map(Counter, (c) => c.next()), observe: Effect.void }),
      executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(3)), observe: Effect.void })
    )
    const tests = plan(three, {
      executors: Layer.mergeAll(DoublerLive, CounterLive),
      vacuity: false,
      tags: new Set(['doubler'])
    })
    expect(tests.map((t) => t.boundary)).toEqual(['doubler', 'doubler'])
    expect(tests.map((t) => t.executorIndex)).toEqual([0, 2])
  })
)

// ---------------------------------------------------------------------------
// todo()
// ---------------------------------------------------------------------------

it.effect('todo adds a registration flagged as todo with the reason', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(todo(Doubler, 'not built yet'))
    expect(r.registrations).toHaveLength(1)
    expect(r.registrations[0]!.todo).toBe('not built yet')
    expect(r.registrations[0]!.skip).toBeUndefined()
  })
)

it.effect('plan emits a single todo test with the reason in the name and no vacuity check', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(todo(Doubler, 'not built yet'))
    const tests = plan(r, { executors: DoublerLive })
    expect(tests).toHaveLength(1)
    expect(tests[0]!.todo).toBe('not built yet')
    expect(tests[0]!.skip).toBeUndefined()
    expect(tests[0]!.name).toBe('r › doubler')
    expect(tests[0]!.vacuous).toBe(false)
  })
)

it.effect('evidence for a todo test has status todo', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(todo(Doubler, 'not built yet'))
    const [t] = plan(r, { executors: DoublerLive })
    expect(evidence(t!, 'todo')).toMatchObject({ boundary: 'doubler', status: 'todo', vacuous: false })
  })
)

// ---------------------------------------------------------------------------
// skip()
// ---------------------------------------------------------------------------

it.effect('skip adds a registration flagged as skip with the reason', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(skip(Doubler, 'structurally impossible at this boundary'))
    expect(r.registrations).toHaveLength(1)
    expect(r.registrations[0]!.skip).toBe('structurally impossible at this boundary')
    expect(r.registrations[0]!.todo).toBeUndefined()
  })
)

it.effect('plan emits a single skipped test with the reason and no vacuity check', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(skip(Doubler, 'structurally impossible at this boundary'))
    const tests = plan(r, { executors: DoublerLive })
    expect(tests).toHaveLength(1)
    expect(tests[0]!.skip).toBe('structurally impossible at this boundary')
    expect(tests[0]!.todo).toBeUndefined()
    expect(tests[0]!.name).toBe('r › doubler')
    expect(tests[0]!.vacuous).toBe(false)
  })
)

it.effect('evidence for a skipped test has status skipped', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(skip(Doubler, 'structurally impossible at this boundary'))
    const [t] = plan(r, { executors: DoublerLive })
    expect(evidence(t!, 'skipped')).toMatchObject({ boundary: 'doubler', status: 'skipped', vacuous: false })
  })
)

it.effect('a requirement can mix executor, todo, and skip registrations', () =>
  Effect.sync(() => {
    const r = requirement('r', F).pipe(
      executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(1)), observe: Effect.void }),
      todo(Doubler, 'not yet'),
      skip(Doubler, 'impossible')
    )
    expect(r.registrations).toHaveLength(3)
    expect(r.registrations[0]!.todo).toBeUndefined()
    expect(r.registrations[0]!.skip).toBeUndefined()
    expect(r.registrations[1]!.todo).toBe('not yet')
    expect(r.registrations[2]!.skip).toBe('impossible')
  })
)
