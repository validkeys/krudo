import { Effect } from 'effect'
import { context, feature, given } from '@krudo/core'
import { createProduct, createUser } from './env.js'

// ---------------------------------------------------------------------------
// Feature: Cart summary
// ---------------------------------------------------------------------------
// A shopper viewing their cart sees a subtotal, a tax figure (20% of subtotal
// rounded), and a total (subtotal + tax). The GET /cart API deliberately omits
// these figures; they appear only on the HTML page and in mutation responses.
// ---------------------------------------------------------------------------

/** Cart summary feature. */
export const CartSummary = feature('Cart summary', {
  code: 'CART-F.cart-summary',
  namespace: 'CART'
}).pipe(context('A shopper views their cart and sees a computed subtotal, 20% tax, and total.'))

// ---------------------------------------------------------------------------
// Shared givens
// ---------------------------------------------------------------------------

/** A signed-in shopper. */
export const shopper = given(
  Effect.gen(function* () {
    const user = yield* createUser('SummaryUser')
    return { user }
  })
)

/**
 * A shopper plus a product already seeded (Coffee at 1250, qty 1).
 * NOTE: this given does NOT add the item to the cart — act must do that.
 * The given only seeds the user and product rows.
 */
export const cart = given(
  Effect.gen(function* () {
    const { user } = yield* shopper
    const product = yield* createProduct({ name: 'Coffee', price: 1250, inStock: true })
    return { user, product }
  })
)
