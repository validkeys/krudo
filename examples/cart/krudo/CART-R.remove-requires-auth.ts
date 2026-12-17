import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** A shopper must be signed in to remove an item. */
export const removeRequiresAuth = requirement(
  'A shopper must be signed in to remove an item',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-requires-auth', outcome: 'constrained' }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { product } = yield* cart
      // Attempt removal without a session
      return yield* (yield* Api).anonymous.removeItem(product.id)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Must be rejected with 401 and body { error: 'UNAUTHENTICATED' } —
        // today DELETE /cart/items/:id returns 404 (route missing), not 401,
        // so this assert on 401 + UNAUTHENTICATED is the goalpost.
        yield* assert.equal(res.status, 401)
        const body = yield* res.json<{ error: string }>()
        yield* assert.equal(body.error, 'UNAUTHENTICATED')
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { product } = yield* cart
      // Open a browser with no session, go to the cart page, and attempt
      // to click the remove button the design calls for
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // The design requires a remove button labelled "Remove" on each cart item.
      // An unauthenticated visitor reaches the sign-in redirect before the cart
      // renders, so the button will not exist. act navigates to the cart page
      // and attempts the interaction; its absence or the redirect is the failure.
      yield* Effect.promise(() =>
        page
          .locator(`li[data-product-id="${product.id}"]`)
          .getByRole('button', { name: 'Remove' })
          .click({ timeout: 3000 })
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After acting on the remove control the page must show a sign-in prompt,
        // not a cart page. The URL must contain /login or /signin.
        // Today the cart page already redirects unauthenticated visitors, but the
        // remove button does not exist yet — act fails on the click,
        // which is the goalpost. When the feature lands the button will exist and
        // attempting to use it without a session must redirect to sign-in.
        yield* assert.url(page, /\/(login|signin)/)
      })
  })
)
