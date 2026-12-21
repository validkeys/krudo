import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper cannot update the quantity of a product that is not in their cart.
 *
 * Domain: the seam (Carts.updateQuantity) does not exist yet — the cast
 * reaches the missing method and fails.
 *
 * API: the PATCH /cart/items/<productId> route does not exist yet. Today a
 * missing route returns 404 { reason: 'NOT_FOUND' }. The designed endpoint
 * returns 422 { reason: 'PRODUCT_NOT_IN_CART' } — that specific response
 * cannot pass today, so it is the correct goalpost.
 */
export const updateQuantityMissingItem = requirement(
  'A shopper cannot update the quantity of a product that is not in their cart',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity-missing-item', outcome: 'constrained' }),

  // Domain: the error surfaces as a typed Effect failure.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const domain = yield* App
      // Do NOT add the product first — it is not in the cart.
      return yield* Effect.flip(domain.as(user).updateQuantity(product.id, 2))
    }),
    observe: (error: unknown) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.equal((error as { reason: string }).reason, 'PRODUCT_NOT_IN_CART')
      })
  }),

  // API: the error surfaces as an HTTP response.
  // 404 { reason: 'NOT_FOUND' } is returned today for a missing route.
  // The designed endpoint returns 422 { reason: 'PRODUCT_NOT_IN_CART' }.
  // Asserting the specific 422 means the goalpost cannot pass today.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = yield* Api
      // Do NOT add the product first — it is not in the cart.
      return yield* api.as(user).updateQuantity(product.id, 2)
    }),
    observe: (res: unknown) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal((res as { status: number }).status, 422)
        const body = yield* (res as { json: () => Effect.Effect<{ reason: string }> }).json()
        yield* assert.deepEqual(body, { reason: 'PRODUCT_NOT_IN_CART' })
      })
  })
)
