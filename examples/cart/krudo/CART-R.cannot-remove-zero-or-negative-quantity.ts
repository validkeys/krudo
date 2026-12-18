import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper cannot remove an item with a quantity of zero or a negative quantity.
 *
 * The removal API accepts a productId only — there is no quantity parameter on
 * DELETE /cart/items/<productId>. The validation claim therefore concerns the
 * addItem path, which is the only place a quantity is supplied by the caller.
 *
 * At the domain: addItem(productId, 0) must fail with reason INVALID_QUANTITY.
 * Today the domain either accepts 0 or throws without a structured reason field,
 * so the assert.equal on error.reason is the goalpost.
 *
 * At the API: POST /cart/items with quantity 0 must return 400 INVALID_QUANTITY.
 * Today the server either accepts the request (201) or returns a different code
 * without that specific reason string, so both asserts are the goalpost.
 */
export const cannotRemoveZeroOrNegativeQuantity = requirement(
  'A shopper cannot remove an item with a quantity of zero or a negative quantity',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cannot-remove-zero-or-negative-quantity', outcome: 'constrained' }),

  // Domain: addItem with quantity 0 must fail with INVALID_QUANTITY.
  // Today the domain does not validate quantity — the effect either succeeds or
  // throws something other than { reason: 'INVALID_QUANTITY' }.
  // This observe fails until the domain adds the validation.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* Effect.flip((yield* App).as(user).addItem(product.id, 0))
    }),
    observe: (error) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        // INVALID_QUANTITY does not exist in the domain today.
        // This is the specific new behaviour — the goalpost.
        yield* assert.equal((error as { reason?: string }).reason, 'INVALID_QUANTITY')
      })
  }),

  // API: POST /cart/items with quantity 0 must return 400 with { reason: 'INVALID_QUANTITY' }.
  // Today the server does not validate quantity on this route and answers 201 (success).
  // 201 ≠ 400, and there is no INVALID_QUANTITY body — both asserts fail today.
  // They pass only once the route adds quantity validation.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* Api).as(user).addItem(product.id, 0)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Today quantity 0 is accepted and returns 201.
        // The design demands 400 — this assert is the goalpost.
        yield* assert.equal(res.status, 400)
        const body = yield* res.json<{ reason?: string }>()
        // INVALID_QUANTITY is a new reason string that does not exist today.
        yield* assert.equal(body.reason, 'INVALID_QUANTITY')
      })
  })
)
