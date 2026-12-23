import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { addProductToCart, navigateToCart, quantityInputTestId, updateFormTestId } from './helpers/browser.js'

/**
 * After successfully updating a quantity in the browser, the displayed quantity
 * updates without a page reload.
 */
export const updateQuantityDomUpdate = requirement(
  'After successfully updating a quantity in the browser, the displayed quantity updates without a page reload',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity-dom-update', outcome: 'fulfilled' }),

  // Browser: submit the Update form; the input value and header count must
  // reflect the new quantity without a navigation.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* addProductToCart(page, web, product)
      yield* navigateToCart(page, web)
      const qInput = `[data-testid="${quantityInputTestId(product.id)}"]`
      const qForm = `[data-testid="${updateFormTestId(product.id)}"]`
      // Fill the quantity input with the new value.
      yield* Effect.promise(() => page.locator(qInput).fill('3'))
      // Submit the update form.
      yield* Effect.promise(() =>
        page.locator(qForm).getByRole('button', { name: 'Update' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* cart
        const qInput = `[data-testid="${quantityInputTestId(product.id)}"]`
        // The input value must have updated to 3 without navigating away.
        yield* Effect.promise(() =>
          page
            .locator(qInput)
            .inputValue()
            .then((val) => {
              if (val !== '3') throw new Error(`Expected quantity input to be '3', got '${val}'`)
            })
        )
        // The URL must still be /cart — no page reload.
        yield* assert.url(page, /\/cart$/)
        // The header count must have been refreshed to reflect the new quantity.
        yield* assert.text(page.locator('#cart-count'), '1')
        // The summary subtotal must have updated: Coffee at 1250 × 3 = 3750 pence = £37.50.
        yield* assert.text(page.locator('[data-testid="subtotal"]'), '£37.50')
      })
  })
)
