import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** I must be signed in to add a product. */
export const mustBeSignedIn = requirement('I must be signed in to add a product', Cart, shopper, cart).pipe(
  meta({ code: 'CART-R.must-be-signed-in', outcome: 'constrained' }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { product } = yield* cart
      return yield* (yield* Api).anonymous.addItem(product.id, 1)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 401)
        yield* assert.deepEqual(yield* res.json<{ reason: string }>(), { reason: 'UNAUTHENTICATED' })
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { product } = yield* cart
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        yield* assert.url(page, /\/login$/)
      })
  })
)
