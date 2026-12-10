import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import type { RunnerBinding } from '@krudo/core'
import { type Command, CliError, err, messageOf, out, runEffect, splitAt, UsageError } from './command.js'
import { collect, type EvidenceError, type EvidenceFile, latestFile, openRun } from './evidence.js'
import {
  claimBelongsToPackage,
  relativeTo,
  resolveWorkspace,
  type Workspace,
  type WorkspacePackage
} from './workspace.js'
import { index, type Index, type RunnableClaim } from './claims.js'
import { parseCode } from './codes.js'
import { claimMatchesFilter, compileShims } from './shim.js'

// ---------------------------------------------------------------------------
// Helpers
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
// krudo.config.ts support
// ---------------------------------------------------------------------------

/** Loaded bindings from a `krudo.config.ts`, together with the file that was loaded. */
type ConfigResult =
  { readonly bindings: ReadonlyArray<RunnerBinding>; readonly file: string } | { readonly absent: true }

/**
 * Loads a `krudo.config.ts` from a package directory.
 * Returns `{ absent: true }` when no config file is found.
 * Throws a `CliError` when a config file exists but cannot be loaded, or its
 * default export is not an array — so a broken config is never silently skipped.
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
      if (!Array.isArray(cfg)) {
        const rel = relativeTo(root, candidate)
        throw new CliError({ message: `could not load ${rel}: default export is not an array` })
      }
      return { bindings: cfg as ReadonlyArray<RunnerBinding>, file: candidate }
    }
  }

  return { absent: true }
}

/** Returns true when the result signals no config file was found. */
const isAbsent = (result: ConfigResult): result is { readonly absent: true } =>
  !('bindings' in result) && 'absent' in result

// ---------------------------------------------------------------------------
// Shim generation
// ---------------------------------------------------------------------------

// The shim folder sits inside the package, in a dot-folder so runner globs
// (which typically expand **/*.test.ts) don't pick up its shims alongside the
// real test files.
const SHIM_FOLDER = '.krudo'

// Two runs on one package would share that folder: the second deletes the shims of the
// first, and the first fails. So the folder carries a lock that names the run owning it.
const LOCK_FILE = 'run.lock'

/**
 * True when the lock file belongs to a live run other than this one.
 * A lock with no process number in it is not live.
 */
const isLiveLock = (lock: string): boolean => {
  let text: string
  try {
    text = readFileSync(lock, 'utf8').trim()
  } catch {
    // No lock, or none that can be read.
    return false
  }
  if (!/^\d+$/.test(text)) return false
  const pid = Number(text)
  // 0 is not a process: a signal sent to it reaches a whole process group.
  if (pid === 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    // ESRCH means no such process. Any other outcome, EPERM included, means it is alive.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
  return true
}

/**
 * Refuses a package while another run holds its lock. The `CliError` makes the
 * dispatcher print the message and exit with 1. The package is named as the
 * message that skips a package without a config names it. The lock path is
 * included so the user can delete it when no krudo run is active.
 */
const refuseIfLocked = (pkg: WorkspacePackage, root: string): void => {
  const lockPath = join(pkg.path, SHIM_FOLDER, LOCK_FILE)
  if (isLiveLock(lockPath)) {
    const relLock = relativeTo(root, lockPath)
    throw new CliError({
      message: `another krudo run is active in ${pkg.dir || pkg.name} (lock: ${relLock}; delete it when no krudo run is)`
    })
  }
}

interface GeneratedShim {
  readonly path: string
  readonly runner: 'vitest' | 'playwright'
  readonly shimDir: string
}

/**
 * Generates shim files for a package given its `krudo.config.ts` bindings
 * and an optional code/file filter. Returns the generated shim paths and
 * a cleanup function.
 *
 * Text generation is delegated to {@link compileShims}. This function is
 * responsible only for filesystem I/O and cleanup.
 */
const generateShims = (
  pkg: WorkspacePackage,
  bindings: ReadonlyArray<RunnerBinding>,
  /** The absolute path to the config file that was loaded. */
  configFile: string,
  claimIndex: Index,
  filter: { code?: string; file?: string } | undefined
): { shims: ReadonlyArray<GeneratedShim>; cleanup: () => void } => {
  const shimDir = join(pkg.path, SHIM_FOLDER)
  const sources = compileShims({ pkgPath: pkg.path, bindings, configFile, claimIndex, filter })
  for (const source of sources) {
    mkdirSync(source.shimDir, { recursive: true })
    writeFileSync(source.shimFile, source.text, 'utf8')
    writeFileSync(source.configFile, source.configText, 'utf8')
  }
  const shims = sources.map((s) => ({ path: s.shimFile, runner: s.runner, shimDir: s.shimDir }))
  const cleanup = (): void => {
    rmSync(shimDir, { recursive: true, force: true })
  }
  return { shims, cleanup }
}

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

/**
 * Runs via `krudo.config.ts`: for each package, generates shims using that
 * package's own config, runs the runners sequentially, collects evidence, and
 * cleans up.  A package whose config is absent and has claims is skipped with
 * a diagnostic.  A package with no claims and no config is silently skipped.
 * From before its first shim to its cleanup, each package carries a lock naming
 * this run, so that a second run on it is refused instead of deleting its shims.
 */
const executeWithConfig = (
  workspace: Workspace,
  configByPkg: ReadonlyMap<string, ConfigResult>,
  claimIndex: Index,
  filter: { code?: string; file?: string } | undefined,
  runnerFilter: 'vitest' | 'playwright' | undefined,
  evidence: string,
  jsonMode = false
): Promise<number> =>
  (async () => {
    let overallCode = 0
    // With --json, all non-JSON output goes to stderr.
    const announce = jsonMode ? err : out

    for (const pkg of workspace.packages) {
      const config = configByPkg.get(pkg.path)
      if (config === undefined || isAbsent(config)) {
        // With a filter, only report packages that the filter actually selected claims from.
        // Without a filter, report any package that has claims and no config.
        const pkgClaims = claimIndex.claims.filter((c) => claimBelongsToPackage(c.dir, pkg, claimIndex.root))
        const isSelected = filter ? pkgClaims.some((c) => claimMatchesFilter(c, filter)) : pkgClaims.length > 0
        if (isAbsent(config ?? { absent: true }) && isSelected) {
          // A package with selected claims but no config: tell the user, then move on.
          err(`krudo: ${pkg.dir || pkg.name}: no krudo.config.ts, skipped`)
        }
        // A package with no claims and no config: nothing to do, nothing to say.
        continue
      }

      // main looked before anything ran. Looked at again here, and before the stale folder
      // is deleted: a run may have started since, while an earlier package ran, and its
      // folder is what the deletion would take.
      refuseIfLocked(pkg, workspace.root)

      // Delete any stale shim folder left from a previous interrupted run before
      // writing new ones, so we never execute shims from a past invocation.
      const shimDir = join(pkg.path, SHIM_FOLDER)
      rmSync(shimDir, { recursive: true, force: true })

      // Register signal handlers BEFORE generateShims writes any files.
      // The test fires SIGINT the moment vitest.config.ts appears; if the
      // handlers were installed after generateShims returned, the signal
      // could land in that gap and leave the folder behind.
      // Knowing shimDir ahead of time lets us clean up without needing the
      // closure that generateShims returns.
      let activeChild: ReturnType<typeof spawn> | undefined
      const cleanupRun = (): void => {
        // Remove the shims folder and the evidence run folder so an interrupted run
        // leaves no trace behind, the same as a run that was refused at the start.
        rmSync(shimDir, { recursive: true, force: true })
        rmSync(evidence, { recursive: true, force: true })
      }
      const onSigint = (): void => {
        activeChild?.kill('SIGTERM')
        cleanupRun()
        process.exit(130)
      }
      const onSigterm = (): void => {
        activeChild?.kill('SIGTERM')
        cleanupRun()
        process.exit(143)
      }
      process.on('SIGINT', onSigint)
      process.on('SIGTERM', onSigterm)

      // Take the lock before any shim exists, so that a run starting from here on finds it.
      // The handlers above and the cleanup below remove the lock with the shims folder.
      mkdirSync(shimDir, { recursive: true })
      writeFileSync(join(shimDir, LOCK_FILE), String(process.pid), 'utf8')

      const { shims, cleanup } = generateShims(pkg, config.bindings, config.file, claimIndex, filter)
      try {
        const toRun = runnerFilter ? shims.filter((s) => s.runner === runnerFilter) : shims

        for (const shim of toRun) {
          const isVitest = shim.runner === 'vitest'
          const cfgFile = isVitest ? join(shim.shimDir, 'vitest.config.ts') : join(shim.shimDir, 'playwright.config.ts')
          const command = usesPnpm(workspace.root)
            ? isVitest
              ? ['pnpm', 'vitest', 'run', '--config', cfgFile]
              : ['pnpm', 'playwright', 'test', '--config', cfgFile]
            : isVitest
              ? ['npx', 'vitest', 'run', '--config', cfgFile]
              : ['npx', 'playwright', 'test', '--config', cfgFile]

          announce(`krudo: running ${shim.runner} (${relativeTo(workspace.root, shim.path)})`)

          const { promise: childPromise, child } = exitCode({ command, cwd: pkg.path }, evidence, undefined, jsonMode)
          // Keep a reference so the signal handlers installed above can stop
          // the child that is currently running, whichever one it is.
          activeChild = child

          const code = await childPromise
          activeChild = undefined

          if (code !== 0) overallCode = code
        }
      } finally {
        // Remove the handlers now that this package's run is complete (normal
        // or via an exception), so they do not fire for subsequent packages.
        process.off('SIGINT', onSigint)
        process.off('SIGTERM', onSigterm)
        cleanup()
      }
    }

    return overallCode
  })()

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

    // Determine whether the first positional is a package or a code.
    let pkgTarget: string | undefined
    let codeFilter: string | undefined
    for (const pos of positionals) {
      if (parseCode(pos)) {
        codeFilter = pos
      } else {
        pkgTarget = pos
      }
    }
    // Each filter is checked on its own from here on, so the two together are refused first.
    if (fileFlag !== undefined && codeFilter !== undefined) {
      throw new UsageError({ message: 'give --file or a code, not both' })
    }

    // Resolve the workspace, catching the case where a positional that looks like
    // a package slug is actually a claim code without its namespace (D8).
    let workspace: Workspace
    try {
      workspace = await runEffect(resolveWorkspace({ start: cwd, root, target: pkgTarget }))
    } catch (e) {
      // When a positional was classified as a package but no such package exists, check
      // whether claim codes end with `.<positional>`. If so, suggest the full code.
      if (pkgTarget !== undefined && e instanceof Error && e.message.includes('is not a package')) {
        try {
          const ws = await runEffect(resolveWorkspace({ start: cwd, root }))
          const allClaims = await runEffect(index(ws))
          const slug = pkgTarget
          const matches = allClaims.claims
            .map((c) => [c.code, c.id].flatMap((s) => (s && s.endsWith(`.${slug}`) ? [s] : [])))
            .flat()
            .filter((v, i, a) => a.indexOf(v) === i)
          if (matches.length > 0) {
            err(`krudo: no claim matches '${slug}'; did you mean '${matches.join("' or '")}'?`)
            return 2
          }
        } catch {
          // Fall through: re-throw the original error.
        }
      }
      throw e
    }

    // If a passthrough command is given, bypass config entirely.
    if (command.length > 0) {
      const result = await runEffect(execute(workspace, command, undefined, isJson))
      return finishRun(result, isJson, workspace.root)
    }
    // Load a config for every package in scope before making any decision.
    // A broken config (exists but cannot load) throws a CliError here, which the
    // dispatcher turns into an exit-1 message — the test script is never invoked.
    const configByPkg = new Map<string, ConfigResult>()
    for (const pkg of workspace.packages) {
      configByPkg.set(pkg.path, await loadConfig(pkg.path, workspace.root))
    }

    const anyConfig = [...configByPkg.values()].some((c) => !isAbsent(c))

    // Guard against the infinite loop: when this invocation was started by the
    // test script of `krudo run` itself (KRUDO_DEFAULT_PLAN=1), and no package
    // in scope has a config, we would call ourselves again forever.  A nested call
    // that does have a config, or one that was given an explicit `-- <command>`,
    // is intentional and is allowed through.
    if (process.env.KRUDO_DEFAULT_PLAN === '1' && !anyConfig) {
      throw new CliError({
        message: 'krudo run was started by the test script of krudo run, and no krudo.config.ts was found'
      })
    }

    // --file requires a config; check before entering the anyConfig block so the
    // error is consistent whether or not other packages happen to have a config.
    if (fileFlag !== undefined && !anyConfig) {
      err('krudo: --file needs a krudo.config.ts in the package')
      return 2
    }

    if (anyConfig) {
      // Build a claim index so shim generation knows which exports to include.
      const claimIndex = await runEffect(index(workspace))

      // A claims file that cannot be loaded is an error: the run would silently
      // skip those claims. Report each one as "krudo claims" does, then exit 1
      // before writing anything — no evidence folder, no shims, latest.json as it was.
      if (claimIndex.errors.length > 0) {
        for (const error of claimIndex.errors) err(`krudo: could not load ${error.file}: ${error.message}`)
        return 1
      }

      // Resolve the filter before anything is written, so a filter that matches
      // nothing creates no evidence and no shims. A code matches a claim whose
      // code, featureCode, or id equals it. A file matches a claim whose file
      // equals the path resolved against the working directory and made relative
      // to the root, or ends with the path as given.
      let filter: { code?: string; file?: string } | undefined
      if (fileFlag !== undefined) {
        const matched = claimIndex.claims.some((c) => claimMatchesFilter(c, { file: fileFlag }, cwd))
        if (!matched) {
          err(`krudo: no claim matches '${fileFlag}'`)
          return 2
        }
        filter = { file: fileFlag }
      } else if (codeFilter !== undefined) {
        const matched = claimIndex.claims.some((c) => claimMatchesFilter(c, { code: codeFilter }))
        if (!matched) {
          err(`krudo: no claim matches '${codeFilter}'`)
          return 2
        }
        filter = { code: codeFilter }
      }

      // Work out whether any selected claim can run before writing anything.
      // A claim can run when its package has a config and the config has at least one binding
      // whose runner will run (the runnerFilter, or any runner when no filter is given) and
      // whose tags include one of the claim's executor tags.
      const selectedClaims: ReadonlyArray<RunnableClaim> = filter
        ? claimIndex.claims.filter((c) => claimMatchesFilter(c, filter, cwd))
        : claimIndex.claims

      // A claim's package is determined the same way generateShims does it: by its dir.
      const claimHasConfig = (c: RunnableClaim): boolean => {
        const pkgForClaim = workspace.packages.find((p) => claimBelongsToPackage(c.dir, p, workspace.root))
        if (!pkgForClaim) return false
        const cfg = configByPkg.get(pkgForClaim.path)
        return cfg !== undefined && !isAbsent(cfg)
      }

      const anyHasConfig = selectedClaims.some(claimHasConfig)
      if (!anyHasConfig) {
        // The D3 "nothing to run" message: no selected claim is in a configured package.
        err('krudo: nothing to run: no selected claim is in a package with a krudo.config.ts')
        return 2
      }

      // Check whether any selected claim in a configured package is bound to a runner that will run.
      const isRunnable = (c: RunnableClaim): boolean => {
        const pkgForClaim = workspace.packages.find((p) => claimBelongsToPackage(c.dir, p, workspace.root))
        if (!pkgForClaim) return false
        const cfg = configByPkg.get(pkgForClaim.path)
        if (!cfg || isAbsent(cfg)) return false
        return cfg.bindings.some(
          (b) =>
            (runnerFlag === undefined || b.runner === runnerFlag) &&
            b.tags.some((t) => c.executors.includes(t.key as string))
        )
      }
      const anyRunnable = selectedClaims.some(isRunnable)
      if (!anyRunnable) {
        if (runnerFlag !== undefined) {
          err(`krudo: nothing to run under ${runnerFlag}: no executor of the selected claims is bound to it`)
        } else {
          err('krudo: nothing to run: no executor of the selected claims is bound to a runner')
        }
        return 2
      }

      // Nothing is written yet, so a package whose lock belongs to a live run is refused
      // here: no evidence folder, no shims. The first such package in scope is the one named.
      for (const pkg of workspace.packages) {
        const config = configByPkg.get(pkg.path)
        if (config !== undefined && !isAbsent(config)) refuseIfLocked(pkg, workspace.root)
      }

      const evidenceDir_ = await runEffect(
        openRun(workspace.root, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`)
      )
      let code: number
      try {
        code = await executeWithConfig(
          workspace,
          configByPkg,
          claimIndex,
          filter,
          runnerFlag as 'vitest' | 'playwright' | undefined,
          evidenceDir_,
          isJson
        )
      } catch (error) {
        // Refused at a lock on a package reached after the look above, this run leaves no
        // evidence folder behind, as one refused before it started.
        if (!(error instanceof CliError)) throw error
        rmSync(evidenceDir_, { recursive: true, force: true })
        throw error
      }
      const { evidence, unreadable } = await runEffect(collect(workspace.root, evidenceDir_, code === 0))
      const result: RunResult = { code, evidence, unreadable }
      return finishRun(result, isJson, workspace.root)
    }

    // Fall back to the default plan — no package in scope has a config.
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
