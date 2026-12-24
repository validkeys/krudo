import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { expect } from '@playwright/test'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { addProductToCart, navigateToCart } from './helpers/browser.js'

/** A shopper can remove an item from their cart via the browser. */
export const removeFromCartBrowser = requirement(
  'A shopper can remove an item from their cart via the browser',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-from-cart-browser', outcome: 'fulfilled' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* addProductToCart(page, web, product)
      yield* navigateToCart(page, web)
      // The Remove button (data-testid="remove-<productId>") does not exist yet.
      // Clicking it fails — that is the goalpost.
      yield* Effect.promise(() => page.getByTestId(`remove-${product.id}`).click())
      yield* Effect.promise(() => page.waitForURL(`${web.origin}/cart`))
      return { page, productId: product.id }
    }),
    observe: ({ page, productId }) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        yield* assert.url(page, /\/cart$/)
        const item = page.locator('li', { hasText: productId })
        yield* Effect.promise(() => expect(item).not.toBeVisible())
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
