import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper who removes the only product in their cart sees the header cart count drop to zero. */
export const removeLastItemCountDropsToZero = requirement(
  'A shopper who removes the only product in their cart sees the header cart count drop to zero',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-last-item-count-drops-to-zero', outcome: 'constrained' }),

  // Browser: add one item, then remove it via the cart page remove button; count must drop to 0.
  // The remove button on the cart page does not exist yet — clicking it will fail.
  // That failure is the goalpost. When the button is added the count must become 0.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      // Add the product first.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Navigate to cart and remove the item.
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // The Remove button does not exist yet — this click is the goalpost.
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Remove' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After removing the last item the header count must show 0.
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
