import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { expect } from '@playwright/test'

/**
 * A shopper who removes an item and then views their cart no longer sees that
 * product listed.
 *
 * Goalpost:
 * - Domain: removeItem throws today. The act will fail.
 * - API: DELETE returns 404 today. The observe asserts 200 — fails until route exists.
 * - Browser: the Remove button (data-testid="remove-<id>") does not exist today.
 *   The act fails at the click — that is the goalpost.
 */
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
      // domain removeItem throws today — the act will fail until the feature is built
      yield* (yield* App).as(user).removeItem(product.id)
      return yield* (yield* App).as(user).getCart
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user, product } = yield* cart
        yield* assert.deepEqual(result, { userId: user.id, items: [] })
        yield* assert.equal(
          result.items.some((i: { productId: string }) => i.productId === product.id),
          false
        )
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      // Today DELETE /cart/items/<id> returns 404; act drives the designed interaction
      const removeRes = yield* (yield* Api).as(user).removeItem(product.id)
      const getRes = yield* (yield* Api).as(user).getCart
      return { removeStatus: removeRes.status, getRes, product }
    }),
    observe: ({ removeStatus, getRes, product }) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user } = yield* cart
        // Design: DELETE returns 200; today it returns 404 — this is the goalpost
        yield* assert.equal(removeStatus, 200)
        yield* assert.equal(getRes.status, 200)
        const body = yield* getRes.json<{ userId: string; items: Array<{ productId: string }> }>()
        yield* assert.equal(body.items.some((i) => i.productId === product.id), false)
        yield* assert.deepEqual(body, { userId: user.id, items: [] })
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // No remove button exists yet — clicking it will fail; that is the goalpost
      yield* Effect.promise(() => page.getByTestId(`remove-${product.id}`).click())
      yield* Effect.promise(() => page.waitForURL(`${web.origin}/cart`))
      return { page, productId: product.id }
    }),
    observe: ({ page, productId }) =>
      Effect.gen(function* () {
        const item = page.locator('li', { hasText: productId })
        yield* Effect.promise(() => expect(item).not.toBeVisible())
        const { assert } = yield* Web
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
