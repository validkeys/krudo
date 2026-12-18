import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type Command, CliError, UsageError, out, parse, runEffect } from './command.js'
import { relativeTo, resolveWorkspace } from './workspace.js'

/** One file to write during scaffolding. */
interface ScaffoldEntry {
  /** Absolute path to write. */
  readonly abs: string
  /** Content to write if the file is absent. Empty string = empty file. */
  readonly content: string
}

/** Empty placeholder that ensures the executors directory is tracked by git. */
const GITKEEP = ''

const ENV_STUB = `// import { Layer } from 'effect'
// ---------------------------------------------------------------------------
// Layer graphs — wire executors and services together for each runner.
//
// Export one layer graph per runner binding declared in krudo.config.ts.
// Each graph provides all the executor handles that runner needs.
//
// Example:
//   import { MyExecutor, MyExecutorLive } from './executors/my-executor.js'
//   export const myEnv = MyExecutorLive
// ---------------------------------------------------------------------------
`

const INDEX_STUB = `// Re-export your feature and all requirements here.
// krudo commands discover claims through this barrel.
//
// Example (after running krudo add feature / krudo add requirement):
//   export { MyFeature } from './MY-F.my-feature.feature.js'
//   export { myRequirement } from './MY-R.my-requirement.js'
`

const CONFIG_STUB = `import { defineConfig } from '@krudo/core'
// import { MyExecutor } from './krudo/executors/my-executor.js'
// import { myEnv } from './krudo/env.js'

export default defineConfig({
  // services: [
  //   { tag: MyService, layer: MyService.Live, env: { MY_VAR: (svc) => svc.value } },
  // ],
  runners: [
    // { runner: 'vitest', tags: [MyExecutor], executors: myEnv },
  ],
})
`

/** Returns the four scaffold entries in creation order for the krudo root. */
const scaffoldEntries = (pkgPath: string): ReadonlyArray<ScaffoldEntry> => [
  { abs: join(pkgPath, 'krudo', 'executors', '.gitkeep'), content: GITKEEP },
  { abs: join(pkgPath, 'krudo', 'env.ts'), content: ENV_STUB },
  { abs: join(pkgPath, 'krudo', 'index.ts'), content: INDEX_STUB },
  { abs: join(pkgPath, 'krudo.config.ts'), content: CONFIG_STUB }
]

/**
 * Writes one scaffold entry and returns the action taken.
 * Skips the file if it already exists.
 */
const writeEntry = (entry: ScaffoldEntry): 'created' | 'skipped' => {
  if (existsSync(entry.abs)) return 'skipped'
  mkdirSync(dirname(entry.abs), { recursive: true })
  writeFileSync(entry.abs, entry.content, 'utf8')
  return 'created'
}

/** The `krudo scaffold` command — generates the krudo folder structure at the krudo root. */
export const scaffold: Command = {
  name: 'scaffold',
  summary: 'Generate the krudo folder structure at the root of the repository',
  help: `krudo setup scaffold: generate the krudo folder structure at the krudo root

Creates four files that give a fresh repository everything it needs to start
writing claims. Run once; re-running is safe — existing files are skipped.

Generated files:
  krudo/executors/.gitkeep   ensures the executors directory is tracked by git
  krudo/env.ts               Layer graphs — wire executors for each runner here
  krudo/index.ts             barrel — re-export features and requirements here
  krudo.config.ts            bind runners and executors for the krudo commands

Scope: the repository is one unit, so the files go at its root, or at the
nearest directory upward that already uses krudo. A directory that uses krudo
can be named: it then is the krudo root.

Usage:
  krudo setup scaffold [--root <dir>] [--json] [package]

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        The krudo root: a package name, or a path relative to the current directory.
                It must use krudo, or be the repository root. Omit for the root of
                the repository, or the nearest directory that uses krudo

Exit codes: 0 on success (creates or skips), 1 or 2 when the krudo root cannot be found or named.

Example:
  $ krudo setup scaffold
  created  krudo/executors/.gitkeep
  created  krudo/env.ts
  created  krudo/index.ts
  created  krudo.config.ts

  $ krudo setup scaffold   # second run
  skipped  krudo/executors/.gitkeep
  skipped  krudo/env.ts
  skipped  krudo/index.ts
  skipped  krudo.config.ts`,

  main: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'scaffold takes at most one package' })

    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )

    const pkg = workspace.packages[0]
    if (pkg === undefined) {
      throw new CliError({ message: 'no package found' })
    }

    const entries = scaffoldEntries(pkg.path)
    const results = entries.map((entry) => ({
      path: relativeTo(pkg.path, entry.abs),
      action: writeEntry(entry)
    }))

    if (parsed.json) {
      out(JSON.stringify(results, null, 2))
    } else {
      for (const r of results) {
        out(`${r.action.padEnd(8)} ${r.path}`)
      }
    }
    return 0
  }
}
