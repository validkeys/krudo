import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { addProductToCart, navigateToCart, removeButtonTestId } from './helpers/browser.js'

/**
 * The cart page lists each item with a Remove button identified by product ID.
 */
export const cartPageRemoveButton = requirement(
  'The cart page lists each item with a Remove button identified by product ID',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cart-page-remove-button', outcome: 'fulfilled' }),

  // Browser: add the item, navigate to cart, verify the remove button is present.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* addProductToCart(page, web, product)
      yield* navigateToCart(page, web)
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* cart
        // The remove button must carry the product-scoped data-testid.
        yield* assert.text(
          page.locator(`[data-testid="${removeButtonTestId(product.id)}"]`),
          'Remove'
        )
      })
  })
)
