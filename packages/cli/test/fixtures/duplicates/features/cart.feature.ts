import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'

class Api extends Context.Service<Api, string>()('api') {}

const atApi = executor(Api, { act: Api, observe: Effect.void })

export const Cart = feature('Cart')
export const Wishlist = feature('Wishlist')

export const addToCart = requirement('I can add a product', Cart).pipe(atApi, meta({ outcome: 'fulfilled' }))

export const cannotAddOutOfStock = requirement('I cannot add an out-of-stock product', Cart).pipe(
  atApi,
  meta({ outcome: 'constrained' })
)
