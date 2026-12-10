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
 * Defines the runner bindings for a `krudo.config.ts`.
 * Returns the bindings unchanged; the type annotation is the value here.
 *
 * @example
 * ```ts
 * import { defineConfig } from '@krudo/core'
 * import { App, Api } from './krudo/executors/app.js'
 * import { Web } from './krudo/executors/web.js'
 * import { apiEnv, webEnv } from './krudo/env.js'
 *
 * export default defineConfig([
 *   { runner: 'vitest',     tags: [App, Api], executors: apiEnv },
 *   { runner: 'playwright', tags: [Web],      executors: webEnv },
 * ])
 * ```
 */
export const defineConfig = (bindings: ReadonlyArray<RunnerBinding>): ReadonlyArray<RunnerBinding> => bindings
