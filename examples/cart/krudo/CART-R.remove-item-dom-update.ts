import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { addProductToCart, navigateToCart, removeButtonTestId } from './helpers/browser.js'

/**
 * After successfully removing an item in the browser, the item disappears and
 * the summary updates without a page reload.
 */
export const removeItemDomUpdate = requirement(
  'After successfully removing an item in the browser, the item disappears and the summary updates without a page reload',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-item-dom-update', outcome: 'fulfilled' }),

  // Browser: add the item, navigate to cart, click Remove; the li must vanish,
  // the header count must drop to 0, and the summary must show zero totals —
  // all without a page navigation.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* addProductToCart(page, web, product)
      yield* navigateToCart(page, web)
      yield* Effect.promise(() =>
        page.locator(`[data-testid="${removeButtonTestId(product.id)}"]`).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* cart
        const removeBtn = `[data-testid="${removeButtonTestId(product.id)}"]`
        // The item row must no longer exist in the DOM.
        yield* Effect.promise(() =>
          page.locator(removeBtn).waitFor({ state: 'detached' })
        )
        // The URL must still be /cart — no reload.
        yield* assert.url(page, /\/cart$/)
        // The header count must have dropped to 0.
        yield* assert.text(page.locator('#cart-count'), '0')
        // The subtotal must now show zero.
        yield* assert.text(page.locator('[data-testid="subtotal"]'), /0/)
      })
  })
)
