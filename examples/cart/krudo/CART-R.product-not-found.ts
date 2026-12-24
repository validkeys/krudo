import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper who visits an unknown product URL sees a not-found page. */
export const productNotFound = requirement(
  'A shopper who visits an unknown product URL sees a not-found page',
  Cart,
  shopper
).pipe(
  meta({ code: 'CART-R.product-not-found', outcome: 'fulfilled' }),

  // Browser: /products/<unknown-slug> renders a 404 HTML page, not an error.
  // The not-found branch in the product route renders a specific UI element.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/products/this-slug-does-not-exist-xyzzy`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // The page renders a 404 HTML page — not a thrown error or JSON body.
        // We assert the specific UI text the not-found page shows.
        yield* assert.text(page.locator(`[data-testid="not-found"]`), /not found/i)
      })
  })
)
