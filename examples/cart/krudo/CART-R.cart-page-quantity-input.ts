import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { addProductToCart, navigateToCart, quantityInputTestId, updateFormTestId } from './helpers/browser.js'

/**
 * The cart page lists each item with a quantity input and an Update button.
 */
export const cartPageQuantityInput = requirement(
  'The cart page lists each item with a quantity input and an Update button',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cart-page-quantity-input', outcome: 'fulfilled' }),

  // Browser: each cart item row has a number input pre-filled with the current
  // quantity and a submit button labelled "Update".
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
        const qInput = `[data-testid="${quantityInputTestId(product.id)}"]`
        const qForm = `[data-testid="${updateFormTestId(product.id)}"]`
        // The input value must be pre-filled with 1 (the seeded quantity).
        yield* Effect.promise(() =>
          page
            .locator(qInput)
            .inputValue()
            .then((val) => {
              if (val !== '1') throw new Error(`Expected quantity input to be '1', got '${val}'`)
            })
        )
        // The Update button must be present inside the same item row.
        yield* assert.text(
          page.locator(qForm).getByRole('button', { name: 'Update' }),
          'Update'
        )
      })
  })
)
