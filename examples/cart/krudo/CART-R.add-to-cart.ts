import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** I can add a product to my shopping cart. */
export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper, cart).pipe(
  meta({ code: 'CART-R.add-to-cart', outcome: 'fulfilled' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* App).as(user).addItem(product.id, 1)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user, product } = yield* cart
        yield* assert.deepEqual(result, { userId: user.id, items: [{ productId: product.id, quantity: 1 }] })
        yield* assert.deepEqual(yield* (yield* App).as(user).getCart, result)
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* Api).as(user).addItem(product.id, 1)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user, product } = yield* cart
        yield* assert.equal(res.status, 201)
        yield* assert.deepEqual(yield* res.json(), {
          userId: user.id,
          items: [{ productId: product.id, quantity: 1 }]
        })
        yield* assert.equal((yield* (yield* Api).as(user).getCart).status, 200)
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        yield* assert.text(page.getByRole('status'), 'Added to cart')
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
