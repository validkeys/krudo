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
      // Ensure the item is in the cart with a specific quantity.
      yield* (yield* App).as(user).addItem(product.id, 3)
      return yield* (yield* App).as(user).removeItem(product.id)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        // The entire row is gone — not just decremented.
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      yield* (yield* Api).as(user).addItem(product.id, 3)
      return yield* (yield* Api).as(user).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        // Design: 200 with an empty cart — the row is deleted, not decremented.
        // Today the route does not exist; the catch-all returns 404.
        // 200 ≠ 404 — this assertion is the goalpost.
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
      })
  })
)
