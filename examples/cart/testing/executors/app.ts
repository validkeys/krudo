import { Context, Effect, Layer } from 'effect'
import { Db } from '../../src/db.js'
import { type Cart, type CartError, Carts, type User } from '../../src/domain.js'

/** The cart as the domain services return it, with the error they fail with. */
export interface DomainClient {
  readonly addItem: (productId: string, quantity: number) => Effect.Effect<Cart, CartError, Db>
  readonly getCart: Effect.Effect<Cart, never, Db>
}

/** Drives the cart through its own services as one signed-in user. */
export interface DomainHandle {
  readonly as: (user: User) => DomainClient
}

/** The `domain` executor: the cart's services, in process. */
export class App extends Context.Service<App, DomainHandle>()('domain') {}

/** Provides `App`. Needs `Carts`. */
export const AppLive = Layer.effect(
  App,
  Effect.map(Carts, (carts): DomainHandle => ({
    as: (user) => ({
      addItem: (productId, quantity) => carts.addItem(user.id, productId, quantity),
      getCart: carts.getCart(user.id)
    })
  }))
)
