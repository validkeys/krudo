import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { HeaderCount, emptyCartShopper } from './CART-F.header-count.feature.js'

/**
 * A shopper with an empty cart sees a header count of zero.
 *
 * Today the #cart-count element starts empty (not '0') — the fetch returns
 * an empty array and `items.reduce(...)` yields 0 but the element text is ''
 * on page load. Asserting '0' fails today because the element shows '' not '0'.
 * That failure is the goalpost: the feature must render '0' explicitly.
 */
export const emptyCartHeaderCount = requirement(
  'A shopper with an empty cart sees a header count of zero',
  HeaderCount,
  emptyCartShopper
).pipe(
  meta({ code: 'CART-R.empty-cart-header-count', outcome: 'fulfilled' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user } = yield* emptyCartShopper
      const page = yield* web.as(user)
      // No items added — navigate to the shop root.
      yield* Effect.promise(() => page.goto(`${web.origin}/`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // Today the element text is '' (empty), not '0'.
        // This assertion fails until the feature renders '0' explicitly.
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
