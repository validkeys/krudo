import { Context, Effect, Layer } from 'effect'
import { Db } from '../../src/db.js'
import { Sessions, type User } from '../../src/domain.js'
import { Server, SESSION_COOKIE } from '../../src/http.js'
import { type ValueAssert, valueAssert } from './app.js'

// ---------------------------------------------------------------------------
// Api executor
// ---------------------------------------------------------------------------

/** What the cart API answers: a status, and the body parsed on demand. */
export interface ApiResponse {
  readonly status: number
  readonly json: <A = unknown>() => Effect.Effect<A>
}

/** The calls a client can make against the cart API. */
export interface ApiClient {
  readonly addItem: (productId: string, quantity: number) => Effect.Effect<ApiResponse, never, Db>
  readonly getCart: Effect.Effect<ApiResponse, never, Db>
  readonly removeItem: (productId: string) => Effect.Effect<ApiResponse, never, Db>
  readonly updateQuantity: (productId: string, quantity: number) => Effect.Effect<ApiResponse, never, Db>
}

/** Drives the cart over HTTP, as a user with a session cookie or anonymously. */
export interface ApiHandle {
  readonly origin: string
  readonly as: (user: User) => ApiClient
  readonly anonymous: ApiClient
  readonly assert: ValueAssert
}

/** The `api` executor: the cart over HTTP. */
export class Api extends Context.Service<Api, ApiHandle>()('api') {}

/** Provides `Api`. Needs `Server` and `Sessions`. */
export const ApiLive = Layer.effect(
  Api,
  Effect.gen(function* () {
    const { origin } = yield* Server
    const sessions = yield* Sessions
    const call = (cookie: string | null, method: 'DELETE' | 'GET' | 'PATCH' | 'POST', path: string, body?: unknown) =>
      Effect.promise(async () => {
        const headers: Record<string, string> = {}
        if (cookie !== null) headers.cookie = cookie
        if (body !== undefined) headers['content-type'] = 'application/json'
        const response = await fetch(`${origin}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        })
        return {
          status: response.status,
          json: <A = unknown>() => Effect.promise(() => response.json() as Promise<A>)
        }
      })
    const signedIn = (token: string): ApiClient => ({
      addItem: (productId, quantity) =>
        call(`${SESSION_COOKIE}=${token}`, 'POST', '/cart/items', { productId, quantity }),
      getCart: call(`${SESSION_COOKIE}=${token}`, 'GET', '/cart'),
      removeItem: (productId) => call(`${SESSION_COOKIE}=${token}`, 'DELETE', `/cart/items/${productId}`),
      updateQuantity: (productId, quantity) =>
        call(`${SESSION_COOKIE}=${token}`, 'PATCH', `/cart/items/${productId}`, { quantity })
    })
    return {
      origin,
      as: (user) => ({
        addItem: (productId, quantity) =>
          Effect.flatMap(sessions.create(user.id), (s) => signedIn(s.token).addItem(productId, quantity)),
        getCart: Effect.flatMap(sessions.create(user.id), (s) => signedIn(s.token).getCart),
        removeItem: (productId) =>
          Effect.flatMap(sessions.create(user.id), (s) => signedIn(s.token).removeItem(productId)),
        updateQuantity: (productId, quantity) =>
          Effect.flatMap(sessions.create(user.id), (s) => signedIn(s.token).updateQuantity(productId, quantity))
      }),
      anonymous: {
        addItem: (productId, quantity) => call(null, 'POST', '/cart/items', { productId, quantity }),
        getCart: call(null, 'GET', '/cart'),
        removeItem: (productId) => call(null, 'DELETE', `/cart/items/${productId}`),
        updateQuantity: (productId, quantity) => call(null, 'PATCH', `/cart/items/${productId}`, { quantity })
      },
      assert: valueAssert
    }
  })
)
