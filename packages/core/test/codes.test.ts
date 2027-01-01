import { Context, Effect, Layer } from 'effect'
import { expect, it } from '@effect/vitest'
import { defineConfig, domain, evidence, executor, feature, meta, plan, requirement, system } from '../src/index.js'

interface DoublerService {
  readonly double: (n: number) => number
}
class Doubler extends Context.Service<Doubler, DoublerService>()('doubler') {}
class Counter extends Context.Service<Counter, { readonly next: () => number }>()('counter') {}

const F = feature('doubles')
const both = Layer.mergeAll(Layer.succeed(Doubler, { double: (n) => n * 2 }), Layer.succeed(Counter, { next: () => 1 }))

const doubling = requirement('doubles', F).pipe(
  executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(2)), observe: Effect.void })
)

const counted = requirement('doubles', F).pipe(
  executor(Doubler, { act: Effect.map(Doubler, (d) => d.double(2)), observe: Effect.void }),
  executor(Counter, { act: Effect.map(Counter, (c) => c.next()), observe: Effect.void })
)

it.effect('plan keeps only the registrations whose tag is in tags', () =>
  Effect.sync(() => {
    const boundaries = (tags: ReadonlySet<string> | undefined): ReadonlyArray<string> =>
      plan(counted, { executors: both, tags }).map((t) => t.boundary)
    expect(boundaries(new Set(['doubler']))).toEqual(['doubler', 'doubler'])
    expect(boundaries(new Set())).toEqual([])
    expect(boundaries(undefined)).toEqual(['doubler', 'doubler', 'counter', 'counter'])
  })
)

it.effect('a test and its evidence carry the code of their requirement', () =>
  Effect.sync(() => {
    const coded = doubling.pipe(meta({ code: 'X-R.doubles' }))
    const [test, vacuity] = plan(coded, { executors: both })
    expect(test?.code).toBe('X-R.doubles')
    expect(vacuity?.code).toBe('X-R.doubles')
    expect(evidence(test!, 'passed')).toEqual({
      id: 'doubles.doubles',
      code: 'X-R.doubles',
      boundary: 'doubler',
      executorIndex: 0,
      vacuous: false,
      status: 'passed'
    })
  })
)

it.effect('evidence of a requirement without a code has no code key once written', () =>
  Effect.sync(() => {
    const [test] = plan(doubling, { executors: both })
    expect(JSON.stringify(evidence(test!, 'passed'))).not.toContain('code')
  })
)

it.effect('feature takes a meta object in place of a domain, or after one', () =>
  Effect.sync(() => {
    const billing = domain('billing', system('shop'))
    expect(feature('cart')).toMatchObject({ parent: undefined, meta: {} })
    expect(feature('cart', { namespace: 'CART' })).toMatchObject({ parent: undefined, meta: { namespace: 'CART' } })
    expect(feature('cart', billing, { code: 'CART-F.cart' })).toMatchObject({
      parent: billing,
      meta: { code: 'CART-F.cart' }
    })
    expect(feature('cart', billing).parent).toBe(billing)
  })
)

it.effect('defineConfig returns the config it is given', () =>
  Effect.sync(() => {
    const config = { runners: [{ runner: 'vitest', tags: [Doubler], executors: both }] } as const
    expect(defineConfig(config)).toBe(config)
  })
)
