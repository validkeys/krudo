import { Context, Effect, Layer, Random } from 'effect'
import { Client, type QueryResult } from 'pg'

export interface DbRow {
  readonly [column: string]: unknown
}

export interface DbService {
  readonly query: <T extends DbRow = DbRow>(text: string, values?: ReadonlyArray<unknown>) => Promise<QueryResult<T>>
}

/** The database for the current registration: one connection, one schema. */
export class Db extends Context.Service<Db, DbService>()('db') {}

/** The first line of a statement, as an error names it: the statement's shape, never a value (values travel as parameters). */
const headOf = (text: string): string => (text.trim().split('\n')[0] ?? '').slice(0, 80)

const databaseUrl = process.env.KRUDO_DATABASE_URL ?? 'postgres://127.0.0.1:5432/krudo_example'

const migrations = `
CREATE TABLE users (
  id text PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE products (
  id text PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  price_cents integer NOT NULL,
  in_stock boolean NOT NULL
);
CREATE TABLE carts (
  user_id text PRIMARY KEY REFERENCES users (id)
);
CREATE TABLE cart_items (
  cart_user_id text NOT NULL REFERENCES carts (user_id),
  product_id text NOT NULL REFERENCES products (id),
  quantity integer NOT NULL,
  PRIMARY KEY (cart_user_id, product_id)
);
CREATE TABLE sessions (
  token text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
`

/**
 * A database for one registration. It creates its own schema, points the
 * connection at it, and drops it when the scope closes.
 */
export const DbLive = Layer.unwrap(
  Effect.gen(function* () {
    const client = new Client({ connectionString: databaseUrl, keepAlive: true })
    yield* Effect.promise(() => client.connect())
    // An abrupt disconnect is surfaced through the query that was in flight,
    // not as an unhandled error event that kills the runner process.
    client.on('error', () => {})
    yield* Effect.addFinalizer(() => Effect.promise(() => client.end()))
    const schema = `krudo_${(yield* Random.nextIntBetween(0, 1_000_000)).toString(36)}_${Date.now().toString(36)}`
    const run = (text: string) => Effect.promise(() => client.query(text))
    yield* run(`CREATE SCHEMA ${schema}`)
    yield* Effect.addFinalizer(() => Effect.promise(() => client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)))
    yield* run(`SET search_path TO ${schema}`)
    yield* run(migrations)
    return Layer.succeed(Db, {
      query: (text, values) =>
        client.query(text, values as unknown[] | undefined).catch((error: unknown) => {
          // pg keeps no statement on a failed query, and it replaces the error's
          // stack with one frame: without the statement, "Connection terminated"
          // does not say which query the connection ended under.
          if (error instanceof Error) error.message = `${error.message} — while running: ${headOf(text)}`
          throw error
        })
    })
  })
)
