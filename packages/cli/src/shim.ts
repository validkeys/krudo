import { basename, join, relative, sep } from 'node:path'
import { resolve } from 'node:path'
import type { RunnerBinding } from '@krudo/core'
import type { Index, RunnableClaim } from './claims.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The compiled text sources for one runner binding's shim and its runner config. */
export interface ShimSource {
  /** Absolute path where the shim TypeScript file should be written. */
  readonly shimFile: string
  /** The TypeScript source text of the shim. */
  readonly text: string
  /** Absolute path where the runner config should be written. */
  readonly configFile: string
  /** The TypeScript source text of the runner config. */
  readonly configText: string
  readonly runner: 'vitest' | 'playwright'
  readonly shimDir: string
}

/** Options for {@link compileShims}. */
export interface CompileShimsOptions {
  /** Absolute path of the package directory. */
  readonly pkgPath: string
  /** Runner bindings from the package's `krudo.config.ts`. */
  readonly bindings: ReadonlyArray<RunnerBinding>
  /** Absolute path to the `krudo.config` file that was loaded. */
  readonly configFile: string
  /** The workspace claim index. */
  readonly claimIndex: Index
  /**
   * Optional filter. When present, only claims whose `code`, `featureCode`, or `id`
   * matches `code`, or whose `file` matches `file`, are included.
   */
  readonly filter?: { readonly code?: string; readonly file?: string } | undefined
}

// ---------------------------------------------------------------------------
// Internal helpers (mirrors of helpers in run.ts)
// ---------------------------------------------------------------------------

// Convert an absolute path to a POSIX-relative specifier from `from`.
const relativeTo = (from: string, to: string): string => relative(from, to).split(sep).join('/')

// The leading dot-path segments that identify a claim's feature.
const featureDotPath = (id: string): string => id.slice(0, id.lastIndexOf('.'))

// A feature is scoped by package directory and dot-path.
const featureGroupKey = (dir: string, dotPath: string): string => JSON.stringify([dir, dotPath])

// The shim folder sits inside the package, in a dot-folder so runner globs
// (which typically expand **/*.test.ts) don't pick up its shims alongside the
// real test files.
const SHIM_FOLDER = '.krudo'

// ---------------------------------------------------------------------------
// claimMatchesFilter — the canonical filter predicate
// ---------------------------------------------------------------------------

/** A filter as passed to compileShims or used in pre-flight checks. */
export type ClaimFilter = { readonly code?: string; readonly codes?: ReadonlyArray<string>; readonly file?: string }

/** A minimal Claim-like shape required by the filter predicate. */
interface FilterableClaim {
  readonly code?: string | undefined
  readonly featureCode?: string | undefined
  readonly id: string
  readonly file: string
}

/**
 * Returns true when a claim satisfies the filter.
 * When `root` is provided, the file filter also checks `c.file === relative(root, resolve(root, filter.file))`.
 * When `root` is omitted, only the `endsWith` check is performed.
 *
 * This is the single source of truth for filter evaluation; callers must not
 * re-implement this predicate.
 */
export const claimMatchesFilter = (c: FilterableClaim, filter: ClaimFilter, root?: string): boolean => {
  if (filter.code) {
    return c.code === filter.code || c.featureCode === filter.code || c.id === filter.code
  }
  if (filter.codes && filter.codes.length > 0) {
    return filter.codes.some((code) => c.code === code || c.featureCode === code || c.id === code)
  }
  if (filter.file) {
    if (root !== undefined) {
      const absFile = resolve(root, filter.file)
      const relFile = relativeTo(root, absFile)
      return c.file === relFile || c.file.endsWith(filter.file)
    }
    return c.file.endsWith(filter.file)
  }
  return true
}

// ---------------------------------------------------------------------------
// compileShims
// ---------------------------------------------------------------------------

/**
 * Compiles shim sources for a package. Pure — no filesystem I/O.
 * Returns one ShimSource per binding that has at least one runnable claim.
 *
 * The filter evaluation logic lives here exclusively; callers must not
 * re-implement it.
 */
export const compileShims = (options: CompileShimsOptions): ReadonlyArray<ShimSource> => {
  const { pkgPath, bindings, configFile, claimIndex, filter } = options

  // Place shims in <package>/.krudo/ so they are hidden from runner globs
  // and isolated from the package's real source files.
  const shimDir = join(pkgPath, SHIM_FOLDER)

  // ---------------------------------------------------------------------------
  // Filter claims to this package
  // ---------------------------------------------------------------------------

  // A claim belongs to this package when its dir equals the package's dir
  // relative to the workspace root, or the package is the root (dir === '').
  const pkgDir = relativeTo(claimIndex.root, pkgPath)
  let claims: Array<RunnableClaim> = claimIndex.claims.filter((c) => c.dir === pkgDir || c.dir === '')

  // ---------------------------------------------------------------------------
  // Apply the user filter
  // ---------------------------------------------------------------------------

  if (filter) {
    claims = claims.filter((c) => claimMatchesFilter(c, filter, claimIndex.root))
  }

  if (claims.length === 0) return []

  // ---------------------------------------------------------------------------
  // Alias assignment: each claim gets a unique import alias _rN
  // ---------------------------------------------------------------------------

  // The alias is indexed by (file, export) so two files with the same export
  // name each get a distinct alias, and two exports from the same file do too.
  const aliasOf = new Map<string, string>()
  for (let i = 0; i < claims.length; i++) {
    aliasOf.set(claims[i]!.file + '\0' + claims[i]!.export, `_r${i}`)
  }
  const alias = (c: (typeof claims)[number]): string => aliasOf.get(c.file + '\0' + c.export)!

  // ---------------------------------------------------------------------------
  // Group claims by feature
  // ---------------------------------------------------------------------------

  type FeatureGroup = {
    readonly firstAlias: string
    readonly requirementAliases: Array<string>
    readonly executorKeys: ReadonlySet<string>
  }

  const byFeature = new Map<string, FeatureGroup>()
  for (const claim of claims) {
    const key = featureGroupKey(claim.dir, featureDotPath(claim.id))
    if (!byFeature.has(key)) {
      byFeature.set(key, { firstAlias: alias(claim), requirementAliases: [], executorKeys: new Set() })
    }
    const group = byFeature.get(key)!
    group.requirementAliases.push(alias(claim))
    for (const k of claim.executors) (group.executorKeys as Set<string>).add(k)
  }

  // ---------------------------------------------------------------------------
  // Compile one ShimSource per binding
  // ---------------------------------------------------------------------------

  const sources: Array<ShimSource> = []

  for (const binding of bindings) {
    const bindingTagKeys = new Set(binding.tags.map((t) => t.key as string))

    const runnableGroups = [...byFeature.entries()].filter(([, g]) =>
      [...g.executorKeys].some((k) => bindingTagKeys.has(k))
    )
    if (runnableGroups.length === 0) continue

    const runnableClaims = claims.filter((c) => {
      const groupKey = featureGroupKey(c.dir, featureDotPath(c.id))
      return runnableGroups.some(([k]) => k === groupKey)
    })
    if (runnableClaims.length === 0) continue

    // For krudo.config.ts the shim imports the .js extension (which the runner resolves
    // to the TypeScript file via its own loader). For .js files the shim imports the actual
    // file, since there is no TypeScript source for the runner to find.
    const configPath = configFile.endsWith('.ts')
      ? relativeTo(shimDir, join(pkgPath, 'krudo.config.js'))
      : relativeTo(shimDir, configFile)

    const ext = binding.runner === 'vitest' ? '.test.ts' : '.browser.spec.ts'
    const shimFile = join(shimDir, `krudo-${binding.runner}${ext}`)

    const tagKeys = binding.tags.map((t) => JSON.stringify(t.key))
    const tagSet = `new Set([${tagKeys.join(', ')}])`

    // One import line per distinct claim file; each export is renamed to its unique alias
    // so two files that export the same name do not cause a redeclaration in the shim.
    const importLines = [...new Set(runnableClaims.map((c) => c.file))]
      .map((file) => {
        const absFile = join(claimIndex.root, file)
        const spec = relativeTo(shimDir, absFile).replace(/\.ts$/, '.js')
        const specifiers = runnableClaims.filter((c) => c.file === file).map((c) => `${c.export} as ${alias(c)}`)
        return `import { ${specifiers.join(', ')} } from '${spec}'`
      })
      .join('\n')

    // Build one register() call per runnable feature group.
    const registerCalls = runnableGroups
      .map(
        ([, g]) =>
          `  if (binding) register(${g.firstAlias}.parent, [${g.requirementAliases.join(', ')}], { executors: binding.executors, tags: ${tagSet} })`
      )
      .join('\n')

    const text = `// AUTO-GENERATED by krudo run — do not edit
import { register } from '@krudo/${binding.runner}'
import config from '${configPath}'
${importLines}

const binding = config.runners.find(b => b.tags.some(t => ${tagKeys.map((k) => `t.key === ${k}`).join(' || ')}))
${registerCalls}
`

    // Runner-specific config text that includes only the shim. The per-test
    // timeouts sit above a red test's own waits: a browser act waiting on a
    // control that does not exist yet must fail and be recorded, not be
    // killed by the runner before it can record anything.
    let configText: string
    let configFile_: string
    if (binding.runner === 'vitest') {
      configFile_ = join(shimDir, 'vitest.config.ts')
      configText = `import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { include: [${JSON.stringify(shimFile)}], testTimeout: 90_000 }, resolve: { dedupe: ['vitest', '@effect/vitest', 'effect'] } })\n`
    } else {
      configFile_ = join(shimDir, 'playwright.config.ts')
      configText = `import { defineConfig } from '@playwright/test'\nexport default defineConfig({ testDir: ${JSON.stringify(shimDir)}, testMatch: ${JSON.stringify(basename(shimFile))}, fullyParallel: false, workers: 1, reporter: 'list', timeout: 120_000, use: { headless: true, actionTimeout: 5_000 } })\n`
    }

    sources.push({
      shimFile,
      text,
      configFile: configFile_,
      configText,
      runner: binding.runner,
      shimDir
    })
  }

  return sources
}
