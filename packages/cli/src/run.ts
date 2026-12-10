import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import type { KrudoConfig, RunnerBinding } from '@krudo/core'
import { type Command, CliError, err, messageOf, out, runEffect, splitAt, UsageError } from './command.js'
import { type EvidenceError, type EvidenceFile, latestFile, openRun, collect } from './evidence.js'
import { relativeTo, resolveWorkspace, type Workspace } from './workspace.js'
import { index } from './claims.js'
import { parseCode } from './codes.js'
import { type ConfigResult, orchestrate } from './runner.js'

// Re-export so external consumers can still import ConfigResult from run.
export type { ConfigResult }

// ---------------------------------------------------------------------------
// Helpers for execute (legacy path, no krudo.config.ts)
// ---------------------------------------------------------------------------

interface Plan {
  readonly command: ReadonlyArray<string>
  readonly cwd: string
}

const usesPnpm = (root: string): boolean => {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return true
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { packageManager?: unknown }
    return typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm')
  } catch {
    return false
  }
}

/** How the tests of the scope run when no command is given. */
const defaultPlan = (workspace: Workspace): Plan => {
  const only = workspace.packages.length === 1 ? workspace.packages[0]!.path : workspace.root
  const recursive = only === workspace.root && workspace.packages.length > 1
  return {
    command: usesPnpm(workspace.root) ? ['pnpm', ...(recursive ? ['-r'] : []), 'run', 'test'] : ['npm', 'test'],
    cwd: only
  }
}

/** The exit code of a command run with `KRUDO_EVIDENCE` pointing at one run's folder. */
const exitCode = (
  plan: Plan,
  evidence: string,
  extra?: Record<string, string>,
  /** When true, redirect child stdout to stderr so the parent's stdout stays clean for JSON. */
  jsonMode = false
): { promise: Promise<number>; child: ReturnType<typeof spawn> } => {
  const childStdout = jsonMode ? process.stderr : 'inherit'
  const child = spawn(plan.command[0]!, plan.command.slice(1), {
    cwd: plan.cwd,
    env: { ...process.env, KRUDO_EVIDENCE: evidence, ...extra },
    stdio: ['inherit', childStdout, 'inherit']
  })
  const promise = new Promise<number>((resolve) => {
    child.once('error', (error) => {
      err(`krudo: could not run ${plan.command.join(' ')}: ${error.message}`)
      resolve(1)
    })
    child.once('close', (code) => resolve(code ?? 1))
  })
  return { promise, child }
}

// ---------------------------------------------------------------------------
// krudo.config.ts loading
// ---------------------------------------------------------------------------

/**
 * Loads a `krudo.config.ts` from a package directory.
 * Returns `{ absent: true }` when no config file is found.
 * Throws a `CliError` when a config file exists but cannot be loaded, its
 * default export is the old array format (with a migration message), or the
 * default export is not a valid `KrudoConfig` object — so a broken config is
 * never silently skipped.
 */
const loadConfig = async (pkgPath: string, root: string): Promise<ConfigResult> => {
  // Look for compiled JS first (dist/krudo.config.js), then plain JS, then TypeScript.
  const candidates = [
    join(pkgPath, 'dist', 'krudo.config.js'),
    join(pkgPath, 'krudo.config.js'),
    join(pkgPath, 'krudo.config.ts')
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      // Use pathToFileURL so that paths containing '#' or other URL-unsafe characters
      // are encoded correctly, and the import() specifier is always a valid file URL.
      const url = pathToFileURL(candidate).href
      let mod: unknown
      try {
        mod = await import(url)
      } catch (e) {
        const rel = relativeTo(root, candidate)
        throw new CliError({ message: `could not load ${rel}: ${messageOf(e)}` })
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
      const config = cfg as KrudoConfig
      return {
        bindings: config.runners,
        services: config.services ?? [],
        file: candidate
      }
    }
  }

  return { absent: true }
}

/** Returns true when the result signals no config file was found. */
const isAbsent = (result: ConfigResult): result is { readonly absent: true } =>
  !('bindings' in result) && 'absent' in result

// ---------------------------------------------------------------------------
// Run result
// ---------------------------------------------------------------------------

export interface RunResult {
  /** The test command's exit code, or 1 when it could not run. */
  readonly code: number
  readonly evidence: EvidenceFile
  /** Lines a runner wrote that could not be read. */
  readonly unreadable: number
}

/**
 * Runs the tests with evidence on, then gathers what the runners recorded.
 * When running the default plan (no explicit command), passes `KRUDO_DEFAULT_PLAN=1`
 * so a nested call can detect and break the loop.
 */
export const execute = (
  workspace: Workspace,
  command: ReadonlyArray<string> | undefined,
  cwdOverride?: string,
  jsonMode = false
): Effect.Effect<RunResult, EvidenceError> =>
  Effect.gen(function* () {
    const isDefault = command === undefined
    const plan = isDefault ? defaultPlan(workspace) : { command, cwd: cwdOverride ?? workspace.root }
    const dir = yield* openRun(workspace.root, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    const where = plan.cwd === workspace.root ? '' : ` in ${relativeTo(workspace.root, plan.cwd)}`
    // With --json, announcements go to stderr so stdout stays a clean JSON document.
    const announce = jsonMode ? err : out
    announce(`krudo: running ${plan.command.join(' ')}${where}`)
    // Pass KRUDO_DEFAULT_PLAN=1 when using the default plan so a nested invocation
    // can detect that it was started by the test script and break an infinite loop.
    const extra = isDefault ? { KRUDO_DEFAULT_PLAN: '1' } : {}
    const { promise } = exitCode(plan, dir, extra, jsonMode)
    const code = yield* Effect.promise(() => promise)
    const { evidence, unreadable } = yield* collect(workspace.root, dir, code === 0)
    return { code, evidence, unreadable }
  })

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/** `krudo run`: the tests, with every result recorded. */
export const run: Command = {
  name: 'run',
  summary: 'Run the tests with evidence on, so that "krudo done" can answer',
  help: `krudo run: run the tests with evidence on

Runs the tests of the scope with KRUDO_EVIDENCE set. Each test krudo registered
appends what it found: the claim, the executor, whether it passed, and whether
it is vacuous. krudo gathers that into krudo/evidence/latest.json, which
"krudo done" reads.

When a 'krudo.config.ts' is present, krudo generates runner shim files, runs
each runner sequentially, and cleans the shims up afterwards. A run with a
filter or with --runner replaces the evidence of the last run; "krudo done" then
reports the claims that did not run as never run. Run without a filter before
asking "krudo done".

Usage:
  krudo run [--root <dir>] [--json] [package] [<code>] [-- <command>]
  krudo run [--root <dir>] [--json] [--file=<path>] [--runner vitest|playwright] [package]

Options:
  --root <dir>              The workspace root. Default: found upward from the current directory
  --json                    Print the evidence as JSON instead of a summary (all other output goes to stderr)
  --file=<path>             Filter to the requirements declared in this file (needs krudo.config.ts; not together with a <code>)
  --runner vitest|playwright  Restrict to one runner (requires krudo.config.ts)
  <code>                    A claim or feature code to run, e.g. CART-R.add-to-cart (requires krudo.config.ts)
  package                   A package name, or a path relative to the current directory
  -- <command>              The test command to run (bypasses config and shim generation)

Exit codes: 0 when the tests passed and evidence was recorded, 1 when a test failed, no evidence was recorded, or another krudo run is active in the package, 2 for a usage error or a selection nothing can run.

Example:
  $ krudo run
  $ krudo run CART-R.add-to-cart
  $ krudo run CART-F.shopping-cart --runner vitest
  $ krudo run --file krudo/CART-R.add-to-cart.ts
  $ krudo run examples/cart -- pnpm --filter cart test`,
  main: async (args, cwd) => {
    const [own, command] = splitAt(args)

    // Parse extended options.
    const { values, positionals: rawPos } = (() => {
      try {
        return parseArgs({
          args: [...own],
          allowPositionals: true,
          options: {
            root: { type: 'string' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            file: { type: 'string' },
            runner: { type: 'string' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    const root = values.root as string | undefined
    const isJson = (values.json as boolean | undefined) ?? false
    const fileFlag = values.file as string | undefined
    const runnerFlag = values.runner as string | undefined
    const positionals = rawPos as Array<string>

    if (positionals.length > 2) throw new UsageError({ message: 'run takes at most a package and an optional code' })
    if (runnerFlag !== undefined && runnerFlag !== 'vitest' && runnerFlag !== 'playwright') {
      throw new UsageError({ message: '--runner must be vitest or playwright' })
    }

    let pkgTarget: string | undefined
    let codeFilter: string | undefined
    for (const pos of positionals) {
      if (parseCode(pos)) {
        codeFilter = pos
      } else {
        pkgTarget = pos
      }
    }
    if (fileFlag !== undefined && codeFilter !== undefined) {
      throw new UsageError({ message: 'give --file or a code, not both' })
    }

    // Resolve the workspace, catching the case where a positional that looks like
    // a package slug is actually a claim code without its namespace (D8).
    let workspace: Workspace
    try {
      workspace = await runEffect(resolveWorkspace({ start: cwd, root, target: pkgTarget }))
    } catch (e) {
      if (pkgTarget !== undefined && e instanceof Error && e.message.includes('is not a package')) {
        try {
          const ws = await runEffect(resolveWorkspace({ start: cwd, root }))
          const allClaims = await runEffect(index(ws))
          const matches = allClaims.claims
            .map((c) => [c.code, c.id].flatMap((s) => (s && s.endsWith(`.${pkgTarget}`) ? [s] : [])))
            .flat()
            .filter((v, i, a) => a.indexOf(v) === i)
          if (matches.length > 0) {
            err(`krudo: no claim matches '${pkgTarget}'; did you mean '${matches.join("' or '")}'?`)
            return 2
          }
        } catch {
          /* fall through */
        }
      }
      throw e
    }

    if (command.length > 0) {
      const result = await runEffect(execute(workspace, command, undefined, isJson))
      return finishRun(result, isJson, workspace.root)
    }

    const configByPkg = new Map<string, ConfigResult>()
    for (const pkg of workspace.packages) configByPkg.set(pkg.path, await loadConfig(pkg.path, workspace.root))
    const anyConfig = [...configByPkg.values()].some((c) => !isAbsent(c))

    if (process.env.KRUDO_DEFAULT_PLAN === '1' && !anyConfig) {
      throw new CliError({
        message: 'krudo run was started by the test script of krudo run, and no krudo.config.ts was found'
      })
    }
    if (fileFlag !== undefined && !anyConfig) {
      err('krudo: --file needs a krudo.config.ts in the package')
      return 2
    }

    if (anyConfig) {
      const result = await orchestrate({
        workspace,
        configByPkg,
        fileFlag,
        codeFilter,
        runnerFlag: runnerFlag as 'vitest' | 'playwright' | undefined,
        jsonMode: isJson,
        cwd
      })
      if (!('evidence' in result)) return result.exit
      return finishRun(
        { code: result.exit, evidence: result.evidence, unreadable: result.unreadable },
        isJson,
        workspace.root
      )
    }

    if (codeFilter) {
      err('krudo: a code filter requires krudo.config.ts — add one to the package, or use -- <command>')
      return 2
    }
    const result = await runEffect(execute(workspace, undefined, undefined, isJson))
    return finishRun(result, isJson, workspace.root)
  }
}

const finishRun = (result: RunResult, isJson: boolean, root: string): number => {
  const { evidence, unreadable } = result
  if (evidence.records.length === 0) {
    err('krudo: no evidence was recorded. Are the tests registered with @krudo/vitest or @krudo/playwright?')
  }
  if (unreadable > 0) err(`krudo: ${unreadable} evidence line(s) could not be read`)
  out(
    isJson
      ? JSON.stringify({ code: result.code, ...evidence }, null, 2)
      : `evidence: ${latestFile(root)} (${evidence.records.length} records)`
  )
  return result.code === 0 && evidence.records.length > 0 ? 0 : 1
}
