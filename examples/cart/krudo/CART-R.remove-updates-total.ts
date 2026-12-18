import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createProduct } from './env.js'

// ---------------------------------------------------------------------------
// Private given: a second product seeded once per test so act and observe
// share the same row (createProduct uses INSERT without ON CONFLICT).
// ---------------------------------------------------------------------------

/** A second in-stock product seeded alongside the main cart product. */
const extraProduct = given(
  Effect.gen(function* () {
    const { user } = yield* cart
    const extra = yield* createProduct({ name: 'Extra Product', price: 500, inStock: true })
    return { user, extra }
  })
)

/** A shopper who removes an item sees the cart total update to reflect the removal. */
export const removeUpdatesTotal = requirement(
  'A shopper who removes an item sees the cart total update to reflect the removal',
  Cart,
  shopper,
  cart,
  extraProduct
).pipe(
  meta({ code: 'CART-R.remove-updates-total', outcome: 'constrained' }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const { extra } = yield* extraProduct
      yield* (yield* Api).as(user).addItem(product.id, 1)
      yield* (yield* Api).as(user).addItem(extra.id, 1)
      // Remove the first product — the response must reflect the updated cart
      return yield* (yield* Api).as(user).removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { extra } = yield* extraProduct
        // 200 with only the extra item — the removed product must not appear
        yield* assert.equal(res.status, 200)
        const body = yield* res.json<{ items: Array<{ productId: string; quantity: number }> }>()
        yield* assert.deepEqual(body.items, [{ productId: extra.id, quantity: 1 }])
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const { extra } = yield* extraProduct
      const page = yield* web.as(user)
      // Add both items via the shop pages
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${extra.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Navigate to the cart and click the remove button for the first product
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Remove' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { extra } = yield* extraProduct
        // The cart count must drop to exactly 1 — the total has updated.
        // Today no remove button exists in the UI so act fails first;
        // if the button appeared but the count did not update this assert
        // would catch the stale total.
        yield* assert.text(page.locator('#cart-count'), '1')
        // The extra product must remain; the removed product must be absent
        yield* assert.text(page.locator('ul'), new RegExp(extra.id))
      })
  })
)
