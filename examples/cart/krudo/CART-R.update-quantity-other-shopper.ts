import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createUser } from './env.js'

/**
 * A second shopper, seeded once per test run.
 * Cart ownership is per-user: the domain scopes every cart to a userId.
 * Calling updateQuantity as `other` for a product only in `user`'s cart
 * must fail with PRODUCT_NOT_IN_CART (the product is simply not in `other`'s
 * cart — the domain model does not expose another user's cart).
 */
const otherShopper = given(
  Effect.gen(function* () {
    const other = yield* createUser('OtherShopper')
    return { other }
  })
)

/**
 * A shopper cannot update the quantity of an item in another shopper's cart.
 *
 * Domain: the seam (Carts.updateQuantity) does not exist yet — the cast
 * reaches the missing method and fails.
 *
 * API: the PATCH /cart/items/<productId> route does not exist yet. Today a
 * missing route returns 404 { reason: 'NOT_FOUND' }. The designed endpoint
 * returns 422 { reason: 'PRODUCT_NOT_IN_CART' } when the product is absent
 * from the acting user's cart — that specific response cannot pass today,
 * so it is the correct goalpost.
 */
export const updateQuantityOtherShopper = requirement(
  "A shopper cannot update the quantity of an item in another shopper's cart",
  Cart,
  shopper,
  cart,
  otherShopper
).pipe(
  meta({ code: 'CART-R.update-quantity-other-shopper', outcome: 'constrained' }),

  // Domain: attacker tries to update the item that belongs to `user`, acting
  // as `other`. The domain scopes the cart to userId, so `other` simply has
  // no such item — PRODUCT_NOT_IN_CART is the expected failure.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const { other } = yield* otherShopper
      const domain = yield* App
      // The owner adds the item.
      yield* domain.as(user).addItem(product.id, 1)
      // The attacker tries to update it — should fail.
      return yield* Effect.flip(domain.as(other).updateQuantity(product.id, 5))
    }),
    observe: (error: unknown) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.equal((error as { reason: string }).reason, 'PRODUCT_NOT_IN_CART')
      })
  }),

  // API: attacker uses their own session against the owner's item.
  // 404 { reason: 'NOT_FOUND' } is returned today for a missing route.
  // The designed endpoint returns 422 { reason: 'PRODUCT_NOT_IN_CART' }.
  // Asserting the specific 422 means the goalpost cannot pass today.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const { other } = yield* otherShopper
      const api = yield* Api
      // The owner adds the item.
      yield* api.as(user).addItem(product.id, 1)
      // The attacker tries to update it — should fail.
      return yield* api.as(other).updateQuantity(product.id, 5)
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
