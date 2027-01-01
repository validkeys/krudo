import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Effect } from 'effect'
import {
  DomainTypeId,
  FeatureTypeId,
  RequirementTypeId,
  SystemTypeId,
  collectApplications,
  type Domain,
  type Feature,
  type Requirement,
  type System,
  requirementPath
} from '@krudo/core'
import { type Command, parse, runEffect, UsageError } from './command.js'
import { readLatest } from './evidence.js'
import { emit, type Verb } from './verb.js'
import { head, quiet, cmd as styleCmd, caution } from './style.js'
import {
  claimFiles,
  relativeTo,
  resolveWorkspace,
  type Workspace,
  type WorkspacePackage,
  type WorkspaceError
} from './workspace.js'
import { readClaimSource, type ClaimFileSource } from './source.js'

/** A claim: one exported requirement. */
export interface Claim {
  /** The stable dot-path identity, e.g. `"shopping-cart.i-can-add-a-product"`. */
  readonly id: string
  /**
   * The frozen global code, e.g. `"CART-R.add-to-cart"`.
   * Present only when `meta.code` is set on the requirement.
   */
  readonly code?: string | undefined
  /**
   * The frozen global code of the parent feature, e.g. `"CART-F.shopping-cart"`.
   * Present only when `meta.code` is set on the parent feature.
   */
  readonly featureCode?: string | undefined
  /** The requirement's plain-text name. */
  readonly name: string
  /** The parent feature's plain-text name. */
  readonly feature: string
  /** The parent domain's plain-text name, if any. */
  readonly domain: string | undefined
  /** The parent system's plain-text name, if any. */
  readonly system: string | undefined
  /** The name the requirement is exported under. */
  readonly export: string
  /** The feature file, relative to the krudo root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the krudo root. Empty: the krudo root is the one unit. */
  readonly dir: string
  /**
   * The givens by the identifier names at the `requirement(...)` call site, in
   * argument order; null when an argument is not a plain identifier (an inline
   * `given(...)` call or a spread). An aliased import is named by its local alias.
   */
  readonly givens: ReadonlyArray<string | null>
  /** How many executors are piped onto the requirement where it is exported. */
  readonly registrationCount: number
  /**
   * The tag keys of the executors piped onto the requirement where it is exported,
   * in order. Used by shim generation to skip features that have no executor for
   * the runner being bound.
   */
  readonly executors: ReadonlyArray<string>
  /** Metadata attached to the requirement. */
  readonly meta: {
    readonly description?: string | undefined
    readonly tickets?: ReadonlyArray<string> | undefined
    readonly outcome?: 'fulfilled' | 'constrained' | undefined
    readonly code?: string | undefined
    readonly namespace?: string | undefined
  }
  /** The business context attached to the requirement, if any. */
  readonly context: string | undefined
  /**
   * Boundaries that are knowingly not proven, with reasons.
   * Present only when the lock has such a record for this claim.
   */
  readonly notProven?:
    ReadonlyArray<{ readonly boundary: string; readonly reason: string; readonly owner: string }> | undefined
}

/** A claim next to the verdict of the latest evidence on it. */
export type JudgedClaim = Claim & {
  /** True when the last run passed the claim at every boundary that ran it and missed none: todo and skipped boundaries (intentionally not run, or excluded by design) do not block proven. */
  readonly proven: boolean
}

/** The claims of a workspace, each with its verdict. */
export type JudgedIndex = Omit<Index, 'claims'> & { readonly claims: ReadonlyArray<JudgedClaim> }

/** A feature exported from a feature file, whether or not it has requirements. */
export interface FeatureExport {
  /** The stable dot-path identity, e.g. `"shopping-cart"`: what its requirements' ids start with. */
  readonly id: string
  /**
   * The frozen global code, e.g. `"CART-F.shopping-cart"`.
   * Present only when `meta.code` is set on the feature.
   */
  readonly code?: string | undefined
  /**
   * The namespace, e.g. `"CART"`.
   * Present only when `meta.namespace` is set on the feature.
   */
  readonly namespace?: string | undefined
  /** The feature's plain-text name. */
  readonly name: string
  /** The parent domain's plain-text name, if any. */
  readonly domain: string | undefined
  /** The parent system's plain-text name, if any. */
  readonly system: string | undefined
  /** The name the feature is exported under. */
  readonly export: string
  /** The feature file, relative to the krudo root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the krudo root. Empty: the krudo root is the one unit. */
  readonly dir: string
  /** The business context attached to the feature, if any. */
  readonly context: string | undefined
  /**
   * The `.key` strings of application tags declared on this feature (or its ancestors
   * at the time the feature was loaded). Used by the `missing-application-declaration`
   * lint rule to advise when services are configured but no applications are declared.
   */
  readonly applications?: ReadonlyArray<string> | undefined
}

/** A system exported from a feature file, whether or not it has claims. */
export interface SystemExport {
  /** The stable dot-path identity, e.g. `"shop"`: what its requirements' ids start with. */
  readonly id: string
  /** The system's plain-text name. */
  readonly name: string
  /** The name the system is exported under. */
  readonly export: string
  /** The feature file, relative to the krudo root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the krudo root. Empty: the krudo root is the one unit. */
  readonly dir: string
  /** The business context attached to the system, if any. */
  readonly context: string | undefined
}

/** A domain exported from a feature file, whether or not it has claims. */
export interface DomainExport {
  /** The stable dot-path identity, e.g. `"shop.checkout"`: what its requirements' ids start with. */
  readonly id: string
  /** The domain's plain-text name. */
  readonly name: string
  /** The parent system's plain-text name, if any. */
  readonly system: string | undefined
  /** The name the domain is exported under. */
  readonly export: string
  /** The feature file, relative to the krudo root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the krudo root. Empty: the krudo root is the one unit. */
  readonly dir: string
  /** The business context attached to the domain, if any. */
  readonly context: string | undefined
}

/** A feature file that could not be loaded. */
export interface LoadError {
  /** The file, relative to the krudo root. */
  readonly file: string
  readonly message: string
}

/** The claims of a workspace. */
export interface Index {
  readonly root: string
  readonly claims: ReadonlyArray<Claim>
  /** The features exported from feature files. A claim's parent feature is among them only if it is exported. */
  readonly features: ReadonlyArray<FeatureExport>
  /** Feature files that could not be loaded. Their claims are missing from `claims`. */
  readonly errors: ReadonlyArray<LoadError>
  /** The systems exported from feature files. A system declared elsewhere is not seen. */
  readonly systems: ReadonlyArray<SystemExport>
  /** The domains exported from feature files. A domain declared elsewhere is not seen. */
  readonly domains: ReadonlyArray<DomainExport>
}

/**
 * The fields run.ts needs to generate and filter shims.
 * Claim satisfies this type.
 */
export type RunnableClaim = Pick<
  Claim,
  'id' | 'code' | 'featureCode' | 'dir' | 'file' | 'export' | 'executors' | 'package'
>

/**
 * The fields lint.ts and done.ts need to audit the claim hierarchy.
 * Claim satisfies this type.
 */
export type AuditableClaim = Pick<
  Claim,
  | 'id'
  | 'file'
  | 'dir'
  | 'meta'
  | 'context'
  | 'system'
  | 'domain'
  | 'feature'
  | 'name'
  | 'package'
  | 'code'
  | 'registrationCount'
>

/** Loads a module from a file. The CLI goes through its TypeScript loader; tests may swap another in. */
export type Loader = (file: string) => Promise<unknown>

const load: Loader = (file) => import(pathToFileURL(file).href)

/** True when the text declares `export const <name> = `. A re-export is not a declaration. */
const declaresExportFromText = (text: string, exportName: string): boolean =>
  // Simple regex: looks for `export const <name>` or `export function <name>` etc.
  // This is intentionally loose — the same approach claimFiles uses to detect constructors.
  new RegExp(`\\bexport\\s+const\\s+${exportName}\\b`).test(text)

/** Returns true when value is a Feature node exported from @krudo/core. */
export const isFeature = (value: unknown): value is Feature =>
  typeof value === 'object' && value !== null && FeatureTypeId in value

/** Returns true when value is a Requirement node exported from @krudo/core. */
export const isRequirement = (value: unknown): value is Requirement =>
  typeof value === 'object' && value !== null && RequirementTypeId in value

const isSystem = (value: unknown): value is System =>
  typeof value === 'object' && value !== null && SystemTypeId in value

const isDomain = (value: unknown): value is Domain =>
  typeof value === 'object' && value !== null && DomainTypeId in value

// The same segments a requirement's id is built from, so a feature and its claims can be matched.
const featurePath = (feature: Feature): string =>
  [feature.parent?.parent?.slug, feature.parent?.slug, feature.slug].filter((s) => s !== undefined).join('.')

// The leading segments of that id, so a domain's features and claims can be matched.
const domainPath = (domain: Domain): string =>
  [domain.parent?.slug, domain.slug].filter((s) => s !== undefined).join('.')

type Loaded =
  | { readonly file: string; readonly exports: ReadonlyArray<readonly [string, unknown]> }
  | { readonly file: string; readonly error: string }

// A file that fails to load is reported in the index; it must not take the other claims down with it.
const loadAll = (files: ReadonlyArray<string>, loader: Loader): Effect.Effect<ReadonlyArray<Loaded>, never> =>
  Effect.forEach(
    files,
    (file) =>
      Effect.promise(() =>
        loader(file).then(
          (module): Loaded => ({ file, exports: Object.entries(module as Record<string, unknown>) }),
          (error: unknown): Loaded => ({ file, error: error instanceof Error ? error.message : String(error) })
        )
      ),
    { concurrency: 4 }
  )

interface PackageIndex {
  readonly claims: ReadonlyArray<Claim>
  readonly features: ReadonlyArray<FeatureExport>
  readonly errors: ReadonlyArray<LoadError>
  readonly systems: ReadonlyArray<SystemExport>
  readonly domains: ReadonlyArray<DomainExport>
}

const indexPackage = (
  root: string,
  pkg: WorkspacePackage,
  loader: Loader
): Effect.Effect<PackageIndex, WorkspaceError> =>
  Effect.gen(function* () {
    const files = yield* claimFiles(pkg.path)
    const loaded = yield* loadAll(files, loader)
    // Read each loaded file's text once and parse it once; bestFile and the
    // given lookup below share both caches. A file whose exports failed to load
    // is skipped (its error is already reported), and a file that cannot be
    // read counts as not declaring anything.
    const texts = new Map<string, string>()
    const sources = new Map<string, ClaimFileSource>()
    for (const entry of loaded) {
      if ('error' in entry) continue
      let text: string
      try {
        text = readFileSync(entry.file, 'utf8')
      } catch {
        continue
      }
      texts.set(entry.file, text)
      sources.set(entry.file, readClaimSource(entry.file, text))
    }
    const claims: Array<Claim> = []
    const features: Array<FeatureExport> = []
    const errors: Array<LoadError> = []
    const systems: Array<SystemExport> = []
    const domains: Array<DomainExport> = []

    // For each node, collect all (file, exportName) pairs it appears in, in sorted-path order.
    // The declaring file is the first (sorted) that has `export const <exportName> = `.
    // This is what the index uses: a re-exporting file does not shadow the declaring file.
    type Candidate = { readonly absFile: string; readonly relFile: string; readonly exportName: string }
    const reqCandidates = new Map<Requirement, Array<Candidate>>()
    const featCandidates = new Map<Feature, Array<Candidate>>()
    const sysCandidates = new Map<System, Array<Candidate>>()
    const domCandidates = new Map<Domain, Array<Candidate>>()

    for (const entry of loaded) {
      const file = relativeTo(root, entry.file)
      if ('error' in entry) {
        errors.push({ file, message: entry.error })
        continue
      }
      for (const [exportName, value] of entry.exports) {
        const c: Candidate = { absFile: entry.file, relFile: file, exportName }
        if (isRequirement(value)) {
          if (!reqCandidates.has(value)) reqCandidates.set(value, [])
          reqCandidates.get(value)!.push(c)
        } else if (isFeature(value)) {
          if (!featCandidates.has(value)) featCandidates.set(value, [])
          featCandidates.get(value)!.push(c)
        } else if (isSystem(value)) {
          if (!sysCandidates.has(value)) sysCandidates.set(value, [])
          sysCandidates.get(value)!.push(c)
        } else if (isDomain(value)) {
          if (!domCandidates.has(value)) domCandidates.set(value, [])
          domCandidates.get(value)!.push(c)
        }
      }
    }

    // loadAll completes in any order under concurrency 4; the sort makes
    // bestFile's first-declared win, and its single-candidate fallback,
    // deterministic.
    const byFile = (a: Candidate, b: Candidate): number => (a.absFile < b.absFile ? -1 : a.absFile > b.absFile ? 1 : 0)
    for (const candidates of reqCandidates.values()) candidates.sort(byFile)
    for (const candidates of featCandidates.values()) candidates.sort(byFile)
    for (const candidates of sysCandidates.values()) candidates.sort(byFile)
    for (const candidates of domCandidates.values()) candidates.sort(byFile)

    // Given a list of candidates for a node, return the first that declares the node
    // (has `export const <name> = ...`), or the first overall when none declares it.
    const bestFile = (candidates: ReadonlyArray<Candidate>): Candidate => {
      for (const c of candidates) {
        const text = texts.get(c.absFile)
        if (text !== undefined && declaresExportFromText(text, c.exportName)) return c
      }
      return candidates[0]!
    }

    for (const [value, candidates] of reqCandidates) {
      const best = bestFile(candidates)
      const { relFile: file, exportName } = best
      // The givens by the identifier names at the requirement(...) call site in
      // the declaring file's source. When the parsed claim cannot be matched —
      // the export was built by a helper, or a spread reordered the arguments —
      // every position stays unnamed rather than misaligned.
      const source = sources.get(best.absFile)
      const parsed = source && 'claims' in source ? source.claims.find((s) => s.export === exportName) : undefined
      const givens =
        parsed && parsed.givens.length === value.givens.length ? parsed.givens : value.givens.map((): null => null)
      claims.push({
        id: requirementPath(value),
        code: value.meta.code,
        // The parent feature's code, so run.ts can filter by feature code without
        // loading the feature index separately.
        featureCode: value.parent.meta.code,
        name: value.name,
        feature: value.parent.name,
        domain: value.parent.parent?.name,
        system: value.parent.parent?.parent?.name,
        export: exportName,
        file,
        package: pkg.name,
        dir: pkg.dir,
        givens,
        registrationCount: value.registrations.length,
        // The tag key of each executor, in order, for use by shim generation.
        executors: value.registrations.map((r) => r.tag.key as string),
        meta: value.meta,
        context: value.context
      })
    }

    for (const [value, candidates] of featCandidates) {
      const { relFile: file, exportName } = bestFile(candidates)
      // Collect application keys from this feature and its ancestors.
      const apps = collectApplications([value])
      features.push({
        id: featurePath(value),
        code: value.meta.code,
        namespace: value.meta.namespace,
        name: value.name,
        domain: value.parent?.name,
        system: value.parent?.parent?.name,
        export: exportName,
        file,
        package: pkg.name,
        dir: pkg.dir,
        context: value.context,
        applications: apps.length > 0 ? apps.map((a) => a.key as string) : undefined
      })
    }

    for (const [value, candidates] of sysCandidates) {
      const { relFile: file, exportName } = bestFile(candidates)
      systems.push({
        id: value.slug,
        name: value.name,
        export: exportName,
        file,
        package: pkg.name,
        dir: pkg.dir,
        context: value.context
      })
    }

    for (const [value, candidates] of domCandidates) {
      const { relFile: file, exportName } = bestFile(candidates)
      domains.push({
        id: domainPath(value),
        name: value.name,
        system: value.parent?.name,
        export: exportName,
        file,
        package: pkg.name,
        dir: pkg.dir,
        context: value.context
      })
    }

    return { claims, features, errors, systems, domains }
  })

/** Indexes the claims of a workspace by loading its feature files. Nothing is run. */
export const index = (workspace: Workspace, loader: Loader = load): Effect.Effect<Index, WorkspaceError> =>
  Effect.gen(function* () {
    const parts = yield* Effect.forEach(workspace.packages, (pkg) => indexPackage(workspace.root, pkg, loader))
    return {
      root: workspace.root,
      claims: parts.flatMap((part) => part.claims),
      features: parts.flatMap((part) => part.features),
      errors: parts.flatMap((part) => part.errors),
      systems: parts.flatMap((part) => part.systems),
      domains: parts.flatMap((part) => part.domains)
    }
  })

/** The claims as text, grouped by system › domain › feature › requirement. */
export const format = (indexed: Index): string => {
  // A claim file that is there and could not be loaded is an error, not an empty repository: the verb names it.
  if (indexed.claims.length === 0 && indexed.errors.length === 0) {
    return [
      'No claims yet: no claim file of this workspace states a requirement.',
      '',
      'Start with krudo add feature "<name>" --namespace <NS>, then krudo add requirement "<a sentence>" --feature "<name>" for each one.'
    ].join('\n')
  }
  const lines: Array<string> = []

  // Group by dir first (package boundary), then by system/domain/feature tree.
  const byDir = new Map<string, ReadonlyArray<Claim>>()
  for (const claim of indexed.claims) {
    byDir.set(claim.dir, [...(byDir.get(claim.dir) ?? []), claim])
  }

  for (const [dir, claims] of byDir) {
    // The krudo root is the one unit, so its header is its package name alone.
    lines.push('', head(dir === '' ? (claims[0]?.package ?? '') : `${dir}  ${claims[0]?.package ?? ''}`))

    // Build a tree: system → domain → feature → requirements
    type Tree = Map<string | undefined, Map<string | undefined, Map<string, Array<Claim>>>>
    const tree: Tree = new Map()
    for (const claim of claims) {
      if (!tree.has(claim.system)) tree.set(claim.system, new Map())
      const domMap = tree.get(claim.system)!
      if (!domMap.has(claim.domain)) domMap.set(claim.domain, new Map())
      const featMap = domMap.get(claim.domain)!
      if (!featMap.has(claim.feature)) featMap.set(claim.feature, [])
      featMap.get(claim.feature)!.push(claim)
    }

    for (const [sys, domMap] of tree) {
      if (sys !== undefined) lines.push(`  ${head(sys)}`)
      for (const [dom, featMap] of domMap) {
        const domIndent = sys !== undefined ? '    ' : '  '
        if (dom !== undefined) lines.push(`${domIndent}${head(dom)}`)
        for (const [feat, reqs] of featMap) {
          const featIndent = dom !== undefined ? domIndent + '  ' : domIndent
          lines.push(`${featIndent}${styleCmd(feat)}`)
          for (const claim of reqs) {
            const reqIndent = featIndent + '  '
            const givens = claim.givens.map((g) => g ?? '?')
            const outcomeTag =
              claim.meta.outcome === 'constrained'
                ? caution(` [${claim.meta.outcome}]`)
                : claim.meta.outcome !== undefined
                  ? quiet(` [${claim.meta.outcome}]`)
                  : ''
            const ticketTag = claim.meta.tickets?.length ? quiet(` (${claim.meta.tickets.join(', ')})`) : ''
            const meta = quiet(`  (${claim.export}${givens.length === 0 ? '' : `, given ${givens.join(', ')}`})`)
            lines.push(`${reqIndent}${claim.name}${outcomeTag}${ticketTag}${meta}`)
            if (claim.notProven && claim.notProven.length > 0) {
              for (const np of claim.notProven) {
                lines.push(`${reqIndent}  ${quiet(`not proven at ${np.boundary} (${np.reason}, owner: ${np.owner})`)}`)
              }
            }
          }
        }
      }
    }
  }
  return lines.join('\n')
}

/**
 * The verb for `krudo claims`. The daemon and the MCP door call this directly;
 * the CLI calls it and passes the result to `emit`.
 */
/** The verb for `krudo claims`: the index, each claim with the verdict of the latest evidence. */
export const claimsVerb: Verb<JudgedIndex> = {
  name: 'claims',
  run: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'claims takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )
    const indexed = await runEffect(index(workspace))
    // Whether a claim is proven is the rule of "krudo done", read against the
    // evidence of the last run. claims.ts follows that rule through isProven,
    // the single source of truth. done.ts reads this file, so it is loaded here.
    const { judge, isProven } = await import('./done.js')
    const verdict = judge(indexed.claims, readLatest(workspace.root))
    const claims: ReadonlyArray<JudgedClaim> = indexed.claims.map((claim, i) => ({
      ...claim,
      proven: isProven(verdict.claims[i]!)
    }))
    const diagnostics = indexed.errors.map((error) => `krudo: could not load ${error.file}: ${error.message}`)
    return {
      exit: indexed.errors.length === 0 ? 0 : 1,
      result: { ...indexed, claims },
      text: format(indexed),
      diagnostics
    }
  }
}

/** `krudo claims`: what the repository says its software does. */
export const claims: Command = {
  name: 'claims',
  summary: 'List the claims: each requirement, its feature hierarchy and its givens',
  help: `krudo claim list: list the claims a repository makes

A claim is a requirement. Its name is a sentence a business person would say,
grouped under a feature, optionally under a domain and system. krudo reads
claim files: every *.feature.ts file, and every other .ts file that imports
system, domain, feature, or requirement from @krudo/core. They are data until
registered, so nothing runs. No model is called.

With --json, each claim also says whether it is proven: the rule of "krudo
done", read against the evidence of the last run. A claim is proven when that
run passed it at every boundary that ran it and missed none. A boundary that
is todo (intentionally not run) or skipped (excluded by design) does not
block proven.

Usage:
  krudo claim list [--root <dir>] [--json] [package]

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        The krudo root: a package name, or a path relative to the current directory.
                It must use krudo, or be the repository root

Scope: the repository is one unit. krudo keeps one folder, krudo/, at its root;
a krudo folder kept deeper down is found from inside it.
Exit codes: 0, or 1 when a claim file could not be loaded.

Example:
  $ krudo claim list --json
  {
    "root": "/repo",
    "claims": [
      {
        "id": "shopping-cart.i-can-add-a-product-to-my-shopping-cart",
        "name": "I can add a product to my shopping cart",
        "feature": "Shopping cart",
        "domain": null,
        "system": null,
        "export": "addToCart",
        "file": "krudo/CART-R.add-to-cart.ts",
        "package": "@krudo/example-cart",
        "dir": "",
        "givens": ["shopper", "cart"],
        "meta": {},
        "context": "A signed-in shopper adds a product to their cart.",
        "proven": true
      }
    ],
    "errors": []
  }`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    const result = await claimsVerb.run(args, cwd)
    return emit(result, parsed.json)
  }
}
