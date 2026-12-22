import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { CartSummary, cart, shopper } from './CART-F.cart-summary.feature.js'

// ---------------------------------------------------------------------------
// Requirement 4: GET /cart omits subtotal, tax, and total
// The JSON response contains only userId and items.
// behaviour: existing
// boundary: api only — this is a JSON shape constraint
//
// The act seeds the item via addItem (POST /cart/items), then calls GET /cart.
// The observe confirms:
//   1. The response status is 200.
//   2. The body has userId (string) and items (array).
//   3. The body does NOT have subtotal, tax, or total keys.
//
// We use `in` on the parsed object to check key absence.
// ---------------------------------------------------------------------------

/** The cart API response does not include subtotal, tax, or total — only userId and items. */
export const cartApiNoSummary = requirement(
  'The cart API response does not include subtotal, tax, or total — only userId and items',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cart-api-no-summary', outcome: 'constrained' }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = (yield* Api).as(user)
      yield* api.addItem(product.id, 1)
      return yield* api.getCart
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 200)
        const body = yield* res.json<Record<string, unknown>>()
        // The response must have userId and items.
        yield* assert.equal(typeof body.userId, 'string')
        yield* assert.equal(Array.isArray(body.items), true)
        // The response must NOT contain subtotal, tax, or total keys.
        yield* assert.equal('subtotal' in body, false)
        yield* assert.equal('tax' in body, false)
        yield* assert.equal('total' in body, false)
      })
  })
)
