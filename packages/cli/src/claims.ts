import { pathToFileURL } from 'node:url'
import { Context, Effect } from 'effect'
import {
  FeatureTypeId,
  RequirementTypeId,
  type Feature,
  type Requirement,
  type Given,
  requirementPath
} from '@krudo/core'
import { type Command, err, out, parse, runEffect, UsageError } from './command.js'
import {
  featureFiles,
  relativeTo,
  resolveWorkspace,
  type Workspace,
  type WorkspacePackage,
  type WorkspaceError
} from './workspace.js'

/** A claim: one exported requirement. */
export interface Claim {
  /** The stable dot-path identity, e.g. `"shopping-cart.i-can-add-a-product"`. */
  readonly id: string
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
  /** The feature file, relative to the workspace root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the workspace root. */
  readonly dir: string
  /** The givens by the names they are exported under; null for one exported from nowhere. */
  readonly givens: ReadonlyArray<string | null>
  /** How many executors are piped onto the requirement where it is exported. */
  readonly registrationCount: number
  /** Metadata attached to the requirement. */
  readonly meta: {
    readonly description?: string | undefined
    readonly tickets?: ReadonlyArray<string> | undefined
    readonly outcome?: 'fulfilled' | 'constrained' | undefined
  }
}

/** A feature exported from a feature file, whether or not it has requirements. */
export interface FeatureExport {
  /** The stable dot-path identity, e.g. `"shopping-cart"`: what its requirements' ids start with. */
  readonly id: string
  /** The feature's plain-text name. */
  readonly name: string
  /** The parent domain's plain-text name, if any. */
  readonly domain: string | undefined
  /** The parent system's plain-text name, if any. */
  readonly system: string | undefined
  /** The name the feature is exported under. */
  readonly export: string
  /** The feature file, relative to the workspace root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the workspace root. */
  readonly dir: string
}

/** A feature file that could not be loaded. */
export interface LoadError {
  /** The file, relative to the workspace root. */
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
}

/** Loads a module from a file. The CLI goes through its TypeScript loader; tests may swap another in. */
export type Loader = (file: string) => Promise<unknown>

const load: Loader = (file) => import(pathToFileURL(file).href)

const isFeature = (value: unknown): value is Feature =>
  typeof value === 'object' && value !== null && FeatureTypeId in value

const isRequirement = (value: unknown): value is Requirement =>
  typeof value === 'object' && value !== null && RequirementTypeId in value

const isGiven = (value: unknown): value is Given.Any => Context.isKey(value) && 'effect' in value

// The same segments a requirement's id is built from, so a feature and its claims can be matched.
const featurePath = (feature: Feature): string =>
  [feature.parent?.parent?.slug, feature.parent?.slug, feature.slug].filter((s) => s !== undefined).join('.')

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
}

const indexPackage = (
  root: string,
  pkg: WorkspacePackage,
  loader: Loader
): Effect.Effect<PackageIndex, WorkspaceError> =>
  Effect.gen(function* () {
    const files = yield* featureFiles(pkg.path)
    const loaded = yield* loadAll(files, loader)
    // A given is named by the export it is found under, in any feature file of its package.
    const givenNames = new Map<Given.Any, string>()
    for (const entry of loaded) {
      if ('exports' in entry) {
        for (const [name, value] of entry.exports) {
          if (isGiven(value)) givenNames.set(value, name)
        }
      }
    }
    const claims: Array<Claim> = []
    const features: Array<FeatureExport> = []
    const errors: Array<LoadError> = []
    // A requirement exported under a second name is one claim, not two: it is the same object.
    const seen = new Set<Requirement | Feature>()
    for (const entry of loaded) {
      const file = relativeTo(root, entry.file)
      if ('error' in entry) {
        errors.push({ file, message: entry.error })
        continue
      }
      for (const [exportName, value] of entry.exports) {
        if (isRequirement(value)) {
          if (seen.has(value)) continue
          seen.add(value)
          claims.push({
            id: requirementPath(value),
            name: value.name,
            feature: value.parent.name,
            domain: value.parent.parent?.name,
            system: value.parent.parent?.parent?.name,
            export: exportName,
            file,
            package: pkg.name,
            dir: pkg.dir,
            givens: value.givens.map((g) => givenNames.get(g) ?? null),
            registrationCount: value.registrations.length,
            meta: value.meta
          })
        } else if (isFeature(value)) {
          if (seen.has(value)) continue
          seen.add(value)
          features.push({
            id: featurePath(value),
            name: value.name,
            domain: value.parent?.name,
            system: value.parent?.parent?.name,
            export: exportName,
            file,
            package: pkg.name,
            dir: pkg.dir
          })
        }
      }
    }
    return { claims, features, errors }
  })

/** Indexes the claims of a workspace by loading its feature files. Nothing is run. */
export const index = (workspace: Workspace, loader: Loader = load): Effect.Effect<Index, WorkspaceError> =>
  Effect.gen(function* () {
    const parts = yield* Effect.forEach(workspace.packages, (pkg) => indexPackage(workspace.root, pkg, loader))
    return {
      root: workspace.root,
      claims: parts.flatMap((part) => part.claims),
      features: parts.flatMap((part) => part.features),
      errors: parts.flatMap((part) => part.errors)
    }
  })

/** The claims as text, grouped by system › domain › feature › requirement. */
export const format = (indexed: Index): string => {
  const lines: Array<string> = []

  // Group by dir first (package boundary), then by system/domain/feature tree.
  const byDir = new Map<string, ReadonlyArray<Claim>>()
  for (const claim of indexed.claims) {
    byDir.set(claim.dir, [...(byDir.get(claim.dir) ?? []), claim])
  }

  for (const [dir, claims] of byDir) {
    lines.push('', `${dir === '' ? '.' : dir}  ${claims[0]?.package ?? ''}`)

    // Build a tree: system → domain → feature → requirements
    type Tree = Map<string | undefined, Map<string | undefined, Map<string, Array<Claim>>>>
    const tree: Tree = new Map()
    for (const claim of claims) {
      const sysKey = claim.system
      const domKey = claim.domain
      const featKey = claim.feature
      if (!tree.has(sysKey)) tree.set(sysKey, new Map())
      const domMap = tree.get(sysKey)!
      if (!domMap.has(domKey)) domMap.set(domKey, new Map())
      const featMap = domMap.get(domKey)!
      if (!featMap.has(featKey)) featMap.set(featKey, [])
      featMap.get(featKey)!.push(claim)
    }

    for (const [sys, domMap] of tree) {
      if (sys !== undefined) lines.push(`  ${sys}`)
      for (const [dom, featMap] of domMap) {
        const domIndent = sys !== undefined ? '    ' : '  '
        if (dom !== undefined) lines.push(`${domIndent}${dom}`)
        for (const [feat, reqs] of featMap) {
          const featIndent = dom !== undefined ? domIndent + '  ' : domIndent
          lines.push(`${featIndent}${feat}`)
          for (const claim of reqs) {
            const reqIndent = featIndent + '  '
            const givens = claim.givens.map((g) => g ?? '?')
            const outcomeTag = claim.meta.outcome !== undefined ? ` [${claim.meta.outcome}]` : ''
            const ticketTag = claim.meta.tickets?.length ? ` (${claim.meta.tickets.join(', ')})` : ''
            lines.push(
              `${reqIndent}${claim.name}${outcomeTag}${ticketTag}  (${claim.export}${givens.length === 0 ? '' : `, given ${givens.join(', ')}`})`
            )
          }
        }
      }
    }
  }
  return lines.join('\n')
}

/** `krudo claims`: what the workspace says its software does. */
export const claims: Command = {
  name: 'claims',
  summary: 'List the claims: each requirement, its feature hierarchy and its givens',
  help: `krudo claims: list the claims a workspace makes

A claim is a requirement. Its name is a sentence a business person would say,
grouped under a feature, optionally under a domain and system. krudo finds the
*.feature.ts files and imports them; they are data until registered, so nothing runs.

Usage:
  krudo claims [--root <dir>] [--json] [package]

Options:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        A package name or a path, to list that package only

Scope: from inside a package, that package; anywhere else, every package.
Exit codes: 0, or 1 when a feature file could not be loaded.

Example:
  $ krudo claims --json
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
        "file": "examples/cart/features/cart.feature.ts",
        "package": "@krudo/example-cart",
        "dir": "examples/cart",
        "givens": ["shopper", "cart"],
        "meta": {}
      }
    ],
    "errors": []
  }`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'claims takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )
    const indexed = await runEffect(index(workspace))
    for (const error of indexed.errors) err(`krudo: could not load ${error.file}: ${error.message}`)
    out(parsed.json ? JSON.stringify(indexed, null, 2) : format(indexed))
    return indexed.errors.length === 0 ? 0 : 1
  }
}
