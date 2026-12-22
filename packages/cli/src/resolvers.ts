import type { Language } from './syntax.js'

// ---------------------------------------------------------------------------
// Resolvers (F5, F11): a resolver maps an import specifier to a path under
// the krudo root. Each is a table, not code.
// ---------------------------------------------------------------------------

/** What one import resolves to. */
export type Resolution =
  /** A directory or file under the krudo root, in posix form. */
  | { readonly kind: 'path'; readonly path: string }
  /** The standard library or a third-party module: kept as written, so a rule may still name it. */
  | { readonly kind: 'external'; readonly specifier: string }
  /** Could not be resolved; says why, and what would have verified it (F12). */
  | { readonly kind: 'unverified'; readonly reason: string; readonly verifiedBy: string }

/** What the Go resolver needs: the module path, and the directories that hold Go packages. */
export interface GoContext {
  /** The module path from `go.mod`, or undefined when there is none. */
  readonly module: string | undefined
  /** The directories under the krudo root that hold a Go file, in posix form; `.` for the root. */
  readonly dirs: ReadonlySet<string>
}

/** What the resolvers need about the tree. Languages without a resolver ignore their context. */
export interface ResolveContext {
  readonly go: GoContext
}

/** A resolver: one specifier to one resolution, over everything the tree told krudo. */
export type Resolver = (specifier: string, context: ResolveContext) => Resolution

/** Reads the module path off a `go.mod`; undefined when there is none. */
export const goModule = (goMod: string | undefined): string | undefined => {
  if (goMod === undefined) return undefined
  for (const line of goMod.split('\n')) {
    const match = /^module\s+"?([^"\s]+)"?\s*(?:\/\/.*)?$/.exec(line.trim())
    if (match !== null) return match[1]
  }
  return undefined
}

/** The directories that hold Go packages: every directory with a Go file, `.` for the root. */
export const goDirs = (goFiles: ReadonlyArray<string>): ReadonlySet<string> => {
  const dirs = new Set<string>()
  for (const file of goFiles) {
    const at = file.lastIndexOf('/')
    dirs.add(at === -1 ? '.' : file.slice(0, at))
  }
  return dirs
}

/** Go: an import under the module path resolves to its directory; everything else is external. */
export const resolveGo = (specifier: string, context: GoContext): Resolution => {
  const module = context.module
  if (module === undefined) {
    return {
      kind: 'unverified',
      reason: 'no module path',
      verifiedBy: 'a go.mod at the krudo root naming the module path'
    }
  }
  if (specifier !== module && !specifier.startsWith(`${module}/`)) return { kind: 'external', specifier }
  const path = specifier === module ? '.' : specifier.slice(module.length + 1)
  if (!context.dirs.has(path)) {
    return {
      kind: 'unverified',
      reason: 'package directory not found',
      verifiedBy: `a directory ${path} under the krudo root`
    }
  }
  return { kind: 'path', path }
}

/** The resolver table. A language without an entry resolves nothing yet (F11). */
const resolvers: Partial<Record<Language, Resolver>> = { go: (specifier, context) => resolveGo(specifier, context.go) }

/** Resolves one import of one language with that language's resolver. */
export const resolveImport = (language: Language, specifier: string, context: ResolveContext): Resolution => {
  const resolver = resolvers[language]
  if (resolver === undefined) {
    return { kind: 'unverified', reason: 'no resolver yet', verifiedBy: `a ${language} import resolver` }
  }
  return resolver(specifier, context)
}
