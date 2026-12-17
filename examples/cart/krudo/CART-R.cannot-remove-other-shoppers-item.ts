import { Cause, Effect, Exit, Option } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createUser } from './env.js'

/** A shopper cannot remove an item from another shopper's cart. */
export const cannotRemoveOtherShoppersItem = requirement(
  "A shopper cannot remove an item from another shopper's cart",
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cannot-remove-other-shoppers-item', outcome: 'constrained' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      // Owner adds the item
      yield* (yield* App).as(user).addItem(product.id, 1)
      // A different shopper tries to remove it — the domain scopes by userId
      // so the item is simply absent from the other shopper's cart
      const otherUser = yield* createUser('other-shopper-domain')
      return yield* Effect.exit((yield* App).as(otherUser).removeItem(product.id))
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        // Must fail — the domain must reject with PRODUCT_NOT_IN_CART
        // because the item is not in the other shopper's cart
        const failure = Exit.isFailure(result)
          ? Option.getOrUndefined(Cause.findErrorOption(result.cause))
          : undefined
        yield* assert.equal(failure !== undefined, true)
        yield* assert.equal((failure as unknown as { reason: string }).reason, 'PRODUCT_NOT_IN_CART')
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      // Owner adds the item via their own session
      yield* (yield* Api).as(user).addItem(product.id, 1)
      // A different shopper tries to remove the owner's item
      const otherUser = yield* createUser('other-shopper-api')
      return yield* (yield* Api).as(otherUser).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // The API must answer 422 with PRODUCT_NOT_IN_CART — the item is not
        // in the requesting shopper's cart. Today DELETE /cart/items/:id
        // returns 404 from a missing route, not from a domain rejection with a
        // body, so this assert is specific to the new behaviour that does not
        // exist yet.
        yield* assert.equal(res.status, 422)
        yield* assert.deepInclude(yield* res.json(), { error: 'PRODUCT_NOT_IN_CART' })
      })
  })
)
