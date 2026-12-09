import { join } from 'node:path'
import { runInThisContext } from 'node:vm'
import { expect, it } from '@effect/vitest'
import { Context, Effect } from 'effect'
import { context, contextFromFile, domain, executor, feature, meta, requirement, system } from '../src/index.js'

const Checkout = feature('Checkout')
const checkoutContext = [
  '# Checkout',
  '',
  'Users must be signed in. Payment is processed via Stripe. Refunds are not supported in this sprint.'
].join('\n')

it.effect('context attaches the text to a system, a domain, a feature and a requirement, trimmed', () =>
  Effect.sync(() => {
    const shop = system('Shop').pipe(context('  The shop.  '))
    const billing = domain('Billing', shop).pipe(context('What the customer pays.'))
    const checkout = feature('Checkout', billing).pipe(context('Cards only.'))
    const pays = requirement('I can pay', checkout).pipe(context('With a card that has not expired.'))
    expect([shop.context, billing.context, checkout.context, pays.context]).toEqual([
      'The shop.',
      'What the customer pays.',
      'Cards only.',
      'With a card that has not expired.'
    ])
    expect(system('Bare').context).toBeUndefined()
    expect(feature('Bare').context).toBeUndefined()
    expect(requirement('I am bare', Checkout).context).toBeUndefined()
  })
)

it.effect('a later context replaces an earlier one', () =>
  Effect.sync(() => {
    expect(Checkout.pipe(context('First.'), context('Second.')).context).toBe('Second.')
    expect(Checkout.pipe(context('First.'), contextFromFile('./fixtures/checkout.md')).context).toBe(checkoutContext)
  })
)

it.effect('a node keeps its context through the operators piped after it', () =>
  Effect.sync(() => {
    class Api extends Context.Service<Api, string>()('api') {}
    const atApi = executor(Api, { act: Api, observe: Effect.void })
    const before = requirement('I can pay', Checkout).pipe(
      context('Cards only.'),
      atApi,
      meta({ outcome: 'fulfilled' })
    )
    const after = requirement('I can pay', Checkout).pipe(atApi, context('Cards only.'))
    expect(before.context).toBe('Cards only.')
    expect(before.registrations).toHaveLength(1)
    expect(before.meta.outcome).toBe('fulfilled')
    expect(after.context).toBe('Cards only.')
    expect(after.registrations).toHaveLength(1)
  })
)

it.effect('contextFromFile reads a file relative to the file that calls it, trimmed', () =>
  Effect.sync(() => {
    expect(Checkout.pipe(contextFromFile('./fixtures/checkout.md')).context).toBe(checkoutContext)
  })
)

it.effect('contextFromFile takes an absolute path too', () =>
  Effect.sync(() => {
    expect(Checkout.pipe(contextFromFile(join(import.meta.dirname, 'fixtures/checkout.md'))).context).toBe(
      checkoutContext
    )
  })
)

it.effect('a missing context file fails the module that asks for it', () =>
  Effect.sync(() => {
    expect(() => contextFromFile('./fixtures/nowhere.md')).toThrow(/ENOENT/)
  })
)

it.effect('a relative path falls back to the working directory when the stack names no calling file', () =>
  Effect.sync(() => {
    const cwd = process.cwd()
    // Evaluated code is not a file, so the stack has no base to offer.
    ;(globalThis as Record<string, unknown>).krudoContextFromFile = contextFromFile
    process.chdir(import.meta.dirname)
    try {
      const fromFile = runInThisContext("globalThis.krudoContextFromFile('./fixtures/checkout.md')", {
        filename: 'evaluated'
      }) as (node: typeof Checkout) => typeof Checkout
      expect(fromFile(Checkout).context).toBe(checkoutContext)
    } finally {
      process.chdir(cwd)
    }
  })
)
