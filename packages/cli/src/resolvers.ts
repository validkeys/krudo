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

/** One `paths` pattern of a tsconfig: a bare specifier that begins with `prefix` and ends with `suffix` is an alias. */
export interface PathAlias {
  readonly prefix: string
  /** Undefined when the pattern has no `*`: then the whole specifier must be the prefix. */
  readonly suffix: string | undefined
  /** Why krudo did not place the specifier. */
  readonly reason: string
  /** What would place it. */
  readonly verifiedBy: string
}

/** What the resolvers need about the tree. Built once per tree by `resolveContext`; a language's resolver reads what it needs. */
export interface ResolveContext {
  readonly go: GoContext
  /** Every path of the tree, in posix form: where a relative import can be. */
  readonly paths: ReadonlySet<string>
  /** The path aliases that apply to files under a directory: those of the nearest tsconfig.json above it. Undefined when there is none. */
  readonly aliasesOf: (dir: string) => ReadonlyArray<PathAlias> | undefined
}

/** A resolver: one specifier, read from one file, to one resolution. */
export type Resolver = (specifier: string, file: string, context: ResolveContext) => Resolution

// Paths, in posix form and relative to the krudo root.

/** The directory of a path; `.` for a file at the root. */
const dirOf = (path: string): string => {
  const at = path.lastIndexOf('/')
  return at === -1 ? '.' : path.slice(0, at)
}

/** A relative path joined to a directory, with `.` and `..` folded away. */
const joinPosix = (dir: string, relative: string): string => {
  const out: Array<string> = []
  for (const segment of `${dir}/${relative}`.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') out.pop()
    else out.push(segment)
  }
  return out.join('/')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// ---------------------------------------------------------------------------
// TypeScript and JavaScript (decision 26)
// ---------------------------------------------------------------------------

/** The extensions TypeScript and Node try, in TypeScript's order. */
const JS_EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json']

/** What a compiled file's extension may denote: the TypeScript file it is built from. */
const DENOTES: Readonly<Record<string, ReadonlyArray<string>>> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
}

/** The file a relative specifier names: TypeScript's form of it, itself, itself with an extension, or its index. Undefined when none is in the tree. */
const jsFileOf = (base: string, paths: ReadonlySet<string>): string | undefined => {
  const candidates: Array<string> = []
  const denoted = Object.keys(DENOTES).find((extension) => base.endsWith(extension))
  if (denoted !== undefined)
    candidates.push(...DENOTES[denoted]!.map((extension) => base.slice(0, -denoted.length) + extension))
  candidates.push(
    base,
    ...JS_EXTENSIONS.map((extension) => base + extension),
    ...JS_EXTENSIONS.map((extension) => `${base}/index${extension}`)
  )
  return candidates.find((candidate) => paths.has(candidate))
}

const ALIAS: Pick<PathAlias, 'reason' | 'verifiedBy'> = {
  reason: 'a tsconfig path alias',
  verifiedBy: 'a tsconfig paths resolver'
}

const UNREADABLE: PathAlias = {
  prefix: '',
  suffix: '',
  reason: 'tsconfig.json could not be read',
  verifiedBy: 'a tsconfig.json that parses'
}

/** Whether a bare specifier matches a `paths` pattern. */
const namesAlias = (alias: PathAlias, specifier: string): boolean =>
  alias.suffix === undefined
    ? specifier === alias.prefix
    : specifier.startsWith(alias.prefix) &&
      specifier.length >= alias.prefix.length + alias.suffix.length &&
      specifier.endsWith(alias.suffix)

/** Reads JSON with comments and trailing commas, as a tsconfig is written. Undefined when it is not JSON. */
const readJsonc = (text: string): unknown => {
  let out = ''
  let inString = false
  let comma = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    const next = text[i + 1]
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        i++
      } else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    } else if (char === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    } else if (char === ',') {
      // A trailing comma is dropped once the next thing is a closing bracket.
      comma = true
      continue
    } else if (comma && /\s/.test(char)) {
      out += char
      continue
    }
    if (comma) {
      comma = false
      if (char !== '}' && char !== ']') out += ','
    }
    out += char
  }
  try {
    return JSON.parse(out)
  } catch {
    return undefined
  }
}

/** The aliases a tsconfig's `paths` declares. */
const aliasesInPaths = (compilerOptions: unknown): ReadonlyArray<PathAlias> => {
  const paths = isRecord(compilerOptions) ? compilerOptions['paths'] : undefined
  if (!isRecord(paths)) return []
  return Object.keys(paths).map((pattern) => {
    const star = pattern.indexOf('*')
    return star === -1
      ? { ...ALIAS, prefix: pattern, suffix: undefined }
      : { ...ALIAS, prefix: pattern.slice(0, star), suffix: pattern.slice(star + 1) }
  })
}

/** The aliases a tsconfig declares, with those of the tsconfig it extends by a relative path. Undefined when there is no such file. */
const aliasesIn = (
  read: (path: string) => string | undefined,
  file: string,
  seen: Set<string>
): ReadonlyArray<PathAlias> | undefined => {
  if (seen.has(file)) return undefined
  seen.add(file)
  const text = read(file)
  if (text === undefined) return undefined
  const json = readJsonc(text)
  if (!isRecord(json)) return [UNREADABLE]
  const own = aliasesInPaths(json['compilerOptions'])
  const ext = json['extends']
  // An `extends` that names a package is not followed: krudo does not resolve packages.
  const parents = (Array.isArray(ext) ? ext : [ext]).filter(
    (parent): parent is string => typeof parent === 'string' && (parent.startsWith('./') || parent.startsWith('../'))
  )
  const inherited = parents.flatMap((parent) => aliasesIn(read, joinPosix(dirOf(file), parent), seen) ?? [])
  return [...own, ...inherited]
}

/**
 * TypeScript and JavaScript: a relative specifier against the file that
 * imports it. A bare specifier is a package and stays as written, unless the
 * nearest `tsconfig.json` declares a `paths` pattern it matches: krudo does
 * not resolve aliases, so that import is unverified, saying what would.
 */
export const resolveJs = (specifier: string, file: string, context: ResolveContext): Resolution => {
  const dir = dirOf(file)
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const base = joinPosix(dir, specifier.replace(/[?#].*$/, ''))
    const found = jsFileOf(base, context.paths)
    return found === undefined
      ? { kind: 'unverified', reason: 'file not found', verifiedBy: `a file at ${base} under the krudo root` }
      : { kind: 'path', path: found }
  }
  const alias = context.aliasesOf(dir)?.find((candidate) => namesAlias(candidate, specifier))
  return alias === undefined
    ? { kind: 'external', specifier }
    : { kind: 'unverified', reason: alias.reason, verifiedBy: alias.verifiedBy }
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

/** Builds what the resolvers need from a tree: its paths, its module path, and a reader for what sits in it. */
export const resolveContext = (
  files: ReadonlyArray<string>,
  read: (path: string) => string | undefined
): ResolveContext => {
  const paths = new Set(files)
  const cache = new Map<string, ReadonlyArray<PathAlias> | undefined>()
  const aliasesOf = (dir: string): ReadonlyArray<PathAlias> | undefined => {
    if (cache.has(dir)) return cache.get(dir)
    const at = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`
    const own = read(at) === undefined ? undefined : aliasesIn(read, at, new Set())
    const aliases = own ?? (dir === '.' ? undefined : aliasesOf(dirOf(dir)))
    cache.set(dir, aliases)
    return aliases
  }
  return {
    go: { module: goModule(read('go.mod')), dirs: goDirs(files.filter((path) => path.endsWith('.go'))) },
    paths,
    aliasesOf
  }
}

/** The resolver table. A language without an entry resolves nothing yet (F11). */
const resolvers: Partial<Record<Language, Resolver>> = {
  go: (specifier, _file, context) => resolveGo(specifier, context.go),
  ts: resolveJs,
  js: resolveJs
}

/** Resolves one import of one language, read from one file, with that language's resolver. */
export const resolveImport = (
  language: Language,
  specifier: string,
  file: string,
  context: ResolveContext
): Resolution => {
  const resolver = resolvers[language]
  if (resolver === undefined) {
    return { kind: 'unverified', reason: 'no resolver yet', verifiedBy: `a ${language} import resolver` }
  }
  return resolver(specifier, file, context)
}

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
