import { assert as chaiAssert } from '@effect/vitest'
import { Context, Effect, Layer } from 'effect'
import { Db } from '../../src/db.js'
import { type Cart, type CartError, Carts, type User } from '../../src/domain.js'

// ---------------------------------------------------------------------------
// Assertion interface (defined here, not in @krudo/core)
// ---------------------------------------------------------------------------

/** Value assertions backed by chai, exposed on executor handles. */
export interface ValueAssert {
  /** `assert.equal` — strict equality. */
  readonly equal: (actual: unknown, expected: unknown) => Effect.Effect<void>
  /** `assert.deepEqual` — deep equality. */
  readonly deepEqual: (actual: unknown, expected: unknown) => Effect.Effect<void>
  /** `assert.deepInclude` — actual deeply contains the expected subset. */
  readonly deepInclude: (actual: unknown, subset: unknown) => Effect.Effect<void>
}

/** The assert implementation, backed by chai via `@effect/vitest`. */
export const valueAssert: ValueAssert = {
  equal: (actual, expected) => Effect.sync(() => chaiAssert.strictEqual(actual, expected)),
  deepEqual: (actual, expected) => Effect.sync(() => chaiAssert.deepEqual(actual, expected)),
  deepInclude: (actual, subset) => Effect.sync(() => chaiAssert.deepInclude(actual as object, subset as object))
}

// ---------------------------------------------------------------------------
// App executor
// ---------------------------------------------------------------------------

/** The cart as the domain services return it, with the error they fail with. */
export interface DomainClient {
  readonly addItem: (productId: string, quantity: number) => Effect.Effect<Cart, CartError, Db>
  readonly getCart: Effect.Effect<Cart, never, Db>
  readonly removeItem: (productId: string) => Effect.Effect<Cart, CartError, Db>
  readonly updateQuantity: (productId: string, quantity: number) => Effect.Effect<Cart, CartError, Db>
}

/** Drives the cart through its own services as one signed-in user. */
export interface DomainHandle {
  readonly as: (user: User) => DomainClient
  readonly assert: ValueAssert
}

/** The `domain` executor: the cart's services, in process. */
export class App extends Context.Service<App, DomainHandle>()('domain') {}

/** Provides `App`. Needs `Carts`. */
export const AppLive = Layer.effect(
  App,
  Effect.map(Carts, (carts): DomainHandle => ({
    as: (user) => ({
      addItem: (productId, quantity) => carts.addItem(user.id, productId, quantity),
      getCart: carts.getCart(user.id),
      removeItem: (productId) => carts.removeItem(user.id, productId),
      updateQuantity: (productId, quantity) => carts.updateQuantity(user.id, productId, quantity)
    }),
    assert: valueAssert
  }))
)
