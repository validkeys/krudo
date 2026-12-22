import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { CartSummary, cart, shopper } from './CART-F.cart-summary.feature.js'

// ---------------------------------------------------------------------------
// Requirement 2: tax figure on the cart page
// tax = Math.round(subtotal × 0.20), expressed in pence.
// behaviour: existing
// boundary: browser only — tax is a UI concept rendered on /cart
//
// Coffee at 1250, qty 1 → subtotal = 1250
// tax = Math.round(1250 × 0.20) = Math.round(250) = 250 → £2.50
//
// The page renders the tax figure in a #cart-tax element (src/pages.ts).
// The browser act must add the item itself — the given only seeds the rows.
// ---------------------------------------------------------------------------

/** A shopper viewing their cart sees a tax figure equal to 20% of the subtotal, rounded to the nearest penny. */
export const cartSummaryTax = requirement(
  'A shopper viewing their cart sees a tax figure equal to 20% of the subtotal, rounded to the nearest penny',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cart-summary-tax', outcome: 'fulfilled' }),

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
        // tax = Math.round(1250 × 0.20) = 250p → £2.50, rendered by money() as '£2.50'.
        yield* assert.text(page.locator('[data-testid="cart-tax"]'), '£2.50')
      })
  })
)
