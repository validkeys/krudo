import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { CartSummary, cart, shopper } from './CART-F.cart-summary.feature.js'

// ---------------------------------------------------------------------------
// Requirement 3: total on the cart page
// total = subtotal + tax
// behaviour: existing
// boundary: browser only — total is a UI concept rendered on /cart
//
// Coffee at 1250, qty 1 → subtotal = 1250, tax = 250, total = 1500 → £15.00
//
// The page renders the total in a #cart-total element (src/pages.ts).
// The browser act must add the item itself — the given only seeds the rows.
// ---------------------------------------------------------------------------

/** A shopper viewing their cart sees a total that is the subtotal plus the tax. */
export const cartSummaryTotal = requirement(
  'A shopper viewing their cart sees a total that is the subtotal plus the tax',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cart-summary-total', outcome: 'fulfilled' }),

  // Browser: add the item via the product page UI, then navigate to /cart.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // total = 1250 + 250 = 1500p → £15.00, rendered by money() as '£15.00'.
        yield* assert.text(page.locator('[data-testid="cart-total"]'), '£15.00')
      })
  })
)
