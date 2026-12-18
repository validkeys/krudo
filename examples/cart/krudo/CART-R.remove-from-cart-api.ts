import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper can remove an item from their cart via the API. */
export const removeFromCartApi = requirement(
  'A shopper can remove an item from their cart via the API',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-from-cart-api', outcome: 'fulfilled' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      yield* (yield* App).as(user).addItem(product.id, 1)
      return yield* (yield* App).as(user).removeItem(product.id)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
        const after = yield* (yield* App).as(user).getCart
        yield* assert.deepEqual(after, { userId: user.id, items: [] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      yield* (yield* Api).as(user).addItem(product.id, 1)
      return yield* (yield* Api).as(user).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        // Design: DELETE /cart/items/<id> returns 200 with the updated cart.
        // Today the route does not exist — the server's catch-all returns 404.
        // 200 ≠ 404, so this assertion is the goalpost.
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
        const getRes = yield* (yield* Api).as(user).getCart
        yield* assert.equal(getRes.status, 200)
        yield* assert.deepEqual(yield* getRes.json(), { userId: user.id, items: [] })
      })
  })
)
