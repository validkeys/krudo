import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { addProductToCart, navigateToCart } from './helpers/browser.js'

// ---------------------------------------------------------------------------
// Private given — the shopper and product from the shared cart given.
// The total is derived from the cart contents; after a quantity update the
// API cart body and the browser's displayed total must both reflect the change.
// Coffee is priced at 1250. Updating to quantity 3 → subtotal 3750, tax 750
// (20%), total 4500.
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
        // The PATCH response includes a `total` field: subtotal + 20% tax.
        // Coffee at 1250 × 3 = 3750 subtotal, 750 tax → total 4500.
        const body = yield* res.json<{ total: number }>()
        yield* assert.deepInclude(body, { total: 4500 })
      })
  }),

  // Browser: fill the quantity input on /cart and submit, then check the
  // displayed total. The act drives the existing quantity input and Update
  // button; observe checks #cart-total shows the new total including tax.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* shopperWithCart
      const page = yield* web.as(user)
      yield* addProductToCart(page, web, product)
      yield* navigateToCart(page, web)
      // Fill the quantity input and click Update.
      yield* Effect.promise(() => page.locator(`li[data-product-id="${product.id}"] input[name="quantity"]`).fill('3'))
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Update' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // #cart-total renders cart.total (subtotal + 20% tax).
        // Coffee at 1250 × 3 = 3750 subtotal, 750 tax → total 4500 = £45.00.
        yield* assert.text(page.locator('#cart-total'), '\u00a345.00')
      })
  })
)
