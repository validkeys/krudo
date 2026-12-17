import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper who removes the last item from their cart is left with an empty cart rather than an error. */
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
      yield* (yield* App).as(user).addItem(product.id, 1)
      return yield* (yield* App).as(user).removeItem(product.id)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        // The remove must succeed and return an empty cart — not throw an error
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
        // A subsequent read must also show an empty cart
        yield* assert.deepEqual(yield* (yield* App).as(user).getCart, { userId: user.id, items: [] })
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
        // Must answer 200 with an empty items array — not 500 or any error
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
        // A subsequent GET must also return the empty cart
        const getRes = yield* (yield* Api).as(user).getCart
        yield* assert.equal(getRes.status, 200)
        yield* assert.deepEqual(yield* getRes.json(), { userId: user.id, items: [] })
      })
  })
)
