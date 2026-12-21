import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { expect } from '@playwright/test'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { PartialRemoval, shopperWithTwo } from './CART-F.partial-removal.feature.js'

/**
 * A shopper who removes one of several items still sees the remaining items in
 * their cart.
 *
 * Goalpost:
 * - Domain: removeItem throws today. The act will fail.
 * - API: DELETE returns 404 today. The observe asserts removeStatus === 200 — fails
 *   until the route exists and the domain method works.
 * - Browser: the Remove button (data-testid="remove-<id>") does not exist today.
 *   The act fails at the click — that is the goalpost.
 */
export const partialRemovalKeepsRemaining = requirement(
  'A shopper who removes one of several items still sees the remaining items in their cart',
  PartialRemoval,
  shopperWithTwo
).pipe(
  meta({ code: 'CART-R.partial-removal-keeps-remaining', outcome: 'fulfilled' }),

  executor(App, {
    act: Effect.gen(function* () {
      const data = yield* shopperWithTwo
      // domain removeItem throws today — act drives the designed interaction; will fail here
      yield* (yield* App).as(data.user).removeItem(data.coffee.id)
      return yield* (yield* App).as(data.user).getCart
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const data = yield* shopperWithTwo
        yield* assert.equal(
          result.items.some((i: { productId: string }) => i.productId === data.coffee.id),
          false
        )
        yield* assert.equal(
          result.items.some((i: { productId: string }) => i.productId === data.tea.id),
          true
        )
        yield* assert.deepEqual(result, { userId: data.user.id, items: [{ productId: data.tea.id, quantity: 1 }] })
      })
  }),

  executor(Api, {
    act: Effect.gen(function* () {
      const data = yield* shopperWithTwo
      // Today DELETE /cart/items/<id> returns 404; act drives the designed interaction
      const removeRes = yield* (yield* Api).as(data.user).removeItem(data.coffee.id)
      const getRes = yield* (yield* Api).as(data.user).getCart
      return { removeStatus: removeRes.status, getRes, data }
    }),
    observe: ({ removeStatus, getRes, data }) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Design: DELETE returns 200; today it returns 404 — this is the goalpost
        yield* assert.equal(removeStatus, 200)
        yield* assert.equal(getRes.status, 200)
        const body = yield* getRes.json<{ userId: string; items: Array<{ productId: string; quantity: number }> }>()
        yield* assert.equal(
          body.items.some((i) => i.productId === data.coffee.id),
          false
        )
        yield* assert.equal(
          body.items.some((i) => i.productId === data.tea.id),
          true
        )
        yield* assert.deepEqual(body, { userId: data.user.id, items: [{ productId: data.tea.id, quantity: 1 }] })
      })
  }),

  // Browser: the Remove button (data-testid="remove-<id>") does not exist yet.
  // The act fails at the click — that is the goalpost.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const data = yield* shopperWithTwo
      const page = yield* web.as(data.user)
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // The Remove button does not exist yet — this click will time out.
      yield* Effect.promise(() => page.getByTestId(`remove-${data.coffee.id}`).click())
      return { page, coffeeId: data.coffee.id, teaId: data.tea.id }
    }),
    observe: ({ page, coffeeId, teaId }) =>
      Effect.gen(function* () {
        const removedItem = page.locator('li', { hasText: coffeeId })
        yield* Effect.promise(() => expect(removedItem).not.toBeVisible())
        const remainingItem = page.locator('li', { hasText: teaId })
        yield* Effect.promise(() => expect(remainingItem).toBeVisible())
        const { assert } = yield* Web
        // tea has quantity 1; after removing coffee (qty 2) the count should be 1
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
