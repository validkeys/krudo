import { Effect } from 'effect'
import { feature, given, requirement } from '@krudo/core'

export const shopper = given(Effect.succeed({ user: 'Sam' }))

export const Cart = feature('Shopping cart')

export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper)

export const cannotAddOutOfStock = requirement('I cannot add an out-of-stock product', Cart, shopper)
