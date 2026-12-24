import { Effect, Layer } from 'effect'
import { expect, it } from '@effect/vitest'
import type { QueryResult } from 'pg'
import {
  CartsLive,
  Db,
  DbLive,
  type DbRow,
  type DbService,
  ProductsLive,
  Server,
  ServerLive,
  SessionsLive,
  UsersLive
} from '../src/index.js'

// ---------------------------------------------------------------------------
// What happens when a test ends: the cart's server stops, then its database
// closes. These are tests of the example's own code, not claims.
// ---------------------------------------------------------------------------

/** A promise the test settles when it chooses to. */
const deferred = <A>(): { readonly promise: Promise<A>; readonly resolve: (value: A) => void } => {
  let resolve: (value: A) => void = () => {}
  const promise = new Promise<A>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const noRows: QueryResult<DbRow> = { rows: [], rowCount: 0, command: '', oid: 0, fields: [] }

it.live('the server waits for a request it is still answering, so the database closes after it', () =>
  Effect.gen(function* () {
    const asked = deferred<void>()
    const answer = deferred<QueryResult<DbRow>>()
    // The shape of a request that is still being answered when the scope closes.
    const holding: DbService = {
      query: <T extends DbRow>() => {
        asked.resolve()
        return answer.promise as Promise<QueryResult<T>>
      }
    }
    const services = Layer.mergeAll(UsersLive, ProductsLive, CartsLive, SessionsLive).pipe(
      Layer.provideMerge(Layer.succeed(Db, holding))
    )
    let closed = false
    const closing = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* Server
          void fetch(`${server.origin}/products/coffee`).catch(() => {})
          yield* Effect.promise(() => asked.promise)
        }).pipe(Effect.provide(ServerLive.pipe(Layer.provideMerge(services))))
      )
    ).then(() => {
      closed = true
    })
    // krudo-wait: the release runs on real timers; without a pause the test could not tell a release that waits from one that does not
    yield* Effect.sleep(50)
    expect(closed).toBe(false)
    answer.resolve(noRows)
    yield* Effect.promise(() => closing)
    expect(closed).toBe(true)
  })
)

it.effect('a failed query names the statement it was running', () =>
  Effect.gen(function* () {
    const db = yield* Db
    const error = yield* Effect.promise(() =>
      db.query('1 / 0').then(
        () => null,
        (e: unknown) => e
      )
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('while running: 1 / 0')
  }).pipe(Effect.provide(DbLive))
)
