import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { feature, given } from '@krudo/core'
import { format, index } from '../src/claims.js'
import { resolveWorkspace } from '../src/workspace.js'

const workspace = join(import.meta.dirname, 'fixtures/workspace')
const inDir = 'packages/shop/features/'

it.effect('every exported feature is a claim, with its givens by export name', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w)
    // `product` is not exported by its file, so it has no name to report.
    expect(indexed.claims).toEqual([
      {
        name: 'I can add a product to my shopping cart',
        export: 'addToCart',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: ['shopper']
      },
      {
        name: 'I cannot add an out-of-stock product',
        export: 'cannotAddOutOfStock',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: ['shopper']
      },
      {
        name: 'I can see whether a product is in stock',
        export: 'showsStock',
        file: `${inDir}stock.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: ['shopper', null]
      }
    ])
    expect(indexed.errors).toEqual([{ file: `${inDir}broken.feature.ts`, message: 'this feature file is broken' }])
  })
)

it.effect('a given that is exported from nowhere is named null, and other exports are ignored', () =>
  Effect.gen(function* () {
    const lonely = feature('a claim whose given comes from elsewhere', given(Effect.succeed(1)))
    const loader = (file: string): Promise<unknown> =>
      Promise.resolve(file.endsWith('cart.feature.ts') ? { lonely, notAFeature: 42 } : {})
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const indexed = yield* index(w, loader)
    expect(indexed.claims).toEqual([
      {
        name: 'a claim whose given comes from elsewhere',
        export: 'lonely',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: 'packages/shop',
        givens: [null]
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

it.effect('text lists the claims under their package', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, target: 'shop' })
    const text = format(yield* index(w))
    expect(text).toContain('packages/shop  shop')
    expect(text).toContain('I can see whether a product is in stock  (showsStock, given shopper, ?)')
  })
)
