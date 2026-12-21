import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { PartialRemoval, shopperWithTwo } from './CART-F.partial-removal.feature.js'

/** A shopper who removes one of several distinct products sees the header cart count decrease by one. */
export const partialRemovalCountDecreases = requirement(
  'A shopper who removes one of several distinct products sees the header cart count decrease by one',
  PartialRemoval,
  shopperWithTwo
).pipe(
  meta({ code: 'CART-R.partial-removal-count-decreases', outcome: 'constrained' }),

  // Browser: start with two distinct product lines, remove one; count must drop from 2 to 1.
  // The remove button does not exist yet — clicking it is the goalpost.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, coffee } = yield* shopperWithTwo
      const page = yield* web.as(user)
      // Navigate to cart — both items are already seeded by shopperWithTwo.
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // Remove coffee. The Remove button does not exist yet — this click is the goalpost.
      yield* Effect.promise(() =>
        page.locator(`li[data-product-id="${coffee.id}"]`).getByRole('button', { name: 'Remove' }).click()
      )
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After removing one of two distinct product lines the count must be 1.
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
