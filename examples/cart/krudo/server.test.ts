import { connect, type Socket } from 'node:net'
import { Effect, Layer } from 'effect'
import { expect, it } from '@effect/vitest'
import type { QueryResult } from 'pg'
import {
  CartsLive,
  Db,
  type DbRow,
  type DbService,
  ProductsLive,
  Server,
  ServerLive,
  SessionsLive,
  UsersLive
} from '../src/index.js'

// ---------------------------------------------------------------------------
// Tests of the example's own code, not claims: what the server does when its
// scope closes. The database is held still here, as `krudo/AGENTS.md` allows
// for these tests, because the waiting itself is what is tested.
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

/**
 * A database whose queries wait for the test: `asked[n]` settles when the
 * n-th query arrives, and that query is answered when `answers[n]` is. It is
 * the shape of requests still being answered when the scope closes.
 */
const held = (queries: number) => {
  const asked = Array.from({ length: queries }, () => deferred<void>())
  const answers = Array.from({ length: queries }, () => deferred<QueryResult<DbRow>>())
  let arrived = 0
  const db: DbService = {
    query: <T extends DbRow>() => {
      const n = Math.min(arrived++, queries - 1)
      asked[n]!.resolve()
      return answers[n]!.promise as Promise<QueryResult<T>>
    }
  }
  return { db, asked, answers }
}

/**
 * The cart's server over a database, in a scope of its own. `stop` closes
 * the scope, `settled` tells when it has, and `closed` says whether.
 */
const serving = (db: DbService) => {
  const services = Layer.mergeAll(UsersLive, ProductsLive, CartsLive, SessionsLive).pipe(
    Layer.provideMerge(Layer.succeed(Db, db))
  )
  const stop = deferred<void>()
  const listening = deferred<void>()
  let origin = ''
  let closed = false
  const settled = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Server
        origin = server.origin
        listening.resolve()
        yield* Effect.promise(() => stop.promise)
      }).pipe(Effect.provide(ServerLive.pipe(Layer.provideMerge(services))))
    )
  ).then(() => {
    closed = true
  })
  return {
    listening: listening.promise,
    origin: () => origin,
    stop: () => stop.resolve(),
    settled: () => settled,
    closed: () => closed
  }
}

/**
 * Settles once the server takes no new connection, which is the moment its
 * release has begun. Each attempt takes a turn of the event loop, so this
 * does not spin. `/login` asks nothing of the database.
 */
const refused = (origin: string, attempts = 500): Promise<void> =>
  new Promise((resolve, reject) => {
    const attempt = (left: number): void => {
      if (left === 0) {
        reject(new Error('the server still takes connections'))
        return
      }
      void fetch(`${origin}/login`).then(
        (response) => {
          void response.body?.cancel()
          attempt(left - 1)
        },
        () => resolve()
      )
    }
    attempt(attempts)
  })

/** Sends two requests on one connection, the second behind the first, and leaves the connection to the server. `sent` is everything the server sends back. */
const piped = (origin: string, first: string, second: string): Promise<{ readonly sent: () => string }> =>
  new Promise((resolve) => {
    const socket: Socket = connect(Number(new URL(origin).port), '127.0.0.1')
    let sent = ''
    socket.on('error', () => {})
    socket.on('data', (chunk: Buffer) => {
      sent += chunk.toString()
    })
    socket.on('connect', () => {
      socket.write(`GET ${first} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nGET ${second} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`)
      resolve({ sent: () => sent })
    })
  })

/** Sends a POST with a cookie and leaves its body incomplete: `leave` is the client going away. */
const started = (origin: string, path: string, cookie: string): Promise<{ readonly leave: () => void }> =>
  new Promise((resolve, reject) => {
    const socket = connect(Number(new URL(origin).port), '127.0.0.1')
    socket.on('error', reject)
    socket.on('connect', () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookie}\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"name":`
      )
      resolve({ leave: () => socket.end() })
    })
  })

it.live('the server waits for a request it is still answering before its scope closes', () =>
  Effect.gen(function* () {
    const one = held(1)
    const cart = serving(one.db)
    yield* Effect.promise(() => cart.listening)
    void fetch(`${cart.origin()}/products/coffee`).catch(() => {})
    yield* Effect.promise(() => one.asked[0]!.promise)
    cart.stop()
    // The release has begun: it takes no new connection, and still it has not finished.
    yield* Effect.promise(() => refused(cart.origin()))
    expect(cart.closed()).toBe(false)
    one.answers[0]!.resolve(noRows)
    yield* Effect.promise(() => cart.settled())
    expect(cart.closed()).toBe(true)
  })
)

it.live(
  'requests the server has taken are all waited for, and what it sends while stopping is the last on their connection',
  () =>
    Effect.gen(function* () {
      const two = held(2)
      const cart = serving(two.db)
      yield* Effect.promise(() => cart.listening)
      const wire = yield* Effect.promise(() => piped(cart.origin(), '/products/coffee', '/products/tea'))
      yield* Effect.promise(() => two.asked[0]!.promise)
      cart.stop()
      yield* Effect.promise(() => refused(cart.origin()))
      two.answers[0]!.resolve(noRows)
      yield* Effect.promise(() => two.asked[1]!.promise)
      // krudo-wait: a release that cut the second request off would finish in the next turns; the test must let it try
      yield* Effect.sleep(20)
      expect(cart.closed()).toBe(false)
      two.answers[1]!.resolve(noRows)
      yield* Effect.promise(() => cart.settled())
      expect(cart.closed()).toBe(true)
      // The responses went out after the server began stopping: each one closes its connection.
      expect(wire.sent()).toMatch(/connection: close/i)
    })
)

it.live(
  'a client that goes away before its request is complete is no failure, and does not keep the server from stopping',
  () =>
    Effect.gen(function* () {
      const one = held(1)
      const cart = serving(one.db)
      yield* Effect.promise(() => cart.listening)
      // A signed-in shopper starts adding an item: the server has looked the session up, and is reading the body.
      const shopper = yield* Effect.promise(() => started(cart.origin(), '/cart/items', 'krudo_session=t'))
      yield* Effect.promise(() => one.asked[0]!.promise)
      one.answers[0]!.resolve({ ...noRows, rows: [{ id: 'u1', name: 'Kay' }], rowCount: 1 })
      shopper.leave()
      cart.stop()
      yield* Effect.promise(() => cart.settled())
      expect(cart.closed()).toBe(true)
    })
)
