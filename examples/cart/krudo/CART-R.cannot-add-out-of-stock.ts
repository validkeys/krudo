import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { createProduct } from './env.js'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

// ---------------------------------------------------------------------------
// Private given: an out-of-stock product for this requirement only
// ---------------------------------------------------------------------------

/** A shopper facing a product that is out of stock. */
export const outOfStock = given(
  Effect.gen(function* () {
    const { user } = yield* cart
    const product = yield* createProduct({ name: 'Decaf', price: 1100, inStock: false })
    return { user, product }
  })
)

/** I cannot add an out-of-stock product. */
export const cannotAddOutOfStock = requirement(
  'I cannot add an out-of-stock product',
  Cart,
  shopper,
  cart,
  outOfStock
).pipe(
  meta({ code: 'CART-R.cannot-add-out-of-stock', outcome: 'constrained' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* outOfStock
      return yield* Effect.flip((yield* App).as(user).addItem(product.id, 1))
    }),
    observe: (error) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* outOfStock
        yield* assert.equal(error.reason, 'OUT_OF_STOCK')
        yield* assert.deepEqual((yield* (yield* App).as(user).getCart).items, [])
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* outOfStock
      return yield* (yield* Api).as(user).addItem(product.id, 1)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 409)
        yield* assert.deepInclude(yield* res.json<{ reason: string }>(), { reason: 'OUT_OF_STOCK' })
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* outOfStock
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        yield* assert.text(page.getByRole('status'), 'Out of stock')
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
