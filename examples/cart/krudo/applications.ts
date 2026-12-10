import { Effect, Layer } from 'effect'
import { application } from '@krudo/core'

/**
 * Postgres application. Started once per test run; provides KRUDO_DATABASE_URL
 * to child runner processes via the env mapping in krudo.config.ts.
 *
 * In development, Postgres is assumed to be running (see CONTRIBUTING.md).
 * This layer captures the connection string from env or falls back to default.
 */
export class Postgres extends application('postgres')<{ readonly connectionString: string }>() {
  /**
   * Starts Postgres once per run. Reads connection details from KRUDO_DATABASE_URL
   * if already set (e.g. CI provides a pre-started instance), otherwise uses DbLive defaults.
   */
  static readonly Live: Layer.Layer<Postgres, never, never> = Layer.effect(
    Postgres,
    Effect.acquireRelease(
      Effect.sync(() => {
        // In development, Postgres is assumed to be running (see CONTRIBUTING.md).
        // This just captures the connection string from env or falls back to default.
        const connectionString =
          process.env.KRUDO_DATABASE_URL ?? 'postgres://127.0.0.1:5432/krudo_example'
        return { connectionString }
      }),
      () => Effect.void // No teardown needed for an external Postgres instance.
    )
  )
}
