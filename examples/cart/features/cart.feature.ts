import { Effect } from 'effect'
import { feature, given, requirement } from '@krudo/core'
import { createProduct, createUser } from '../testing/env.js'

// ---------------------------------------------------------------------------
// Givens
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------

export const Cart = feature('Shopping cart')

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper, cart)

export const cannotAddOutOfStock = requirement('I cannot add an out-of-stock product', Cart, shopper, cart, outOfStock)

export const mustBeSignedIn = requirement('I must be signed in to add a product', Cart, shopper, cart)
