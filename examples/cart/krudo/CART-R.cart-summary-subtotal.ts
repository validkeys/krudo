import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { CartSummary, cart, shopper } from './CART-F.cart-summary.feature.js'

// ---------------------------------------------------------------------------
// Requirement 1: subtotal on the cart page
// The cart page displays a subtotal in pence equal to sum(price × quantity).
// behaviour: existing
// boundaries: browser only for the rendered HTML; api proves the item seeds
// correctly (201); domain is omitted because subtotal is a UI/HTTP concept.
//
// Coffee at 1250, qty 1 → subtotal = £12.50
//
// The page renders the subtotal in a #cart-subtotal element (src/pages.ts).
// The browser act must add the item itself — the given only seeds the rows.
// ---------------------------------------------------------------------------

/** A shopper viewing their cart sees a subtotal calculated from the price and quantity of each item. */
export const cartSummarySubtotal = requirement(
  'A shopper viewing their cart sees a subtotal calculated from the price and quantity of each item',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cart-summary-subtotal', outcome: 'fulfilled' }),

  // Browser: add the item via the real page UI, then navigate to /cart.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      // Navigate to the product page and add to cart via the UI button.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Now navigate to the cart page to observe the summary.
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // Coffee at 1250p, qty 1 → subtotal = £12.50, rendered by money() as '£12.50'.
        yield* assert.text(page.locator('[data-testid="cart-subtotal"]'), '£12.50')
      })
  })
)
