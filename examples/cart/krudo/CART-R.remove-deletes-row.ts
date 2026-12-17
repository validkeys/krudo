import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** Removing an item identifies the target by product ID and deletes the entire cart row. */
export const removeDeletesRow = requirement(
  'Removing an item identifies the target by product ID and deletes the entire cart row',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-deletes-row', outcome: 'fulfilled' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const domain = yield* App
      // Add the item with quantity > 1 to prove the whole row is deleted, not decremented
      yield* domain.as(user).addItem(product.id, 5)
      return yield* domain.as(user).removeItem(product.id)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        // The cart must be completely empty — quantity must not have become 4
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
        yield* assert.deepEqual(yield* (yield* App).as(user).getCart, { userId: user.id, items: [] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = yield* Api
      // Add the item with quantity > 1 to prove the whole row is deleted, not decremented
      yield* api.as(user).addItem(product.id, 5)
      return yield* api.as(user).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        // 200 with an empty items array — not { items: [{ quantity: 4 }] }
        // Today the route does not exist (404), so status 200 is the goalpost.
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
      })
  })
)
