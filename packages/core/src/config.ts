import type { Context, Layer } from 'effect'

// ---------------------------------------------------------------------------
// krudo.config.ts shape
// ---------------------------------------------------------------------------

/** One runner binding: which runner owns which executor tags and what layer provides them. */
export interface RunnerBinding {
  /**
   * The runner that will execute these registrations.
   * `'vitest'` or `'playwright'` today; extensible for future runners.
   */
  readonly runner: 'vitest' | 'playwright'
  /**
   * The executor tags whose registrations this runner owns.
   * When a requirement is registered under one of these tags, it runs via this runner.
   */
  readonly tags: ReadonlyArray<Context.Key<any, any>>
  /**
   * The layer graph that provides the executor handles listed in `tags`.
   * Passed as the `executors` option to `register()` in the generated shim.
   */
  readonly executors: Layer.Layer<any, any, any>
}

/**
 * Binds one application tag to its self-contained live layer and optional env mappings.
 * The layer must be `Layer<A, any, never>` — no external requirements may be leaked
 * into the runner process via this binding. Inter-service dependencies are expressed
 * through the Effect layer graph inside the layer itself.
 */
export interface ServiceBinding<A> {
  /** The application tag, created by `application()`. */
  readonly tag: Context.Key<any, A>
  /**
   * A self-contained layer that starts and stops this application.
   * Must have no requirements (`Layer<A, any, never>`).
   */
  readonly layer: Layer.Layer<A, any, never>
  /**
   * Optional env variable mappings. Each key is the env var name; the value is
   * a function that extracts the string to write from the acquired service value.
   * Values are written to `process.env` before runners start; child processes inherit them.
   */
  readonly env?: Partial<Record<string, (value: A) => string>>
}

/**
 * The shape of a `krudo.config.ts` default export.
 * Pass to `defineConfig` for type-checking.
 *
 * @example
 * ```ts
 * export default defineConfig({
 *   services: [{ tag: Postgres, layer: Postgres.Live, env: { KRUDO_DATABASE_URL: (pg) => pg.connectionString } }],
 *   runners: [
 *     { runner: 'vitest', tags: [App, Api], executors: apiEnv },
 *     { runner: 'playwright', tags: [Web], executors: webEnv },
 *   ],
 * })
 * ```
 */
export interface KrudoConfig {
  /** Application services to start once before any runner fires. */
  readonly services?: ReadonlyArray<ServiceBinding<any>>
  /** Runner bindings: which runners own which executor tags. */
  readonly runners: ReadonlyArray<RunnerBinding>
}

/**
 * Defines the configuration for a `krudo.config.ts`.
 * Returns the config unchanged; the type annotation is the value here.
 *
 * @example
 * ```ts
 * import { defineConfig } from '@krudo/core'
 * import { App, Api } from './krudo/executors/app.js'
 * import { Web } from './krudo/executors/web.js'
 * import { apiEnv, webEnv } from './krudo/env.js'
 *
 * export default defineConfig({
 *   runners: [
 *     { runner: 'vitest',     tags: [App, Api], executors: apiEnv },
 *     { runner: 'playwright', tags: [Web],      executors: webEnv },
 *   ],
 * })
 * ```
 */
export const defineConfig = (config: KrudoConfig): KrudoConfig => config
