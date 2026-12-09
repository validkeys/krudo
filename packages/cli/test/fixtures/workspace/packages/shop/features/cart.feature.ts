import { Effect } from 'effect'
import { feature, given } from '@krudo/core'

export const shopper = given(Effect.succeed({ user: 'Sam' }))

export const addToCart = feature('I can add a product to my shopping cart', shopper)

export const cannotAddOutOfStock = feature('I cannot add an out-of-stock product', shopper)
