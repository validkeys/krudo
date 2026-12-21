import { Effect } from 'effect'
import { context, feature, given } from '@krudo/core'
import { createUser, createProduct } from './env.js'
import { App } from './executors/app.js'
import { Postgres } from './applications.js'
import { type User, type Product } from '../src/index.js'

/** Partial removal: a cart with multiple items has a subset removed. */
export const PartialRemoval = feature('partial-removal', {
  code: 'CART-F.partial-removal',
  namespace: 'CART',
  applications: [Postgres as any]
}).pipe(
  context(
    'A shopper has two or more distinct products in their cart and removes one of them, leaving the others intact.'
  )
)

/** A shopper with two distinct products in their cart. */
export const shopperWithTwo = given(
  Effect.gen(function* () {
    const app = yield* App
    const user: User = yield* createUser('shopperTwo')
    const coffee: Product = yield* createProduct({ name: 'Coffee2', price: 1250, inStock: true })
    const tea: Product = yield* createProduct({ name: 'Tea', price: 850, inStock: true })
    yield* app.as(user).addItem(coffee.id, 2)
    yield* app.as(user).addItem(tea.id, 1)
    return { user, coffee, tea }
  })
)
