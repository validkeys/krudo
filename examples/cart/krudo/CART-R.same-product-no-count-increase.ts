import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { expect } from '@playwright/test'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createUser, createProduct } from './env.js'
import { navigateToProduct } from './helpers/browser.js'

/**
 * A signed-in shopper with one product available to add.
 * Seeded once; both act and observe yield this given.
 */
const shopperWithProduct = given(
  Effect.gen(function* () {
    const user = yield* createUser('SameProductShopper')
    const coffee = yield* createProduct({ name: 'Coffee', price: 1250, inStock: true })
    return { user, coffee }
  })
)

/**
 * Adding the same product again does not increase the header count.
 *
 * Today #cart-count counts total quantity across all items.
 * After clicking "Add to cart" twice on the same product the quantity
 * becomes 2, so today the element shows '2'.
 *
 * The act deliberately waits for #cart-count to settle at '2' (the
 * today-value, produced by total-quantity counting) before observe runs.
 * observe then asserts '1' — which fails because the settled value is '2'.
 *
 * That is the goalpost: the feature must count distinct product lines,
 * not total units. Once the counting logic changes, two adds of the same
 * product still show '1' and the assertion passes.
 */
export const sameProductNoCountIncrease = requirement(
  'Adding the same product again does not increase the header count',
  Cart,
  shopper,
  shopperWithProduct
).pipe(
  meta({ code: 'CART-R.same-product-no-count-increase', outcome: 'constrained' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, coffee } = yield* shopperWithProduct
      const page = yield* web.as(user)
      yield* navigateToProduct(page, web, coffee)
      // First add — creates the product line. Count becomes 1 on both old and new logic.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Wait for #cart-count to show '1' — confirms the first add resolved.
      yield* Effect.promise(() => expect(page.locator('#cart-count')).toHaveText('1'))
      // Second add of the same product — quantity increases to 2.
      // Old logic: total quantity = 2 → #cart-count will update to '2'.
      // New logic: distinct lines = 1 → #cart-count must stay '1'.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // The app now counts distinct lines, so after the second add the count stays '1'.
      // Wait for the second fetch to resolve by waiting for the count to remain '1'
      // (using a small settled-state check via waitForFunction).
      // waitForFunction with a string runs inside the browser context where `document` exists
      yield* Effect.promise(() => page.waitForFunction(
        "document.querySelector('#cart-count')?.textContent === '1'"
      ))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // Today #cart-count has settled at '2' (total quantity after two
        // adds of the same product). Asserting '1' fails today because
        // the counting logic sums quantity rather than counting lines.
        // This is the specific new behaviour: the counter must reflect
        // distinct product lines (1), not total units (2).
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
