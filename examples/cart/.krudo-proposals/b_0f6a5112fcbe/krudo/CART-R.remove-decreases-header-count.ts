import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { HeaderCount, twoProducts } from './CART-F.header-count.feature.js'

/**
 * A shopper who removes an item sees the header count decrease by one.
 *
 * The remove button (data-testid="remove-<productId>") does not exist yet —
 * clicking it will fail. That failure is the goalpost.
 * When the button is added the count must drop from 2 to 1.
 */
export const removeDecreasesHeaderCount = requirement(
  'A shopper who removes an item sees the header count decrease by one',
  HeaderCount,
  twoProducts
).pipe(
  meta({ code: 'CART-R.remove-decreases-header-count', outcome: 'constrained' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, coffee, tea } = yield* twoProducts
      const page = yield* web.as(user)
      // Add coffee.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${coffee.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Add tea — a second distinct product line.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${tea.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Navigate to cart and remove coffee.
      // The remove button (data-testid="remove-<id>") does not exist yet —
      // this click is the goalpost.
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      yield* Effect.promise(() => page.locator(`[data-testid="remove-${coffee.id}"]`).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After removing one of two distinct product lines the count must be 1.
        // The remove button does not exist yet — act fails before observe runs.
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
