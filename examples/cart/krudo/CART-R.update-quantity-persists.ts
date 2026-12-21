import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

// ---------------------------------------------------------------------------
// Private given — the shopper and product from the shared cart given.
// The update seam (Carts.updateQuantity, PATCH /cart/items/<productId>,
// quantity input on /cart) does not exist yet; these claims run and fail
// as goalposts.
// ---------------------------------------------------------------------------

/** The shopper and product, taken from the shared cart given. */
const shopperWithCart = given(
  Effect.gen(function* () {
    const { user, product } = yield* cart
    return { user, product }
  })
)

/**
 * A shopper who updates an item's quantity and then views their cart sees the
 * new quantity listed.
 */
export const updateQuantityPersists = requirement(
  'A shopper who updates an item\u2019s quantity and then views their cart sees the new quantity listed',
  Cart,
  shopper,
  cart,
  shopperWithCart
).pipe(
  meta({ code: 'CART-R.update-quantity-persists', outcome: 'fulfilled' }),

  // Domain: call updateQuantity then getCart and assert the new quantity.
  // updateQuantity does not exist on DomainClient yet — cast to any so the
  // file type-checks while remaining a failing goalpost at runtime.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* shopperWithCart
      const domain = (yield* App).as(user)
      yield* domain.addItem(product.id, 1)
      yield* domain.updateQuantity(product.id, 3)
      return yield* domain.getCart
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { product } = yield* shopperWithCart
        yield* assert.deepInclude(result, {
          items: [{ productId: product.id, quantity: 3 }]
        })
      })
  }),

  // API: PATCH the quantity then GET the cart and assert the new quantity.
  // The PATCH /cart/items/<productId> route does not exist yet — this fails
  // as the goalpost. Cast to any to satisfy the type-checker.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* shopperWithCart
      const client = (yield* Api).as(user)
      yield* client.addItem(product.id, 1)
      yield* (client as any).updateQuantity(product.id, 3)
      return yield* client.getCart
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { product } = yield* shopperWithCart
        yield* assert.equal(res.status, 200)
        const body = yield* res.json<{ userId: string; items: Array<{ productId: string; quantity: number }> }>()
        yield* assert.deepInclude(body, {
          items: [{ productId: product.id, quantity: 3 }]
        })
      })
  }),

  // Browser: fill the quantity input on /cart and submit, then check the
  // listed quantity. The quantity input does not exist yet — the locator
  // fails to find the element, which is the correct goalpost.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* shopperWithCart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.locator('#add').click())
      yield* Effect.promise(() => page.locator('#status').waitFor({ state: 'visible' }))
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
        const { product } = yield* shopperWithCart
        // After submitting the new quantity the list item must reflect quantity 3.
        yield* assert.text(
          page.locator(`li[data-product-id="${product.id}"]`),
          new RegExp(`${product.id}\\s*\u00d7\\s*3`)
        )
      })
  })
)
