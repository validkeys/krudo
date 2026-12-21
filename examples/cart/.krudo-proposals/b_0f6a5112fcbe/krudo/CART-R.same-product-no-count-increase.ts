import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { HeaderCount, twoProducts } from './CART-F.header-count.feature.js'

/**
 * Adding the same product again does not increase the header count.
 *
 * Today #cart-count counts total quantity, so after two adds of the same
 * product it shows '2'. Asserting '1' fails today — that is the goalpost:
 * the feature must count distinct product lines, not total units.
 */
export const sameProductNoCountIncrease = requirement(
  'Adding the same product again does not increase the header count',
  HeaderCount,
  twoProducts
).pipe(
  meta({ code: 'CART-R.same-product-no-count-increase', outcome: 'constrained' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, coffee } = yield* twoProducts
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${coffee.slug}`))
      // First add — creates the product line.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Second add of the same product — quantity increases, distinct lines stay at 1.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // Today shows '2' (total quantity) — asserting '1' fails until the
        // counting logic is changed to count distinct product lines.
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
