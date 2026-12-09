import { requirement } from '@krudo/core'
import { Cart, cart, shopper } from './CART-F001.shopping-cart.feature.js'

/** I can add a product to my shopping cart. */
export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper, cart)
