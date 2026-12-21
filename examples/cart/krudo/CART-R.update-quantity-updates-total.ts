import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

// ---------------------------------------------------------------------------
// Private given — the shopper and product from the shared cart given.
// The total is derived from the cart contents; after a quantity update the
// API cart body and the browser's displayed total must both reflect the change.
// Coffee is priced at 1250. Updating to quantity 3 → total should be 3750.
// ---------------------------------------------------------------------------

/** The shopper and product, taken from the shared cart given. */
const shopperWithCart = given(
  Effect.gen(function* () {
    const { user, product } = yield* cart
    return { user, product }
  })
)

/**
 * A shopper who updates an item's quantity sees the cart total update to
 * reflect the new quantity.
 *
 * The domain has no concept of a total (totals are a presentation concern),
 * so this claim is proven at api and browser only.
 */
export const updateQuantityUpdatesTotal = requirement(
  'A shopper who updates an item\u2019s quantity sees the cart total update to reflect the new quantity',
  Cart,
  shopper,
  cart,
  shopperWithCart
).pipe(
  meta({ code: 'CART-R.update-quantity-updates-total', outcome: 'constrained' }),

  // No domain executor — the domain returns raw cart data with no computed total.

  // API: PATCH the quantity then GET the cart and assert the total reflects
  // the new quantity. The PATCH route does not exist yet — this fails as the
  // goalpost. When the route exists the response must include a `total` field;
  // today's GET /cart response has no such field, so the assertion cannot pass
  // by accident.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* shopperWithCart
      const client = (yield* Api).as(user)
      yield* client.addItem(product.id, 1)
      return yield* client.updateQuantity(product.id, 3)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 200)
        // The designed API response includes a `total` field on the cart.
        // This field does not exist in today's response — asserting it here
        // is the goalpost; it cannot pass today.
        const body = yield* res.json<{ total: number }>()
        yield* assert.deepInclude(body, { total: 3750 })
      })
  }),

  // Browser: fill the quantity input on /cart and submit, then check the
  // displayed total. The quantity input and the total element do not exist
  // yet — the fill will fail, which is the correct goalpost.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* shopperWithCart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.locator('#add').click())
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
        // The designed page shows a cart total element. It does not exist today;
        // asserting its text is the goalpost — it cannot pass before the feature is built.
        yield* assert.text(page.locator('#cart-total'), '\u00a337.50')
      })
  })
)
