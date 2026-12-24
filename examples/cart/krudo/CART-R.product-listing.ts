import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createProduct } from './env.js'

/** Two products seeded once so the listing can be verified. */
const products = given(
  Effect.gen(function* () {
    const p1 = yield* createProduct({ name: 'Espresso', price: 950, inStock: true })
    const p2 = yield* createProduct({ name: 'Latte', price: 1100, inStock: true })
    return { p1, p2 }
  })
)

/** A shopper can view the shop's product listing. */
export const productListing = requirement(
  "A shopper can view the shop's product listing",
  Cart,
  shopper,
  products
).pipe(
  meta({ code: 'CART-R.product-listing', outcome: 'fulfilled' }),

  // Browser: the home page renders all products with their names and prices.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { p1, p2 } = yield* products
        yield* assert.text(page.locator(`[data-testid="product-name-${p1.slug}"]`), p1.name)
        yield* assert.text(page.locator(`[data-testid="product-price-${p1.slug}"]`), '£9.50')
        yield* assert.text(page.locator(`[data-testid="product-name-${p2.slug}"]`), p2.name)
        yield* assert.text(page.locator(`[data-testid="product-price-${p2.slug}"]`), '£11.00')
      })
  })
)
