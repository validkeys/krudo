import { Effect } from 'effect'
import { feature, given } from '@krudo/core'
import { createProduct, createUser } from './env.js'

/**
 * Header count feature: the #cart-count element in the page header shows
 * the number of distinct product lines in the shopper's cart.
 *
 * The #cart-count element currently counts total quantity across all items.
 * These claims prove it must count distinct product lines instead.
 */
export const HeaderCount = feature('Header count', 'CART-F.header-count')

/**
 * A signed-in shopper with an empty cart (no items added).
 * Seeded once; both act and observe yield this given.
 */
export const emptyCartShopper = given(
  Effect.gen(function* () {
    const user = yield* createUser('EmptyCartShopper')
    return { user }
  })
)

/**
 * A signed-in shopper with two distinct products available — coffee and tea.
 * Both factory calls live here, never inline in act or observe.
 */
export const twoProducts = given(
  Effect.gen(function* () {
    const user = yield* createUser('TwoProductShopper')
    const coffee = yield* createProduct({ name: 'Coffee', price: 1250, inStock: true })
    const tea = yield* createProduct({ name: 'Tea', price: 900, inStock: true })
    return { user, coffee, tea }
  })
)
