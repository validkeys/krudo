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
      const domain = yield* App
      // Add the item first, then remove it
      yield* domain.as(user).addItem(product.id, 1)
      return yield* domain.as(user).removeItem(product.id)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        // After removal the cart must be empty
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
        yield* assert.deepEqual(yield* (yield* App).as(user).getCart, { userId: user.id, items: [] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = yield* Api
      // Add the item first so there is something to remove
      yield* api.as(user).addItem(product.id, 1)
      return yield* api.as(user).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        // The API must answer 200 with the empty cart —
        // today DELETE /cart/items/:id returns 404 (route does not exist),
        // so this assert on status 200 is the goalpost.
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
      })
  })
)
