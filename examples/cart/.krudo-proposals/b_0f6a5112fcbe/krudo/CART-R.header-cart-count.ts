import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A signed-in shopper sees the number of distinct product lines in the cart header.
 *
 * #cart-count does not exist yet — assert.text on it will fail until the element is added.
 * That failure is the goalpost.
 */
export const headerCartCount = requirement(
  'A signed-in shopper sees the number of distinct product lines in the cart header',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.header-cart-count', outcome: 'fulfilled' }),

  // Browser only — #cart-count is a UI concern.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // #cart-count does not exist yet — this assertion fails until the element is added.
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
