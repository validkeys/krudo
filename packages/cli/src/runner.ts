import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Effect, Exit, Layer, Scope } from 'effect'
import type { RunnerBinding, ServiceBinding } from '@krudo/core'
import { claimBelongsToPackage, relativeTo, type Workspace, type WorkspacePackage } from './workspace.js'
import { index, type Index, type RunnableClaim } from './claims.js'
import { collect, type Collected, openRun } from './evidence.js'
import { claimMatchesFilter, compileShims } from './shim.js'
import { CliError, err, out, runEffect } from './command.js'

// ---------------------------------------------------------------------------
// ConfigResult — moved here from run.ts to avoid a circular dependency
// ---------------------------------------------------------------------------

/** Loaded bindings from a `krudo.config.ts`, together with the file that was loaded. */
export type ConfigResult =
  | {
      readonly bindings: ReadonlyArray<RunnerBinding>
      readonly services: ReadonlyArray<ServiceBinding<any>>
      readonly file: string
    }
  | { readonly absent: true }

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Options for {@link runWithConfig}. */
export interface RunnerOptions {
  readonly workspace: Workspace
  readonly claimIndex: Index
  readonly configByPkg: ReadonlyMap<string, ConfigResult>
  readonly filter?: { readonly code?: string; readonly file?: string } | undefined
  readonly runnerFilter?: 'vitest' | 'playwright' | undefined
  /** Absolute path to the evidence run folder. */
  readonly evidence: string
  readonly jsonMode?: boolean | undefined
  /**
   * Service bindings loaded from krudo.config.ts. Services are started once
   * before any runner fires and stopped after all runners exit.
   */
  readonly serviceBindings?: ReadonlyArray<ServiceBinding<any>> | undefined
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// The shim folder sits inside the package, in a dot-folder so runner globs
// (which typically expand **/*.test.ts) don't pick up its shims alongside the
// real test files.
const SHIM_FOLDER = '.krudo'

// Two runs on one package would share that folder: the second deletes the shims of the
// first, and the first fails. So the folder carries a lock that names the run owning it.
const LOCK_FILE = 'run.lock'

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

/** The exit code of a command run with `KRUDO_EVIDENCE` pointing at one run's folder. */
const spawnWithEvidence = (
  plan: Plan,
  evidence: string,
  extra?: Record<string, string>,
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

/** Returns true when the result signals no config file was found. */
const isAbsent = (result: ConfigResult): result is { readonly absent: true } =>
  !('bindings' in result) && 'absent' in result

/**
 * The file a `--file` path names, as a path from the krudo root, which is how
 * a claim names its file. The path is typed relative to the current directory.
 * From above the krudo root, which may have been found deeper down, it is
 * typed from there instead, and is kept as typed.
 */
const fileFromRoot = (typed: string, cwd: string, root: string): string => {
  const fromCwd = relativeTo(root, resolve(cwd, typed))
  return fromCwd === '' || fromCwd.startsWith('../') ? typed : fromCwd
}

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
  bindings: Parameters<typeof compileShims>[0]['bindings'],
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
// runWithConfig — the extracted orchestration loop
// ---------------------------------------------------------------------------

/**
 * Runs all packages in the workspace that have a krudo config.
 * Returns the overall exit code (0 = all passed, 1 = any failed).
 * Owns signal handler registration and the shim lock lifecycle.
 *
 * A package whose config is absent and has claims is skipped with a diagnostic.
 * A package with no claims and no config is silently skipped.
 * From before its first shim to its cleanup, each package carries a lock naming
 * this run, so that a second run on it is refused instead of deleting its shims.
 */
export const runWithConfig = (options: RunnerOptions): Promise<number> => {
  const {
    workspace,
    configByPkg,
    claimIndex,
    filter,
    runnerFilter,
    evidence,
    jsonMode = false,
    serviceBindings = []
  } = options

  return (async () => {
    let overallCode = 0
    // With --json, all non-JSON output goes to stderr.
    const announce = jsonMode ? err : out

    // ---------------------------------------------------------------------------
    // Service lifecycle: start services before the runner loop, close after.
    // ---------------------------------------------------------------------------
    let scope: Scope.Closeable | undefined

    const warnNoEnv = (binding: ServiceBinding<any>): void => {
      if (Object.keys(binding.env ?? {}).length === 0) {
        err(
          `krudo: service '${binding.tag.key}' started but has no env mappings — runners will not receive its output.`
        )
      }
    }

    const applyEnv = (binding: ServiceBinding<any>, ctx: Context.Context<any>): void => {
      let value: unknown
      try {
        value = Context.getUnsafe(ctx, binding.tag)
      } catch {
        // No value available (should not happen with a well-formed layer).
        return
      }
      for (const [envKey, extract] of Object.entries(binding.env ?? {})) {
        if (extract) process.env[envKey] = (extract as (v: unknown) => string)(value)
      }
    }

    if (serviceBindings.length > 0) {
      scope = Scope.makeUnsafe()
      for (const binding of serviceBindings) {
        warnNoEnv(binding)
        // Build the layer within the scope so finalisers run when scope closes.
        let ctx: Context.Context<any>
        try {
          ctx = await Effect.runPromise(Layer.buildWithScope(binding.layer, scope))
        } catch (cause: unknown) {
          const msg = cause instanceof Error ? cause.message : String(cause)
          throw new CliError({ message: `service '${binding.tag.key}' failed to start: ${msg}` })
        }
        // Apply env mappings so child processes inherit them.
        applyEnv(binding, ctx)
      }
    }

    try {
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
        const lockPath = join(pkg.path, SHIM_FOLDER, LOCK_FILE)
        if (isLiveLock(lockPath)) {
          const relLock = relativeTo(workspace.root, lockPath)
          throw new CliError({
            message: `another krudo run is active in ${pkg.dir || pkg.name} (lock: ${relLock}; delete it when no krudo run is)`
          })
        }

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
            const cfgFile = isVitest
              ? join(shim.shimDir, 'vitest.config.ts')
              : join(shim.shimDir, 'playwright.config.ts')
            const command = usesPnpm(workspace.root)
              ? isVitest
                ? ['pnpm', 'vitest', 'run', '--config', cfgFile]
                : ['pnpm', 'playwright', 'test', '--config', cfgFile]
              : isVitest
                ? ['npx', 'vitest', 'run', '--config', cfgFile]
                : ['npx', 'playwright', 'test', '--config', cfgFile]

            announce(`krudo: running ${shim.runner} (${relativeTo(workspace.root, shim.path)})`)

            const { promise: childPromise, child } = spawnWithEvidence(
              { command, cwd: pkg.path },
              evidence,
              undefined,
              jsonMode
            )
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
    } finally {
      // Close the service scope exactly once after all runners have exited.
      // This path runs whether runners completed normally, threw, or the process
      // receives SIGINT/SIGTERM (process.exit triggers finally before Node exits).
      if (scope !== undefined) {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
    }

    return overallCode
  })()
}

// ---------------------------------------------------------------------------
// orchestrate — config-path orchestration extracted from run.ts main
// ---------------------------------------------------------------------------

/** Options for {@link orchestrate}. */
export interface OrchestrateOptions {
  readonly workspace: Workspace
  readonly configByPkg: ReadonlyMap<string, ConfigResult>
  readonly fileFlag?: string | undefined
  readonly codeFilter?: string | undefined
  readonly runnerFlag?: 'vitest' | 'playwright' | undefined
  readonly jsonMode?: boolean | undefined
  /** The working directory, used for resolving file filters. */
  readonly cwd: string
}

/** Result returned by {@link orchestrate} after a config-path run. */
export type OrchestrateResult =
  { readonly exit: number; readonly collected?: undefined } | ({ readonly exit: number } & Collected)

/**
 * Builds the claim index, resolves filters, checks runnability, runs the
 * per-package orchestration loop, and returns the exit code together with the
 * collected evidence.
 *
 * Returns `{ exit: 2 }` early when a filter matches nothing or no claim is
 * runnable, or `{ exit: 1 }` when claims cannot be loaded.
 * Returns `{ exit: 0|1, evidence, unreadable }` after a normal run.
 */
export const orchestrate = async (options: OrchestrateOptions): Promise<OrchestrateResult> => {
  const { workspace, configByPkg, fileFlag, codeFilter, runnerFlag, jsonMode = false, cwd } = options

  const isAbsent_ = (result: ConfigResult): result is { readonly absent: true } =>
    !('bindings' in result) && 'absent' in result

  const claimIndex = await runEffect(index(workspace))

  if (claimIndex.errors.length > 0) {
    for (const error of claimIndex.errors) err(`krudo: could not load ${error.file}: ${error.message}`)
    return { exit: 1 }
  }

  let filter: { code?: string; file?: string } | undefined
  if (fileFlag !== undefined) {
    const file = fileFromRoot(fileFlag, cwd, claimIndex.root)
    const matched = claimIndex.claims.some((c) => claimMatchesFilter(c, { file }, claimIndex.root))
    if (!matched) {
      err(`krudo: no claim matches '${fileFlag}'`)
      return { exit: 2 }
    }
    filter = { file }
  } else if (codeFilter !== undefined) {
    const matched = claimIndex.claims.some((c) => claimMatchesFilter(c, { code: codeFilter }))
    if (!matched) {
      err(`krudo: no claim matches '${codeFilter}'`)
      return { exit: 2 }
    }
    filter = { code: codeFilter }
  }

  const selectedClaims: ReadonlyArray<RunnableClaim> = filter
    ? claimIndex.claims.filter((c) => claimMatchesFilter(c, filter, claimIndex.root))
    : claimIndex.claims

  const claimHasConfig = (c: RunnableClaim): boolean => {
    const pkgForClaim = workspace.packages.find((p) => claimBelongsToPackage(c.dir, p, workspace.root))
    if (!pkgForClaim) return false
    const cfg = configByPkg.get(pkgForClaim.path)
    return cfg !== undefined && !isAbsent_(cfg)
  }

  if (!selectedClaims.some(claimHasConfig)) {
    err('krudo: nothing to run: no selected claim is in a package with a krudo.config.ts')
    return { exit: 2 }
  }

  const isRunnable = (c: RunnableClaim): boolean => {
    const pkgForClaim = workspace.packages.find((p) => claimBelongsToPackage(c.dir, p, workspace.root))
    if (!pkgForClaim) return false
    const cfg = configByPkg.get(pkgForClaim.path)
    if (!cfg || isAbsent_(cfg)) return false
    return cfg.bindings.some(
      (b) =>
        (runnerFlag === undefined || b.runner === runnerFlag) &&
        b.tags.some((t) => c.executors.includes(t.key as string))
    )
  }

  if (!selectedClaims.some(isRunnable)) {
    if (runnerFlag !== undefined) {
      err(`krudo: nothing to run under ${runnerFlag}: no executor of the selected claims is bound to it`)
    } else {
      err('krudo: nothing to run: no executor of the selected claims is bound to a runner')
    }
    return { exit: 2 }
  }

  // Pre-flight lock check: refuse before writing anything.
  for (const pkg of workspace.packages) {
    const config = configByPkg.get(pkg.path)
    if (config !== undefined && !isAbsent_(config)) {
      const lockPath = join(pkg.path, SHIM_FOLDER, LOCK_FILE)
      if (isLiveLock(lockPath)) {
        const relLock = relativeTo(workspace.root, lockPath)
        throw new CliError({
          message: `another krudo run is active in ${pkg.dir || pkg.name} (lock: ${relLock}; delete it when no krudo run is)`
        })
      }
    }
  }

  const evidenceDir = await runEffect(openRun(workspace.root, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`))

  // Collect all service bindings from configs that carry them.
  const allServices: ReadonlyArray<ServiceBinding<any>> = [...configByPkg.values()].flatMap((c) =>
    'services' in c ? c.services : []
  )

  let code: number
  try {
    code = await runWithConfig({
      workspace,
      configByPkg,
      claimIndex,
      filter,
      runnerFilter: runnerFlag,
      evidence: evidenceDir,
      jsonMode,
      serviceBindings: allServices
    })
  } catch (error) {
    // Refused at a lock on a package reached after the pre-flight above.
    if (!(error instanceof CliError)) throw error
    rmSync(evidenceDir, { recursive: true, force: true })
    throw error
  }

  const collected = await runEffect(collect(workspace.root, evidenceDir, code === 0))
  return { exit: code, ...collected }
}
