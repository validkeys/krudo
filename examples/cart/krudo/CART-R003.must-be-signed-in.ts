import { requirement } from '@krudo/core'
import { Cart, cart, shopper } from './CART-F001.shopping-cart.feature.js'

/** I must be signed in to add a product. */
export const mustBeSignedIn = requirement('I must be signed in to add a product', Cart, shopper, cart)
