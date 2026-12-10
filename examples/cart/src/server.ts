/**
 * Standalone development server for the cart example.
 *
 * Runs the full cart HTTP API on a fixed port (default 3000) with a
 * persistent Postgres schema — no per-run schema creation or teardown.
 * Idempotently migrates on start, seeds demo data if the users table is
 * empty, then stays up until Ctrl-C.
 *
 * Usage (requires tsx):
 *   pnpm --filter @krudo/example-cart dev
 *
 * Or directly:
 *   KRUDO_DATABASE_URL=postgres://... node --import tsx/esm src/server.ts
 *   PORT=4000 node --import tsx/esm src/server.ts
 *
 * Quick smoke test once running:
 *   # List products (HTML)
 *   curl http://localhost:3000/
 *
 *   # Sign in and save session cookie
 *   curl -c /tmp/jar -s -X POST http://localhost:3000/session \
 *        -H 'content-type: application/json' -d '{"name":"Alice"}'
 *
 *   # View cart (empty)
 *   curl -b /tmp/jar http://localhost:3000/cart
 *
 *   # Add Coffee to cart (replace <id> with the product ID logged on start)
 *   curl -b /tmp/jar -s -X POST http://localhost:3000/cart/items \
 *        -H 'content-type: application/json' \
 *        -d '{"productId":"<coffee-id>","quantity":2}'
 *
 *   # View cart again
 *   curl -b /tmp/jar http://localhost:3000/cart
 */

import { Effect, Layer } from 'effect'
import { Client } from 'pg'
import { Db } from './db.js'
import { CartsLive, Products, ProductsLive, SessionsLive, Users, UsersLive } from './domain.js'
import { Server, serverLiveOnPort } from './http.js'

// ---------------------------------------------------------------------------
// Stable-schema database — no random schema, no drop on exit
// ---------------------------------------------------------------------------

const databaseUrl = process.env.KRUDO_DATABASE_URL ?? 'postgres://127.0.0.1:5432/krudo_example'

const migrations = `
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE IF NOT EXISTS products (
  id text PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  price_cents integer NOT NULL,
  in_stock boolean NOT NULL
);
CREATE TABLE IF NOT EXISTS carts (
  user_id text PRIMARY KEY REFERENCES users (id)
);
CREATE TABLE IF NOT EXISTS cart_items (
  cart_user_id text NOT NULL REFERENCES carts (user_id),
  product_id text NOT NULL REFERENCES products (id),
  quantity integer NOT NULL,
  PRIMARY KEY (cart_user_id, product_id)
);
CREATE TABLE IF NOT EXISTS sessions (
  token text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
`

/**
 * Persistent database layer for the dev server. Uses the default `public`
 * schema, runs idempotent IF NOT EXISTS migrations, and never drops data.
 */
export const DbDevLive: Layer.Layer<Db> = Layer.unwrap(
  Effect.gen(function* () {
    const client = new Client({ connectionString: databaseUrl })
    yield* Effect.promise(() => client.connect())
    yield* Effect.addFinalizer(() => Effect.promise(() => client.end()))
    yield* Effect.promise(() => client.query(migrations))
    return Layer.succeed(Db, {
      query: (text, values) => client.query(text, values as unknown[] | undefined)
    })
  })
)

// ---------------------------------------------------------------------------
// Demo seed — once-only when users table is empty
// ---------------------------------------------------------------------------

/** Seeds demo users and products if the database has no users yet. */
const seed = Effect.gen(function* () {
  const db = yield* Db
  const { rows } = yield* Effect.promise(() => db.query('SELECT 1 FROM users LIMIT 1'))
  if (rows.length > 0) return

  const users = yield* Users
  const products = yield* Products

  const alice = yield* users.create('Alice')
  const bob = yield* users.create('Bob')
  const coffee = yield* products.create({ name: 'Coffee', price: 1250, inStock: true })
  const tea = yield* products.create({ name: 'Tea', price: 850, inStock: true })
  yield* products.create({ name: 'Unicorn Dust', price: 9999, inStock: false })

  console.log(`  seeded users   : Alice (${alice.id}), Bob (${bob.id})`)
  console.log(`  seeded products: Coffee (${coffee.id}), Tea (${tea.id}), Unicorn Dust (out of stock)`)
})

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT ?? '3000')

const main = Effect.gen(function* () {
  yield* seed

  const { origin } = yield* Server

  console.log(`\ncart dev server ready → ${origin}\n`)
  console.log('  Sign in:    POST /session         {"name":"Alice"}')
  console.log('  View cart:  GET  /cart')
  console.log('  Add item:   POST /cart/items       {"productId":"<id>","quantity":1}')
  console.log('  Products:   GET  /                 (HTML)\n')
  console.log('Press Ctrl-C to stop.\n')

  yield* Effect.never
})

const appLayer = serverLiveOnPort(PORT).pipe(
  Layer.provideMerge(
    Layer.mergeAll(CartsLive, ProductsLive, SessionsLive, UsersLive).pipe(Layer.provideMerge(DbDevLive))
  )
)

Effect.runPromise(Effect.scoped(main.pipe(Effect.provide(appLayer)))).catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
