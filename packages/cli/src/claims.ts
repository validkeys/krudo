import { pathToFileURL } from 'node:url'
import { Context, Effect } from 'effect'
import { FeatureTypeId, type Feature, type Given } from '@krudo/core'
import { type Command, err, out, parse, runEffect, UsageError } from './command.js'
import {
  featureFiles,
  relativeTo,
  resolveWorkspace,
  type Workspace,
  type WorkspacePackage,
  type WorkspaceError
} from './workspace.js'

/** A claim: one exported feature. */
export interface Claim {
  /** The claim, in the feature's own words. */
  readonly name: string
  /** The name the feature is exported under. */
  readonly export: string
  /** The feature file, relative to the workspace root. */
  readonly file: string
  /** The package's name. */
  readonly package: string
  /** The package's directory, relative to the workspace root. */
  readonly dir: string
  /** The givens by the names they are exported under; null for one that is exported from nowhere. */
  readonly givens: ReadonlyArray<string | null>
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
  /** Feature files that could not be loaded. Their claims are missing from `claims`. */
  readonly errors: ReadonlyArray<LoadError>
}

/** Loads a module from a file. The CLI goes through its TypeScript loader; tests may swap another in. */
export type Loader = (file: string) => Promise<unknown>

const load: Loader = (file) => import(pathToFileURL(file).href)

const isFeature = (value: unknown): value is Feature =>
  typeof value === 'object' && value !== null && FeatureTypeId in value

const isGiven = (value: unknown): value is Given.Any => Context.isKey(value) && 'effect' in value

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
    const errors: Array<LoadError> = []
    for (const entry of loaded) {
      const file = relativeTo(root, entry.file)
      if ('error' in entry) {
        errors.push({ file, message: entry.error })
        continue
      }
      for (const [name, value] of entry.exports) {
        if (isFeature(value)) {
          claims.push({
            name: value.name,
            export: name,
            file,
            package: pkg.name,
            dir: pkg.dir,
            givens: value.givens.map((g) => givenNames.get(g) ?? null)
          })
        }
      }
    }
    return { claims, errors }
  })

/** Indexes the claims of a workspace by loading its feature files. Nothing is run. */
export const index = (workspace: Workspace, loader: Loader = load): Effect.Effect<Index, WorkspaceError> =>
  Effect.gen(function* () {
    const parts = yield* Effect.forEach(workspace.packages, (pkg) => indexPackage(workspace.root, pkg, loader))
    return {
      root: workspace.root,
      claims: parts.flatMap((part) => part.claims),
      errors: parts.flatMap((part) => part.errors)
    }
  })

/** The claims as text, grouped by package. */
export const format = (indexed: Index): string => {
  const lines: Array<string> = []
  const byDir = new Map<string, ReadonlyArray<Claim>>()
  for (const claim of indexed.claims) {
    byDir.set(claim.dir, [...(byDir.get(claim.dir) ?? []), claim])
  }
  for (const [dir, claims] of byDir) {
    lines.push('', `${dir === '' ? '.' : dir}  ${claims[0]?.package ?? ''}`)
    for (const claim of claims) {
      const givens = claim.givens.map((g) => g ?? '?')
      lines.push(`  ${claim.name}  (${claim.export}${givens.length === 0 ? '' : `, given ${givens.join(', ')}`})`)
    }
  }
  return lines.join('\n')
}

/** `krudo claims`: what the workspace says its software does. */
export const claims: Command = {
  name: 'claims',
  summary: 'List the claims: each feature, its givens and its file',
  help: `krudo claims: list the claims a workspace makes

A claim is a feature. Its name is a sentence a business person would say, and
its givens say the situation. krudo finds the *.feature.ts files and imports
them; they are data until registered, so nothing runs.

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
        "name": "I can add a product to my shopping cart",
        "export": "addToCart",
        "file": "examples/cart/features/cart.feature.ts",
        "package": "@krudo/example-cart",
        "dir": "examples/cart",
        "givens": ["shopper", "cart"]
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
