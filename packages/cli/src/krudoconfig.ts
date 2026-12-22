import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { KrudoConfig } from '@krudo/core'
import { CliError, err } from './command.js'
import { relativeTo } from './workspace.js'

// ---------------------------------------------------------------------------
// KrudoConfigResult — what loadKrudoConfig returns
// ---------------------------------------------------------------------------

/** The full krudo config loaded from a package, plus the file it came from. */
export type KrudoConfigResult = { readonly config: KrudoConfig; readonly file: string } | { readonly absent: true }

// ---------------------------------------------------------------------------
// loadKrudoConfig — the one place that reads krudo.config.ts
// ---------------------------------------------------------------------------

/**
 * Loads a `krudo.config.ts` from a package directory.
 * Returns `{ absent: true }` when no config file is found.
 * Throws a `CliError` when a config file exists but cannot be loaded, its
 * default export is the old array format (with a migration message), or the
 * default export is not a valid `KrudoConfig` object — so a broken config is
 * never silently skipped.
 *
 * Every verb that needs the config reads it here; `loadConfig` in `run.ts`
 * delegates to this function.
 */
export const loadKrudoConfig = async (pkgPath: string, root: string): Promise<KrudoConfigResult> => {
  // Look for compiled JS first (dist/krudo.config.js), then plain JS, then TypeScript.
  const candidates = [
    join(pkgPath, 'dist', 'krudo.config.js'),
    join(pkgPath, 'krudo.config.js'),
    join(pkgPath, 'krudo.config.ts')
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      // Use pathToFileURL so paths with '#' or other URL-unsafe characters are
      // encoded correctly, and the import() specifier is always a valid file URL.
      const url = pathToFileURL(candidate).href
      let mod: unknown
      try {
        mod = await import(url)
      } catch (e) {
        const rel = relativeTo(root, candidate)
        // The whole message: its first line names the failure, the next ones say where in the file.
        throw new CliError({ message: `could not load ${rel}: ${e instanceof Error ? e.message : String(e)}` })
      }
      const cfg = (mod as { default?: unknown }).default
      const rel = relativeTo(root, candidate)

      // Old array format: fail fast with migration message.
      if (Array.isArray(cfg)) {
        err(`krudo: ${rel}: krudo.config.ts uses the old array format.`)
        err('Migrate to the new object format:')
        err('  export default defineConfig({')
        err('    runners: [ /* your existing bindings */ ],')
        err('  })')
        err('See https://github.com/validkeys/krudo/issues/5 for the migration guide.')
        throw new CliError({ message: `${rel}: old array config format is no longer supported` })
      }

      if (typeof cfg !== 'object' || cfg === null || !('runners' in cfg)) {
        throw new CliError({
          message: `could not load ${rel}: default export must be a KrudoConfig object with a 'runners' field`
        })
      }

      return { config: cfg as KrudoConfig, file: candidate }
    }
  }

  return { absent: true }
}
