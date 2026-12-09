import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import type { RunnerBinding } from '@krudo/core'
import { type Command, err, out, runEffect, splitAt, UsageError } from './command.js'
import { collect, type EvidenceError, type EvidenceFile, latestFile, openRun } from './evidence.js'
import { relativeTo, resolveWorkspace, type Workspace } from './workspace.js'
import { index, type Index } from './claims.js'
import { parseCode } from './codes.js'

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
const exitCode = (plan: Plan, evidence: string): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(plan.command[0]!, plan.command.slice(1), {
      cwd: plan.cwd,
      env: { ...process.env, KRUDO_EVIDENCE: evidence },
      stdio: 'inherit'
    })
    child.once('error', (error) => {
      err(`krudo: could not run ${plan.command.join(' ')}: ${error.message}`)
      resolve(1)
    })
    child.once('close', (code) => resolve(code ?? 1))
  })

// ---------------------------------------------------------------------------
// krudo.config.ts support
// ---------------------------------------------------------------------------

/** Loads a `krudo.config.ts` file from a package directory (compiled to JS in dist, or directly via tsx). */
const loadConfig = async (pkgPath: string): Promise<ReadonlyArray<RunnerBinding> | undefined> => {
  // Look for compiled JS first (dist/krudo.config.js), then raw TS (krudo.config.ts).
  const candidates = [
    join(pkgPath, 'dist', 'krudo.config.js'),
    join(pkgPath, 'krudo.config.js'),
    join(pkgPath, 'krudo.config.ts')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        const mod = await import(new URL(`file://${candidate}`).href)
        const cfg = (mod as { default?: unknown }).default
        if (Array.isArray(cfg)) return cfg as ReadonlyArray<RunnerBinding>
      } catch {
        // Not loadable — try the next.
      }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Shim generation
// ---------------------------------------------------------------------------

const SHIM_DIR = '.shims'

interface GeneratedShim {
  readonly path: string
  readonly runner: 'vitest' | 'playwright'
}

/**
 * Generates shim files for a package given its `krudo.config.ts` bindings
 * and an optional code/file filter. Returns the generated shim paths and
 * a cleanup function.
 */
const generateShims = (
  pkgPath: string,
  bindings: ReadonlyArray<RunnerBinding>,
  claimIndex: Index,
  filter: { code?: string; file?: string } | undefined
): { shims: ReadonlyArray<GeneratedShim>; cleanup: () => void } => {
  // Place shims inside krudo/ so existing runner globs (krudo/**/*.test.ts, krudo/**/*.browser.spec.ts) pick them up.
  const shimDir = join(pkgPath, 'krudo', SHIM_DIR)
  mkdirSync(shimDir, { recursive: true })

  // Determine which requirements to include.
  let claims = claimIndex.claims.filter((c) => c.dir === relativeTo(claimIndex.root, pkgPath) || c.dir === '')

  if (filter?.code) {
    claims = claims.filter((c) => c.code === filter.code || c.id === filter.code)
  } else if (filter?.file) {
    const absFile = resolve(pkgPath, filter.file)
    const relFile = relativeTo(claimIndex.root, absFile)
    claims = claims.filter((c) => c.file === relFile || c.file === filter.file)
  }

  // Build a map: tagKey → requirement export names
  const tagRequirements = new Map<string, Array<string>>()
  for (const binding of bindings) {
    for (const tag of binding.tags) {
      tagRequirements.set(tag.key, [])
    }
  }

  // Group requirements by their parent feature export name.
  // The feature must be re-exported from the same index file.
  type FeatureGroup = { featureExport: string; requirementExports: Array<string> }
  const byFeature = new Map<string, FeatureGroup>()
  for (const claim of claims) {
    // Find the matching feature export from the index.
    const feat = claimIndex.features.find((f) => f.name === claim.feature)
    const featureExport = feat?.export ?? 'Cart' // fall back gracefully
    if (!byFeature.has(featureExport)) {
      byFeature.set(featureExport, { featureExport, requirementExports: [] })
    }
    byFeature.get(featureExport)!.requirementExports.push(claim.export)
  }

  const featureExportNames = [...new Set([...byFeature.values()].map((g) => g.featureExport))]
  const requirementNames = claims.map((c) => c.export)
  const allExports = [...featureExportNames, ...requirementNames]

  const shims: Array<GeneratedShim> = []

  for (const binding of bindings) {
    if (requirementNames.length === 0) continue

    // Relative path back to the krudo/index.ts from the shim dir.
    const indexPath = relativeTo(shimDir, join(pkgPath, 'krudo', 'index.js'))
    const configPath = relativeTo(shimDir, join(pkgPath, 'krudo.config.js'))
    const ext = binding.runner === 'vitest' ? '.test.ts' : '.browser.spec.ts'
    const shimFile = join(shimDir, `krudo-${binding.runner}${ext}`)

    const tagKeys = binding.tags.map((t) => JSON.stringify(t.key))
    const tagSet = `new Set([${tagKeys.join(', ')}])`
    // Build one register() call per feature group, passing the tag set so plan() skips cross-runner executors.
    const registerCalls = [...byFeature.values()]
      .map(
        (g) =>
          `  if (binding) register(${g.featureExport}, [${g.requirementExports.join(', ')}], { executors: binding.executors, tags: ${tagSet} })`
      )
      .join('\n')

    const content = `// AUTO-GENERATED by krudo run — do not edit
import { register } from '@krudo/${binding.runner}'
import config from '${configPath}'
import { ${allExports.join(', ')} } from '${indexPath}'

const binding = config.find(b => b.tags.some(t => ${tagKeys.map((k) => `t.key === ${k}`).join(' || ')}))
${registerCalls}
`
    writeFileSync(shimFile, content, 'utf8')

    // Write a runner-specific config that includes only the shim, so the project's existing
    // test globs don't pull in the regular test files alongside it.
    if (binding.runner === 'vitest') {
      const vitestCfg = join(shimDir, 'vitest.config.ts')
      writeFileSync(
        vitestCfg,
        `import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { include: [${JSON.stringify(shimFile)}] } })\n`,
        'utf8'
      )
    } else {
      const pwCfg = join(shimDir, 'playwright.config.ts')
      writeFileSync(
        pwCfg,
        `import { defineConfig } from '@playwright/test'\nexport default defineConfig({ testDir: ${JSON.stringify(shimDir)}, testMatch: ${JSON.stringify(basename(shimFile))}, fullyParallel: false, workers: 1, reporter: 'list', use: { headless: true } })\n`,
        'utf8'
      )
    }

    shims.push({ path: shimFile, runner: binding.runner })
  }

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

/** Runs the tests with evidence on, then gathers what the runners recorded. */
export const execute = (
  workspace: Workspace,
  command: ReadonlyArray<string> | undefined,
  cwdOverride?: string
): Effect.Effect<RunResult, EvidenceError> =>
  Effect.gen(function* () {
    const plan = command === undefined ? defaultPlan(workspace) : { command, cwd: cwdOverride ?? workspace.root }
    const dir = yield* openRun(workspace.root, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    const where = plan.cwd === workspace.root ? '' : ` in ${relativeTo(workspace.root, plan.cwd)}`
    out(`krudo: running ${plan.command.join(' ')}${where}`)
    const code = yield* Effect.promise(() => exitCode(plan, dir))
    const { evidence, unreadable } = yield* collect(workspace.root, dir, code === 0)
    return { code, evidence, unreadable }
  })

/**
 * Runs via `krudo.config.ts`: generates shims per runner, runs them sequentially,
 * collects evidence, and cleans up. Supports `--file` and `<code>` filters.
 */
const executeWithConfig = (
  workspace: Workspace,
  bindings: ReadonlyArray<RunnerBinding>,
  claimIndex: Index,
  filter: { code?: string; file?: string } | undefined,
  runnerFilter: 'vitest' | 'playwright' | undefined,
  evidence: string
): Promise<number> =>
  (async () => {
    let overallCode = 0

    for (const pkg of workspace.packages) {
      const { shims, cleanup } = generateShims(pkg.path, bindings, claimIndex, filter)
      try {
        const toRun = runnerFilter ? shims.filter((s) => s.runner === runnerFilter) : shims

        for (const shim of toRun) {
          const isVitest = shim.runner === 'vitest'
          const shimDir = dirname(shim.path)
          const cfgFile = isVitest ? join(shimDir, 'vitest.config.ts') : join(shimDir, 'playwright.config.ts')
          const command = usesPnpm(workspace.root)
            ? isVitest
              ? ['pnpm', 'vitest', 'run', '--config', cfgFile]
              : ['pnpm', 'playwright', 'test', '--config', cfgFile]
            : isVitest
              ? ['npx', 'vitest', 'run', '--config', cfgFile]
              : ['npx', 'playwright', 'test', '--config', cfgFile]

          out(`krudo: running ${shim.runner} (${relativeTo(workspace.root, shim.path)})`)
          const code = await exitCode({ command, cwd: pkg.path }, evidence)
          if (code !== 0) overallCode = code
        }
      } finally {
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
each runner sequentially, and cleans the shims up afterwards.

Usage:
  krudo run [--root <dir>] [--json] [package] [<code>] [-- <command>]
  krudo run [--root <dir>] [--json] [--file <file>] [--runner vitest|playwright] [package]

Options:
  --root <dir>              The workspace root. Default: found upward from the current directory
  --json                    Print the evidence as JSON instead of a summary
  --file <file>             Run only the requirements in this file (interim, no config needed)
  --runner vitest|playwright  Restrict to one runner (requires krudo.config.ts)
  <code>                    A claim code to run, e.g. CART-R.add-to-cart (requires krudo.config.ts)
  package                   A package name or a path, to run that package only
  -- <command>              The test command to run (bypasses config and shim generation)

Exit codes: the test command's, or 1 when no evidence was recorded.

Example:
  $ krudo run
  $ krudo run CART-R.add-to-cart
  $ krudo run CART-F.shopping-cart --runner vitest
  $ krudo run --file krudo/CART-R001.add-to-cart.ts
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

    const workspace = await runEffect(resolveWorkspace({ start: cwd, root, target: pkgTarget }))

    // If a passthrough command is given, bypass config entirely.
    if (command.length > 0) {
      const result = await runEffect(execute(workspace, command))
      return finishRun(result, isJson, workspace.root)
    }

    // If --file is given, run against that file directly with the detected runner.
    if (fileFlag !== undefined) {
      const absFile = resolve(cwd, fileFlag)
      const isPlaywright = absFile.includes('.spec.') || fileFlag.includes('.spec.')
      const runner = (runnerFlag as 'vitest' | 'playwright' | undefined) ?? (isPlaywright ? 'playwright' : 'vitest')
      // Run from the package directory using `pnpm exec` so the local binary is found.
      const pkgPath = workspace.packages[0]?.path ?? workspace.root
      const runCmd = usesPnpm(workspace.root)
        ? runner === 'vitest'
          ? ['pnpm', 'exec', 'vitest', 'run', absFile]
          : ['pnpm', 'exec', 'playwright', 'test', absFile]
        : runner === 'vitest'
          ? ['npx', 'vitest', 'run', absFile]
          : ['npx', 'playwright', 'test', absFile]
      const fileResult = await runEffect(execute(workspace, runCmd, pkgPath))
      return finishRun(fileResult, isJson, workspace.root)
    }

    // Try krudo.config.ts.
    let bindings: ReadonlyArray<RunnerBinding> | undefined
    for (const pkg of workspace.packages) {
      bindings = await loadConfig(pkg.path)
      if (bindings) break
    }

    if (bindings) {
      // Build a claim index so shim generation knows which exports to include.
      const claimIndex = await runEffect(index(workspace))
      const filter: { code?: string; file?: string } | undefined = codeFilter ? { code: codeFilter } : undefined

      const evidenceDir_ = await runEffect(
        openRun(workspace.root, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`)
      )
      const code = await executeWithConfig(
        workspace,
        bindings,
        claimIndex,
        filter,
        runnerFlag as 'vitest' | 'playwright' | undefined,
        evidenceDir_
      )
      const { evidence, unreadable } = await runEffect(collect(workspace.root, evidenceDir_, code === 0))
      const result: RunResult = { code, evidence, unreadable }
      return finishRun(result, isJson, workspace.root)
    }

    // Fall back to the default plan.
    if (codeFilter) {
      err('krudo: a code filter requires krudo.config.ts — add one to the package, or use -- <command>')
      return 2
    }
    const result = await runEffect(execute(workspace, undefined))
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
