import { Effect } from 'effect'
import { feature, given } from '@krudo/core'
import { createUser, createProduct } from './env.js'
import { App } from './executors/app.js'
import { type User, type Product } from '../src/index.js'

/** Partial removal: a cart with multiple items has a subset removed. */
export const PartialRemoval = feature('partial-removal')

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
