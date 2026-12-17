import { Cause, Effect, Exit, Option } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper cannot remove a product that is not in their cart. */
export const cannotRemoveMissingItem = requirement(
  'A shopper cannot remove a product that is not in their cart',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.cannot-remove-missing-item', outcome: 'constrained' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const domain = yield* App
      // The product was never added; attempt to remove it directly.
      // Exit so observe can inspect the failure.
      return yield* Effect.exit(domain.as(user).removeItem(product.id))
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        // Must fail carrying the new PRODUCT_NOT_IN_CART rejection.
        // Today the domain method dies (the seam is unbuilt), so the failure
        // is from the wrong cause. This assert checks the specific new
        // rejection variant — the goalpost.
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
      // The product was never added; attempt to remove it via the API.
      return yield* (yield* Api).as(user).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Must answer 422 with body { error: 'PRODUCT_NOT_IN_CART' } —
        // today DELETE /cart/items/:id returns 404 (route missing, not a domain
        // rejection), so asserting 422 + PRODUCT_NOT_IN_CART is the goalpost.
        yield* assert.equal(res.status, 422)
        const body = yield* res.json<{ error: string }>()
        yield* assert.equal(body.error, 'PRODUCT_NOT_IN_CART')
      })
  })
)
