import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper cannot remove a product that is not in their cart. */
export const cannotRemoveMissingItem = requirement(
  'A shopper cannot remove a product that is not in their cart',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cannot-remove-missing-item', outcome: 'constrained' }),

  // Domain: removeItem must fail with reason PRODUCT_NOT_IN_CART for an unknown productId.
  // Today the domain method throws without a structured CartError — this observe is the goalpost.
  executor(App, {
    act: Effect.gen(function* () {
      const { user } = yield* cart
      return yield* Effect.flip(
        (yield* App).as(user).removeItem('00000000-0000-0000-0000-000000000000')
      )
    }),
    observe: (error) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        // The domain must surface a CartError with reason PRODUCT_NOT_IN_CART.
        // Today it throws something else — this is the goalpost.
        yield* assert.equal((error as { reason: string }).reason, 'PRODUCT_NOT_IN_CART')
      })
  }),

  // API: DELETE /cart/items/<unknown> must respond 422 with { reason: 'PRODUCT_NOT_IN_CART' }.
  //
  // Why 422 and not 404?
  // The server's catch-all already returns 404 { reason: 'NOT_FOUND' } for any missing
  // route today. When the real DELETE /cart/items/:id route is added it will handle the
  // "item not in cart" case with a semantic 422. Asserting 422 ensures this observe
  // cannot pass today (the catch-all returns 404, not 422) and fails until the real
  // route exists and returns the designed status + reason.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user } = yield* cart
      return yield* (yield* Api).as(user).removeItem('00000000-0000-0000-0000-000000000000')
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // 422 ≠ 404 (today's catch-all). This assertion fails until the route is built.
        yield* assert.equal(res.status, 422)
        yield* assert.deepEqual(yield* res.json<{ reason: string }>(), { reason: 'PRODUCT_NOT_IN_CART' })
      })
  })
)
