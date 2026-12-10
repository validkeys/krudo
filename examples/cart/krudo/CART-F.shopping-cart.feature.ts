import { Effect } from 'effect'
import { context, feature, given } from '@krudo/core'
import { createProduct, createUser } from './env.js'
import { Postgres } from './applications.js'

// ---------------------------------------------------------------------------
// Givens shared across all cart requirements
// ---------------------------------------------------------------------------

/** A signed-in shopper. */
export const shopper = given(
  Effect.gen(function* () {
    const user = yield* createUser('Sam')
    return { user }
  })
)

/** A shopper with a product available to add to their cart. */
export const cart = given(
  Effect.gen(function* () {
    const { user } = yield* shopper
    const product = yield* createProduct({ name: 'Coffee', price: 1250 })
    return { user, product }
  })
)

// ---------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------

/** Shopping cart feature. */
export const Cart = feature('Shopping cart', {
  code: 'CART-F.shopping-cart',
  namespace: 'CART',
  applications: [Postgres as any]
}).pipe(
  context('A shopper signs in and adds products to their cart. A product that is out of stock cannot be added.')
)
