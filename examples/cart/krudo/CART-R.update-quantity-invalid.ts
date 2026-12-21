import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper cannot update an item's quantity to zero or a negative number.
 *
 * Domain: the seam (Carts.updateQuantity) does not exist yet — the cast
 * reaches the missing method and fails.
 *
 * API: the PATCH /cart/items/<productId> route does not exist yet. Today a
 * missing route returns 404 { reason: 'NOT_FOUND' }. The designed endpoint
 * returns 422 { reason: 'INVALID_QUANTITY' } — that specific response cannot
 * pass today, so it is the correct goalpost.
 */
export const updateQuantityInvalid = requirement(
  'A shopper cannot update an item\u2019s quantity to zero or a negative number',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity-invalid', outcome: 'constrained' }),

  // Domain: the error surfaces as a typed Effect failure.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const domain = yield* App
      yield* domain.as(user).addItem(product.id, 1)
      return yield* Effect.flip(domain.as(user).updateQuantity(product.id, 0))
    }),
    observe: (error: unknown) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.equal((error as { reason: string }).reason, 'INVALID_QUANTITY')
      })
  }),

  // API: the error surfaces as an HTTP response.
  // 404 { reason: 'NOT_FOUND' } is returned today for a missing route.
  // The designed endpoint returns 422 { reason: 'INVALID_QUANTITY' }.
  // Asserting the specific 422 means the goalpost cannot pass today.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = yield* Api
      yield* api.as(user).addItem(product.id, 1)
      return yield* api.as(user).updateQuantity(product.id, 0)
    }),
    observe: (res: unknown) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal((res as { status: number }).status, 422)
        const body = yield* (res as { json: () => Effect.Effect<{ reason: string }> }).json()
        yield* assert.deepEqual(body, { reason: 'INVALID_QUANTITY' })
      })
  })
)
