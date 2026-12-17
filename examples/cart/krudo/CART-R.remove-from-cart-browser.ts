import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper can remove an item from their cart via the browser. */
export const removeFromCartBrowser = requirement(
  'A shopper can remove an item from their cart via the browser',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-from-cart-browser', outcome: 'fulfilled' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      // Add the item so there is something to remove
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Navigate to the cart and click the remove button the design calls for
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Remove' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* cart
        // The removed product must no longer appear in the cart list —
        // this li element does not exist today (no remove button exists yet),
        // so act will fail on the click, which is the goalpost.
        // When the feature lands the li must be absent after removal.
        yield* Effect.promise(async () => {
          const count = await page.locator(`li[data-product-id="${product.id}"]`).count()
          if (count !== 0)
            throw new Error(
              `Expected product ${product.id} to be absent from cart after removal but found ${count} item(s)`
            )
        })
        // The cart count header must show 0
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
