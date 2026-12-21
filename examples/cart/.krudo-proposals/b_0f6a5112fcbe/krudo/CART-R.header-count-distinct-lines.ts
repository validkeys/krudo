import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { HeaderCount, twoProducts } from './CART-F.header-count.feature.js'

/**
 * A shopper with two or more distinct product lines in their cart sees the
 * header count reflect the number of lines, not the total quantity of all units.
 *
 * This is the core correctness invariant for the new counting logic.
 *
 * Today #cart-count counts total quantity. With Coffee × 3 and Tea × 1 the
 * total is 4 — asserting '2' fails today. That is the goalpost: once the
 * feature counts distinct lines the element must show '2'.
 */
export const headerCountDistinctLines = requirement(
  'A shopper with two or more distinct product lines in their cart sees the header count reflect the number of lines, not the total quantity of all units',
  HeaderCount,
  twoProducts
).pipe(
  meta({ code: 'CART-R.header-count-distinct-lines', outcome: 'constrained' }),

  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, coffee, tea } = yield* twoProducts
      const page = yield* web.as(user)
      // Add coffee three times — quantity 3, still one distinct line.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${coffee.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      // Add tea once — a second distinct product line, quantity 1.
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${tea.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // Total quantity is 4 (Coffee × 3 + Tea × 1).
        // Today shows '4' — asserting '2' fails until the counting logic
        // is changed to reflect distinct product lines.
        yield* assert.text(page.locator('#cart-count'), '2')
      })
  })
)
