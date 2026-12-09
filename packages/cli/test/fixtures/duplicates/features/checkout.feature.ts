import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'

class Api extends Context.Service<Api, string>()('api') {}

export const Cart = feature('Cart')

export const addToCart = requirement('I can add a product', Cart).pipe(
  executor(Api, { act: Api, observe: Effect.void }),
  meta({ outcome: 'fulfilled' })
)
