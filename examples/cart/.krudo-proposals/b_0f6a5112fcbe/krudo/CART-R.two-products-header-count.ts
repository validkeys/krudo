import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createUser, createProduct } from './env.js'

/**
 * A shopper with two distinct products available — coffee and tea.
 * Both factory calls live here, never inline in act or observe.
 */
const twoDistinctProducts = given(
  Effect.gen(function* () {
    const user = yield* createUser('TwoDistinctProductsShopper')
    const coffee = yield* createProduct({ name: 'Coffee', price: 1250, inStock: true })
    const tea = yield* createProduct({ name: 'Tea', price: 900, inStock: true })
    return { user, coffee, tea }
  })
)

/**
 * A shopper with two distinct product lines sees a header count of two.
 *
 * #cart-count does not exist yet — assert.text on it will fail until the element is added.
 * That failure is the goalpost.
 */
export const twoProductsHeaderCount = requirement(
  'A shopper with two distinct product lines sees a header count of two',
  Cart,
  shopper,
  twoDistinctProducts
).pipe(
  meta({ code: 'CART-R.two-products-header-count', outcome: 'fulfilled' }),

  // Browser only — #cart-count is a UI concern.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, coffee, tea } = yield* twoDistinctProducts
      const page = yield* web.as(user)
      // Add coffee.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${coffee.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Add tea — a second distinct product line.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${tea.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // #cart-count does not exist yet — this assertion fails until the element is added.
        // With two distinct product lines the count must show 2.
        yield* assert.text(page.locator('#cart-count'), '2')
      })
  })
)
