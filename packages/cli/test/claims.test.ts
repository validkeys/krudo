import { basename, join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Context, Effect } from 'effect'
import { context, domain, executor, feature, given, requirement, system } from '@krudo/core'
import { format, index } from '../src/claims.js'
import { resolveWorkspace } from '../src/workspace.js'

const workspace = join(import.meta.dirname, 'fixtures/workspace')
const inDir = 'packages/shop/features/'
// What `Cart` reads with contextFromFile, relative to its own feature file.
const cartContext = [
  '# Shopping cart',
  '',
  'A signed-in shopper adds products to their cart. A product that is out of stock cannot be added.'
].join('\n')

it.effect('every exported requirement is a claim, with its givens by export name', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w)
    // `product` is not exported by its file, so it has no name to report.
    expect(indexed.claims).toEqual([
      {
        id: 'shopping-cart.i-can-add-a-product-to-my-shopping-cart',
        name: 'I can add a product to my shopping cart',
        feature: 'Shopping cart',
        domain: undefined,
        system: undefined,
        export: 'addToCart',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: ['shopper'],
        registrationCount: 0,
        meta: {}
      },
      {
        id: 'shopping-cart.i-cannot-add-an-out-of-stock-product',
        name: 'I cannot add an out-of-stock product',
        feature: 'Shopping cart',
        domain: undefined,
        system: undefined,
        export: 'cannotAddOutOfStock',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: ['shopper'],
        registrationCount: 0,
        meta: {}
      },
      {
        id: 'stock.i-can-see-whether-a-product-is-in-stock',
        name: 'I can see whether a product is in stock',
        feature: 'Stock',
        domain: undefined,
        system: undefined,
        export: 'showsStock',
        file: `${inDir}stock.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: ['shopper', null],
        registrationCount: 0,
        meta: {}
      }
    ])
    expect(indexed.errors).toEqual([{ file: `${inDir}broken.feature.ts`, message: 'this feature file is broken' }])
  })
)

it.effect('a given that is exported from nowhere is named null, and other exports are ignored', () =>
  Effect.gen(function* () {
    const F = feature('a feature')
    const lonely = requirement('a claim whose given comes from elsewhere', F, given(Effect.succeed(1)))
    const loader = (file: string): Promise<unknown> =>
      Promise.resolve(file.endsWith('cart.feature.ts') ? { lonely, notAFeature: 42 } : {})
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w, loader)
    expect(indexed.claims).toEqual([
      {
        id: 'a-feature.a-claim-whose-given-comes-from-elsewhere',
        name: 'a claim whose given comes from elsewhere',
        feature: 'a feature',
        domain: undefined,
        system: undefined,
        export: 'lonely',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: [null],
        registrationCount: 0,
        meta: {}
      }
    ])
    expect(indexed.errors).toEqual([])
  })
)

it.effect('exported features are indexed by dot-path, whether or not they have requirements', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w)
    expect(indexed.features).toEqual([
      {
        id: 'shopping-cart',
        name: 'Shopping cart',
        domain: undefined,
        system: undefined,
        export: 'Cart',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        context: cartContext
      },
      {
        id: 'stock',
        name: 'Stock',
        domain: undefined,
        system: undefined,
        export: 'Stock',
        file: `${inDir}stock.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        context: 'Whether a product can be bought.'
      }
    ])
    expect(indexed.systems).toEqual([])
    expect(indexed.domains).toEqual([])
  })
)

it.effect('exported systems and domains are indexed with their context, and a claim carries its own', () =>
  Effect.gen(function* () {
    const shop = system('Shop').pipe(context('The shop.'))
    const checkout = domain('Checkout', shop).pipe(context('What the customer pays.'))
    const payment = feature('Payment', checkout).pipe(context('Cards only.'))
    const pays = requirement('I can pay', payment).pipe(context('With a card that has not expired.'))
    const bare = requirement('I cannot pay with an expired card', payment)
    const loader = (file: string): Promise<unknown> =>
      Promise.resolve(
        basename(file) === 'cart.feature.ts' ? { Shop: shop, again: shop, Checkout: checkout, payment, pays, bare } : {}
      )
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w, loader)
    const at = { file: `${inDir}cart.feature.ts`, package: 'shop', dir: 'packages/shop' }
    // Exported under a second name, the system is still one entry, named by its first export.
    expect(indexed.systems).toEqual([{ id: 'shop', name: 'Shop', export: 'Shop', ...at, context: 'The shop.' }])
    expect(indexed.domains).toEqual([
      {
        id: 'shop.checkout',
        name: 'Checkout',
        system: 'Shop',
        export: 'Checkout',
        ...at,
        context: 'What the customer pays.'
      }
    ])
    expect(indexed.claims.map((claim) => [claim.id, claim.context])).toEqual([
      ['shop.checkout.payment.i-can-pay', 'With a card that has not expired.'],
      ['shop.checkout.payment.i-cannot-pay-with-an-expired-card', undefined]
    ])
    expect(indexed.features.map((feature) => feature.context)).toEqual(['Cards only.'])
  })
)

it.effect('a claim counts the executors piped onto it, and a feature path includes its domain and system', () =>
  Effect.gen(function* () {
    class Api extends Context.Service<Api, string>()('api') {}
    const checkout = domain('Checkout', system('Shop'))
    const F = feature('Payment', checkout)
    const driven = requirement('I can pay', F).pipe(executor(Api, { act: Api, observe: Effect.void }))
    const bare = requirement('I cannot pay with an expired card', F)
    const loader = (): Promise<unknown> => Promise.resolve({ Payment: F, driven, bare })
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w, loader)
    expect(indexed.claims.map((claim) => [claim.id, claim.registrationCount])).toEqual([
      ['shop.checkout.payment.i-can-pay', 1],
      ['shop.checkout.payment.i-cannot-pay-with-an-expired-card', 0]
    ])
    expect(indexed.features).toEqual([
      expect.objectContaining({ id: 'shop.checkout.payment', domain: 'Checkout', system: 'Shop', export: 'Payment' })
    ])
  })
)

it.effect('a requirement exported under a second name, or from a second file, is one claim', () =>
  Effect.gen(function* () {
    const F = feature('a feature')
    const once = requirement('a claim exported twice', F)
    const byFile: Record<string, Record<string, unknown>> = {
      'cart.feature.ts': { once, again: once },
      'stock.feature.ts': { once }
    }
    const loader = (file: string): Promise<unknown> => Promise.resolve(byFile[basename(file)] ?? {})
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w, loader)
    expect(indexed.claims.map((claim) => [claim.export, claim.file])).toEqual([['once', `${inDir}cart.feature.ts`]])
  })
)

it.effect('a package without feature files has no claims', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, target: 'store' })
    const indexed = yield* index(w)
    expect(indexed.claims).toEqual([])
    expect(indexed.errors).toEqual([])
  })
)

it.effect('text lists the claims under their feature hierarchy', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const text = format(yield* index(w))
    expect(text).toContain('packages/shop  shop')
    expect(text).toContain('I can see whether a product is in stock  (showsStock, given shopper, ?)')
  })
)
