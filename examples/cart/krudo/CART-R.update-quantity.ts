import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper can update the quantity of an item in their cart.
 *
 * The seams (Carts.updateQuantity, PATCH /cart/items/<productId>, quantity
 * input on /cart) do not exist yet. Each executor fails at the seam —
 * that is the goalpost.
 */
export const updateQuantity = requirement(
  'A shopper can update the quantity of an item in their cart',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity', outcome: 'fulfilled' }),

  // Domain: drive through the services directly.
  // Carts.updateQuantity does not exist yet — the cast reaches the missing
  // method and fails, which is the goalpost.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const domain = yield* App
      yield* domain.as(user).addItem(product.id, 1)
      return yield* domain.as(user).updateQuantity(product.id, 3)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user, product } = yield* cart
        yield* assert.deepEqual(result, { userId: user.id, items: [{ productId: product.id, quantity: 3 }] })
      })
  }),

  // API: drive over HTTP.
  // PATCH /cart/items/<productId> does not exist yet — the cast reaches the
  // missing client method and fails, which is the goalpost.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const api = yield* Api
      yield* api.as(user).addItem(product.id, 1)
      yield* api.as(user).updateQuantity(product.id, 3)
      return yield* api.as(user).getCart
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user, product } = yield* cart
        yield* assert.equal((res as any).status, 200)
        yield* assert.deepEqual(yield* (res as any).json(), {
          userId: user.id,
          items: [{ productId: product.id, quantity: 3 }]
        })
      })
  }),

  // Browser: drive the real page in Chromium.
  // The quantity input on /cart does not exist yet — the locator fails to
  // find the element, which is the correct goalpost.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // The quantity input does not exist yet — this fails as the goalpost.
      yield* Effect.promise(() => page.locator(`li[data-product-id="${product.id}"] input[name="quantity"]`).fill('3'))
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Update' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* cart
        yield* assert.text(
          page.locator(`li[data-product-id="${product.id}"]`),
          new RegExp(`${product.id}\\s*\u00d7\\s*3`)
        )
      })
  })
)
