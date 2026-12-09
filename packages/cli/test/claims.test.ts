import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { feature, given, requirement } from '@krudo/core'
import { format, index } from '../src/claims.js'
import { resolveWorkspace } from '../src/workspace.js'

const workspace = join(import.meta.dirname, 'fixtures/workspace')
const inDir = 'packages/shop/features/'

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
        meta: {}
      }
    ])
    expect(indexed.errors).toEqual([])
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
