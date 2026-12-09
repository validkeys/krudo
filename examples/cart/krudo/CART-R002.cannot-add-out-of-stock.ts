import { Effect } from 'effect'
import { given, requirement } from '@krudo/core'
import { createProduct } from './env.js'
import { Cart, cart, shopper } from './CART-F001.shopping-cart.feature.js'

// ---------------------------------------------------------------------------
// Private given: an out-of-stock product for this requirement only
// ---------------------------------------------------------------------------

/** A shopper facing a product that is out of stock. */
export const outOfStock = given(
  Effect.gen(function* () {
    const { user } = yield* cart
    const product = yield* createProduct({ name: 'Decaf', price: 1100, inStock: false })
    return { user, product }
  })
)

/** I cannot add an out-of-stock product. */
export const cannotAddOutOfStock = requirement('I cannot add an out-of-stock product', Cart, shopper, cart, outOfStock)
