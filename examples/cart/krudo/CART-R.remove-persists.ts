import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper who removes an item and then views their cart no longer sees that product listed. */
export const removePersists = requirement(
  'A shopper who removes an item and then views their cart no longer sees that product listed',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-persists', outcome: 'constrained' }),

  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      yield* (yield* App).as(user).addItem(product.id, 1)
      yield* (yield* App).as(user).removeItem(product.id)
      // The act is the subsequent independent read — durability is the claim
      return yield* (yield* App).as(user).getCart
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user } = yield* cart
        // The subsequent read must show an empty cart — removal is durable
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      yield* (yield* Api).as(user).addItem(product.id, 1)
      yield* (yield* Api).as(user).removeItem(product.id)
      // A fresh GET after the DELETE proves the removal persisted
      return yield* (yield* Api).as(user).getCart
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        yield* assert.equal(res.status, 200)
        yield* assert.deepEqual(yield* res.json(), { userId: user.id, items: [] })
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      // Add the item then remove it via the cart page
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Remove' }).click()
      )
      // A full page reload proves durability — the removal must survive a fresh load
      yield* Effect.promise(() => page.reload())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* cart
        // After a full reload the cart count must be 0
        yield* assert.text(page.locator('#cart-count'), '0')
        // The removed product must be absent from the list.
        // We use a negative count assertion rather than a text match so the
        // claim fails if even one item with the product id is still present.
        yield* Effect.promise(async () => {
          const count = await page.locator(`li[data-product-id="${product.id}"]`).count()
          if (count !== 0)
            throw new Error(
              `Expected product ${product.id} to be absent from cart after reload but found ${count} item(s)`
            )
        })
      })
  })
)
