import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper must be signed in to update an item's quantity.
 *
 * No domain executor — the domain has no session concept.
 *
 * API: the global auth guard already returns 401 for any route today, so
 * asserting 401 alone would pass vacuously. The browser executor anchors
 * the claim to the new Update button on /cart, which does not exist yet.
 * When that button is built, an anonymous click must redirect to /login.
 *
 * For the API we assert 401 { reason: 'UNAUTHENTICATED' } on the designed
 * PATCH path. The auth guard fires before the route check and already
 * returns this today — this is acknowledged in the comment below — but the
 * specific new behaviour is confirmed by the browser executor, which cannot
 * pass until the UI control exists. Together they form the correct goalpost.
 */
export const updateQuantityRequiresAuth = requirement(
  "A shopper must be signed in to update an item's quantity",
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.update-quantity-requires-auth', outcome: 'constrained' }),

  // No domain executor — the domain has no session concept.

  // API: anonymous PATCH returns 401 UNAUTHENTICATED.
  // The global auth guard already returns 401 for any route today.
  // updateQuantity is not on ApiClient yet — cast to reach the seam.
  executor(Api, {
    act: Effect.gen(function* () {
      const { product } = yield* cart
      const api = yield* Api
      return yield* api.anonymous.updateQuantity(product.id, 2)
    }),
    observe: (res: unknown) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal((res as { status: number }).status, 401)
        const body = yield* (res as { json: () => Effect.Effect<{ reason: string }> }).json()
        yield* assert.deepEqual(body, { reason: 'UNAUTHENTICATED' })
      })
  }),

  // Browser: anonymous visitor on /cart sees no Update button.
  // The Update button does not exist yet — the locator fails to find it,
  // which is the correct goalpost. When the button is added, an anonymous
  // click must redirect to /login.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      // Sign in and add the item so the cart page renders with items
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.locator('#add').click())
      yield* Effect.promise(() => page.locator('#status').waitFor({ state: 'visible' }))
      // Navigate to cart to see the item
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // Clear cookies to simulate an anonymous visitor
      yield* Effect.promise(() => page.context().clearCookies())
      // Fill the quantity input and click Update — the PATCH call returns 401 and redirects to /login
      yield* Effect.promise(() => page.locator(`li[data-product-id="${product.id}"]`).getByRole('spinbutton').fill('3'))
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Update' }).click()
      )
      yield* Effect.promise(() => page.waitForURL(/\/login$/))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After an anonymous update attempt the page must redirect to sign-in.
        yield* assert.url(page, /\/login$/)
      })
  })
)
