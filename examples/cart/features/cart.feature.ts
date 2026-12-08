import { Effect } from 'effect'
import { feature, given } from '@krudo/core'
import { createProduct, createUser } from '../testing/env.js'

export const shopper = given(
  Effect.gen(function* () {
    const user = yield* createUser('Sam')
    return { user }
  })
)

export const cart = given(
  Effect.gen(function* () {
    const { user } = yield* shopper
    const product = yield* createProduct({ name: 'Coffee', price: 1250 })
    return { user, product }
  })
)

export const outOfStock = given(
  Effect.gen(function* () {
    const { user } = yield* cart
    const product = yield* createProduct({ name: 'Decaf', price: 1100, inStock: false })
    return { user, product }
  })
)

export const addToCart = feature('I can add a product to my shopping cart', shopper, cart)

export const cannotAddOutOfStock = feature('I cannot add an out-of-stock product', shopper, cart, outOfStock)

export const mustBeSignedIn = feature('I must be signed in to add a product', shopper, cart)
