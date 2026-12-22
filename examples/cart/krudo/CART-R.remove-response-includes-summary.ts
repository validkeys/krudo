import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { CartSummary, cart, shopper } from './CART-F.cart-summary.feature.js'

// ---------------------------------------------------------------------------
// Requirement 5: DELETE /cart/items/:id response includes subtotal, tax, total
// After removing an item the JSON body has updated summary figures.
// behaviour: existing
// boundary: api only — this is a JSON shape/value constraint on the endpoint
//
// Note: DELETE /cart/items/:id does not exist yet (the route returns 404 today
// with { reason: 'NOT_FOUND' } from the catch-all).
//
// The observe asserts:
//   - status 200  (today returns 404 → fails for the right reason)
//   - body.subtotal === 0 (after removing the only item)
//   - body.tax === 0
//   - body.total === 0
//
// Status 200 ≠ 404: this cannot pass through today's fallthrough.
// That is the correct goalpost — it fails today for the right reason.
//
// After removing the only item (Coffee, 1250 × 1) the cart is empty:
//   subtotal = 0, tax = 0, total = 0.
// ---------------------------------------------------------------------------

/** After removing an item, the API response includes updated subtotal, tax, and total figures. */
export const removeResponseIncludesSummary = requirement(
  'After removing an item, the API response includes updated subtotal, tax, and total figures',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-response-includes-summary', outcome: 'fulfilled' }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = (yield* Api).as(user)
      // Seed the item first.
      yield* api.addItem(product.id, 1)
      // Now remove it — the route does not exist yet, so this returns 404
      // today, causing the observe (which expects status 200) to fail.
      // That is the correct goalpost.
      return yield* api.removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // The route must return 200 (not the 404 fallthrough) with the updated cart.
        yield* assert.equal(res.status, 200)
        const body = yield* res.json<{ subtotal: number; tax: number; total: number }>()
        // After removing the only item: subtotal=0, tax=0, total=0.
        yield* assert.equal(body.subtotal, 0)
        yield* assert.equal(body.tax, 0)
        yield* assert.equal(body.total, 0)
      })
  })
)
