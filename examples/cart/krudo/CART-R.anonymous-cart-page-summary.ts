import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { CartSummary, shopper, cart } from './CART-F.cart-summary.feature.js'

/**
 * An anonymous shopper who visits the cart page sees a summary showing
 * zero subtotal, zero tax, and zero total.
 *
 * The anonymous cart path explicitly passes subtotal:0, tax:0, total:0
 * to cartPage. This claim proves the rendered page shows the zero-values
 * for each summary field.
 *
 * Boundary: browser only — the API returns 401 for anonymous /cart
 * requests; the anonymous summary is only visible in the HTML page.
 *
 * Behaviour: existing. The cart page already renders the summary section
 * with zero figures for anonymous users.
 *
 * The data-testid attributes (#cart-subtotal, #cart-tax, #cart-total) are taken from the
 * template rendered by cartPage in src/pages.ts. We confirm the exact
 * rendered text so the observe cannot pass vacuously.
 *
 * Note: web.anonymous returns an Effect<Page, never, Scope.Scope>. We
 * yield* it directly inside Effect.gen; no cast is needed.
 */
export const anonymousCartPageSummary = requirement(
  'An anonymous shopper who visits the cart page sees a summary showing zero subtotal, zero tax, and zero total',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.anonymous-cart-page-summary', outcome: 'fulfilled' }),

  // Browser: an unauthenticated user visits /cart and sees zero summary figures.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      // Open a browser context with no session cookie.
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // Anonymous cart: subtotal=0, tax=0, total=0 → all rendered as '£0.00'.
        // These data-testid values must match what src/pages.ts emits for the summary section.
        yield* assert.text(page.locator('[data-testid="cart-subtotal"]'), '£0.00')
        yield* assert.text(page.locator('[data-testid="cart-tax"]'), '£0.00')
        yield* assert.text(page.locator('[data-testid="cart-total"]'), '£0.00')
      })
  })
)
