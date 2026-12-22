import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { CartSummary, cart, shopper } from './CART-F.cart-summary.feature.js'

/**
 * After updating an item's quantity, the API response includes updated
 * subtotal, tax, and total figures.
 *
 * The PATCH /cart/items/:id endpoint returns a cart-with-total payload.
 * This claim proves that the response body contains subtotal, tax, and total
 * fields reflecting the cart after the quantity change.
 *
 * Boundary: api only — the domain Carts.updateQuantity returns a plain Cart,
 * not a cart-with-total, so the summary fields are an HTTP-layer concern.
 * The browser does not expose raw JSON, so the JSON shape is proven at api.
 *
 * The cart given seeds Coffee at price 1250, quantity 1.
 * We call updateQuantity to 3 → subtotal = 1250 × 3 = 3750.
 * tax = Math.round(3750 × 0.20) = 750.
 * total = 3750 + 750 = 4500.
 *
 * Behaviour: existing. PATCH /cart/items/:id already returns a
 * cart-with-total; these figures must be present in the response today.
 * The observe is pinned to exact numeric values so it cannot pass vacuously.
 */
export const updateQuantityResponseSummary = requirement(
  'After updating an item\'s quantity, the API response includes updated subtotal, tax, and total figures',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity-response-summary', outcome: 'fulfilled' }),

  // API: PATCH /cart/items/:id responds with subtotal, tax, and total.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = (yield* Api).as(user)
      yield* api.addItem(product.id, 1)
      // Update to quantity 3 so the totals are non-trivial and pinnable.
      return yield* api.updateQuantity(product.id, 3)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 200)
        // Coffee priced at 1250 × 3 = 3750 subtotal.
        // tax = Math.round(3750 * 0.20) = 750; total = 4500.
        const body = yield* res.json<{ subtotal: number; tax: number; total: number }>()
        yield* assert.equal(body.subtotal, 3750)
        yield* assert.equal(body.tax, 750)
        yield* assert.equal(body.total, 4500)
      })
  })
)
