import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createUser } from './env.js'

/** A second shopper who does not own the cart. */
const intruder = given(
  Effect.gen(function* () {
    return yield* createUser('intruder')
  })
)

/** A shopper cannot remove an item from another shopper's cart. */
export const cannotRemoveOtherShoppersItem = requirement(
  "A shopper cannot remove an item from another shopper's cart",
  Cart,
  shopper,
  cart,
  intruder
).pipe(
  meta({ code: 'CART-R.cannot-remove-other-shoppers-item', outcome: 'constrained' }),

  // Domain: removeItem called by the intruder (who has no row for this product)
  // must fail with reason PRODUCT_NOT_IN_CART.
  // Today the method throws without a structured CartError — this observe is the goalpost.
  executor(App, {
    act: Effect.gen(function* () {
      const { product } = yield* cart
      const intruderUser = yield* intruder
      return yield* Effect.flip(
        (yield* App).as(intruderUser).removeItem(product.id)
      )
    }),
    observe: (error) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        // The domain must surface a CartError with reason PRODUCT_NOT_IN_CART.
        // The intruder has no cart row for this product — identical to missing item.
        yield* assert.equal((error as { reason: string }).reason, 'PRODUCT_NOT_IN_CART')
      })
  }),

  // API: DELETE /cart/items/<productId> called by a different signed-in user must
  // respond 422 with { reason: 'PRODUCT_NOT_IN_CART' }.
  //
  // The server's catch-all already returns 404 { reason: 'NOT_FOUND' } today.
  // When the real route exists it will return 422 for a row the caller does not own.
  // 422 ≠ 404 — this assertion fails today and passes only once the route is built.
  executor(Api, {
    act: Effect.gen(function* () {
      const { product } = yield* cart
      const intruderUser = yield* intruder
      return yield* (yield* Api).as(intruderUser).removeItem(product.id)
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
