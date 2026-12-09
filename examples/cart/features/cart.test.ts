import { Effect } from 'effect'
import { expect } from 'vitest'
import { executor } from '@krudo/core'
import { register } from '@krudo/vitest'
import { Api } from '../testing/executors/api.js'
import { App } from '../testing/executors/app.js'
import { apiEnv } from '../testing/env.js'
import {
  Cart,
  addToCart,
  cannotAddOutOfStock,
  cart,
  mustBeSignedIn,
  outOfStock
} from './cart.feature.js'

register(
  Cart,
  [
    addToCart.pipe(
      executor(App, {
        act: Effect.gen(function* () {
          const { user, product } = yield* cart
          return yield* (yield* App).as(user).addItem(product.id, 1)
        }),
        observe: (result) =>
          Effect.gen(function* () {
            const { user, product } = yield* cart
            expect(result).toEqual({ userId: user.id, items: [{ productId: product.id, quantity: 1 }] })
            expect(yield* (yield* App).as(user).getCart).toEqual(result)
          })
      }),
      executor(Api, {
        act: Effect.gen(function* () {
          const { user, product } = yield* cart
          return yield* (yield* Api).as(user).addItem(product.id, 1)
        }),
        observe: (res) =>
          Effect.gen(function* () {
            const { user, product } = yield* cart
            expect(res.status).toBe(201)
            expect(yield* res.json()).toEqual({
              userId: user.id,
              items: [{ productId: product.id, quantity: 1 }]
            })
            expect((yield* (yield* Api).as(user).getCart).status).toBe(200)
          })
      })
    ),

    cannotAddOutOfStock.pipe(
      executor(App, {
        act: Effect.gen(function* () {
          const { user, product } = yield* outOfStock
          return yield* Effect.flip((yield* App).as(user).addItem(product.id, 1))
        }),
        observe: (error) =>
          Effect.gen(function* () {
            const { user } = yield* outOfStock
            expect(error.reason).toBe('OUT_OF_STOCK')
            expect((yield* (yield* App).as(user).getCart).items).toEqual([])
          })
      }),
      executor(Api, {
        act: Effect.gen(function* () {
          const { user, product } = yield* outOfStock
          return yield* (yield* Api).as(user).addItem(product.id, 1)
        }),
        observe: (res) =>
          Effect.gen(function* () {
            expect(res.status).toBe(409)
            expect(yield* res.json<{ reason: string }>()).toMatchObject({ reason: 'OUT_OF_STOCK' })
          })
      })
    ),

    mustBeSignedIn.pipe(
      executor(Api, {
        act: Effect.gen(function* () {
          const { product } = yield* cart
          return yield* (yield* Api).anonymous.addItem(product.id, 1)
        }),
        observe: (res) =>
          Effect.gen(function* () {
            expect(res.status).toBe(401)
            expect(yield* res.json<{ reason: string }>()).toEqual({ reason: 'UNAUTHENTICATED' })
          })
      })
    )
  ],
  { executors: apiEnv }
)
