import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper who removes the last item from their cart is left with an empty cart
 * rather than an error.
 *
 * Goalpost:
 * - Domain: removeItem throws today (not implemented). The act will fail.
 * - API: DELETE /cart/items/<id> returns 404 today (route missing). The observe
 *   asserts 200 with an empty-cart body — that cannot pass until the route exists.
 */
export const removeLastItemEmptiesCart = requirement(
  'A shopper who removes the last item from their cart is left with an empty cart rather than an error',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-last-item-empties-cart', outcome: 'constrained' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const app = yield* App
      // Add the item first so it exists in the cart, then remove it.
      yield* app.as(user).addItem(product.id, 1)
      const result = yield* app.as(user).removeItem(product.id)
      return result
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        // Must return an empty cart, not throw.
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
        const after = yield* (yield* App).as(user).getCart
        yield* assert.deepEqual(after, { userId: user.id, items: [] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = (yield* Api).as(user)
      yield* api.addItem(product.id, 1)
      return yield* api.removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        // Design requires 200 with an empty-cart body.
        // Today it returns 404 — this is the goalpost.
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
        const getRes = yield* (yield* Api).as(user).getCart
        yield* assert.equal(getRes.status, 200)
        yield* assert.deepEqual(yield* getRes.json(), { userId: user.id, items: [] })
      })
  })
)
