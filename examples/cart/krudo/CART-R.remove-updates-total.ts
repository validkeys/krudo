import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper who removes an item sees the cart total update to reflect the removal.
 *
 * Goalpost:
 * - API: DELETE returns 404 today. The observe asserts removeStatus === 200 — fails
 *   until the route is built.
 * - Browser: the Remove button (data-testid="remove-<id>") does not exist today.
 *   The act fails at the click — that is the goalpost. Once built, #cart-count must
 *   decrease.
 */
export const removeUpdatesTotal = requirement(
  'A shopper who removes an item sees the cart total update to reflect the removal',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-updates-total', outcome: 'constrained' }),

  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      // Capture item count before removal
      const beforeRes = yield* (yield* Api).as(user).getCart
      const beforeBody = yield* beforeRes.json<{ userId: string; items: Array<{ productId: string; quantity: number }> }>()
      const removedItem = beforeBody.items.find((i) => i.productId === product.id)
      const beforeCount = beforeBody.items.reduce((s, i) => s + i.quantity, 0)
      // Today DELETE /cart/items/<id> returns 404 — act drives the designed interaction
      const removeRes = yield* (yield* Api).as(user).removeItem(product.id)
      const afterRes = yield* (yield* Api).as(user).getCart
      const afterBody = yield* afterRes.json<{ userId: string; items: Array<{ productId: string; quantity: number }> }>()
      const afterCount = afterBody.items.reduce((s, i) => s + i.quantity, 0)
      return { removeStatus: removeRes.status, beforeCount, afterCount, removedQuantity: removedItem?.quantity ?? 0 }
    }),
    observe: ({ removeStatus, beforeCount, afterCount, removedQuantity }) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Design: DELETE returns 200; today it returns 404 — this is the goalpost
        yield* assert.equal(removeStatus, 200)
        yield* assert.equal(afterCount, beforeCount - removedQuantity)
      })
  }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      const beforeText = yield* Effect.promise(() => page.locator('#cart-count').innerText())
      // No remove button exists yet — clicking it will fail; that is the goalpost
      yield* Effect.promise(() => page.getByTestId(`remove-${product.id}`).click())
      yield* Effect.promise(() => page.waitForURL(`${web.origin}/cart`))
      return { page, beforeCount: parseInt(beforeText, 10) }
    }),
    observe: ({ page, beforeCount }) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // cart given has 1 × Coffee; after removal count must drop to beforeCount - 1
        yield* assert.text(page.locator('#cart-count'), String(beforeCount - 1))
      })
  })
)
