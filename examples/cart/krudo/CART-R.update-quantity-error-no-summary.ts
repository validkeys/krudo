import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { CartSummary } from './CART-F.cart-summary.feature.js'
import { cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A quantity update that fails returns a reason but no summary totals.
 */
export const updateQuantityErrorNoSummary = requirement(
  'A quantity update that fails returns a reason but no summary totals',
  CartSummary,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity-error-no-summary', outcome: 'fulfilled' }),

  // API: PATCH /cart/items/<unknownId> for a product not in the cart returns
  // a JSON error body that contains `reason` and does NOT contain `subtotal`,
  // `tax`, or `total`.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user } = yield* cart
      // Use a product ID that is not in the cart so the update is rejected.
      return yield* (yield* Api).as(user).updateQuantity(
        '00000000-0000-0000-0000-000000000000',
        5
      )
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // The route must reject — not succeed.
        yield* assert.equal(res.status, 404)
        const body = yield* res.json<Record<string, unknown>>()
        // The error envelope must carry a `reason` field.
        yield* assert.equal(typeof body.reason, 'string')
        // The error envelope must NOT carry summary totals.
        yield* Effect.promise(() =>
          Promise.resolve().then(() => {
            if ('subtotal' in body) throw new Error('Error body must not include subtotal')
            if ('tax' in body) throw new Error('Error body must not include tax')
            if ('total' in body) throw new Error('Error body must not include total')
          })
        )
      })
  })
)
