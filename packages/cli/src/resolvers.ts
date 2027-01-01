import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { type ImportSpec, type Language, languageOf, parseTree, queryTree } from './syntax.js'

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

/** One `paths` entry of a tsconfig: a pattern, the targets it names, and the config that declared it. */
export interface PathAlias {
  /** The pattern as written, the key it holds in `paths`. */
  readonly pattern: string
  /** The part of a specifier before the `*`; the whole pattern when it has none. */
  readonly prefix: string
  /** Undefined when the pattern has no `*`: then the whole specifier must be the prefix. */
  readonly suffix: string | undefined
  /** The targets of the pattern, as written: relative, with their own `*`. */
  readonly targets: ReadonlyArray<string>
  /** The directory of the tsconfig that declared the entry, in posix form under the krudo root. */
  readonly declaredIn: string
}

/** What one chain of tsconfig files declares: its paths entries, its baseUrl, and whether krudo could read all of it. */
export interface TsAliases {
  /** True when any tsconfig of the chain could not be read: a config krudo cannot fully read places nothing. */
  readonly unreadable: boolean
  /** The baseUrl in effect, in posix form under the krudo root; a child's replaces a parent's. */
  readonly baseUrl: string | undefined
  /** The merged entries: a child's entry replaces a parent's for the same pattern; parent-only entries keep their place. */
  readonly entries: ReadonlyArray<PathAlias>
}

/**
 * What a package `extends` names: its config file and its text. `fromDir` is
 * the directory of the tsconfig that extends, so resolution starts where
 * TypeScript's would: at the config, walking node_modules upward. The default
 * reads node_modules as it is on disk, through createRequire; a tree of a
 * revision still reads node_modules from the disk, since node_modules is
 * never part of a tree.
 */
export type PackageConfig = (
  specifier: string,
  fromDir: string
) => { readonly path: string; readonly text: string } | undefined

/** What the resolvers need about the tree. Built once per tree by `resolveContext`; a language's resolver reads what it needs. */
export interface ResolveContext {
  readonly go: GoContext
  /** Every path of the tree, in posix form: where a relative import can be. */
  readonly paths: ReadonlySet<string>
  /** What the nearest tsconfig.json above a directory declares, merged through its extends. Undefined when there is none. */
  readonly aliasesOf: (dir: string) => TsAliases | undefined
  /** Every Python module and package, by every dotted name it can be imported under. */
  readonly python: ReadonlyMap<string, ReadonlyArray<PythonPlace>>
  /** Every Java and Kotlin type and package, by every dotted name it can be imported under. */
  readonly jvm: JvmPlaces
  /**
   * The package a file belongs to, for `include.packages` (decision 51): Go by its module path and directory,
   * TypeScript and JavaScript by the name of the nearest `package.json`, Java and Kotlin by the package the
   * file declares; undefined for Python and for a file krudo does not read.
   */
  readonly packageOf: (path: string, language: Language) => string | undefined
}

/** A resolver: one specifier, read from one file, to one resolution. */
export type Resolver = (specifier: string, file: string, context: ResolveContext) => Resolution

// Paths, in posix form and relative to the krudo root.

/** The directory of a path; `.` for a file at the root. */
const dirOf = (path: string): string => {
  const at = path.lastIndexOf('/')
  return at === -1 ? '.' : path.slice(0, at)
}

/**
 * A relative path joined to a directory, with `.` and `..` folded away. A
 * `..` with nothing left to fold stays: the join of a target that climbs
 * past the krudo root comes back starting with `../`, which is how the
 * resolver sees that a file cannot be in the tree.
 */
const joinPosix = (dir: string, relative: string): string => {
  const out: Array<string> = []
  for (const segment of `${dir}/${relative}`.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      const top = out[out.length - 1]
      if (top === '..' || top === undefined) out.push('..')
      else out.pop()
    } else out.push(segment)
  }
  return out.join('/')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A directory segment that marks what sits under it as tests. */
const TEST_SEGMENT = /^(test|tests|__tests__|androidTest)$/

const inTests = (path: string): boolean => path.split('/').some((segment) => TEST_SEGMENT.test(segment))

/**
 * Among several paths of one name, the one a plain import most likely
 * reaches: outside a test directory, then the shallowest, then the first in
 * sort order. A resolver uses it wherever the tree cannot say which one.
 */
const pickPath = (paths: ReadonlyArray<string>): string | undefined =>
  [...paths].sort(
    (a, b) => Number(inTests(a)) - Number(inTests(b)) || a.split('/').length - b.split('/').length || a.localeCompare(b)
  )[0]

/** The place whose path `pickPath` would choose. */
const pickPlace = (places: ReadonlyArray<PythonPlace>): PythonPlace | undefined => {
  const path = pickPath(places.map((place) => place.path))
  return places.find((place) => place.path === path)
}

/** Adds a path under a dotted name, keeping every path already there. */
const addUnder = (index: Map<string, Array<string>>, name: string, path: string): void => {
  index.set(name, [...(index.get(name) ?? []), path])
}

/** Every dotted name a path can end with, shortest first: `a/b/C` is `C`, `b.C`, `a.b.C`. */
const dottedSuffixes = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
  names.map((_, index) => names.slice(index).join('.'))

// ---------------------------------------------------------------------------
// Python (decision 26)
// ---------------------------------------------------------------------------

/** Where a Python module is: a module is a file, a package a directory. */
export interface PythonPlace {
  readonly kind: 'module' | 'package'
  readonly path: string
}

/** Every Python module and package by each dotted name it can be imported under: `a/b/c.py` is `c`, `b.c` and `a.b.c`. */
const pythonIndex = (files: ReadonlyArray<string>): Map<string, Array<PythonPlace>> => {
  const index = new Map<string, Array<PythonPlace>>()
  for (const file of files) {
    if (!file.endsWith('.py')) continue
    const parts = file.slice(0, -'.py'.length).split('/')
    const isPackage = parts[parts.length - 1] === '__init__'
    const names = isPackage ? parts.slice(0, -1) : parts
    if (names.length === 0) continue
    const place: PythonPlace = isPackage ? { kind: 'package', path: names.join('/') } : { kind: 'module', path: file }
    for (const key of dottedSuffixes(names)) index.set(key, [...(index.get(key) ?? []), place])
  }
  return index
}

/** A Python specifier in its two parts: the leading dots, and the dotted name after them. A name with no leading dot is all name. */
const splitRelative = (specifier: string): [dots: string, rest: string] => {
  if (!specifier.startsWith('.')) return ['', specifier]
  const match = /^(\.+)(.*)$/.exec(specifier)
  return [match?.[1] ?? '', match?.[2] ?? '']
}

/** A directory, `levels` directories up; `.` at the krudo root. */
const up = (dir: string, levels: number): string => {
  let at = dir
  for (let i = 0; i < levels && at !== '.'; i++) at = dirOf(at)
  return at
}

/**
 * Python: a dotted name is the longest prefix that is a module (its file) or
 * a package (its directory) anywhere in the tree; none is the standard library
 * or a third-party package. A relative name is read against the importing
 * file: its own package for one dot, one level up for each dot after it.
 */
export const resolvePython = (specifier: string, file: string, context: ResolveContext): Resolution => {
  const [dots, rest] = splitRelative(specifier)
  if (dots === '') {
    const parts = specifier.split('.')
    for (let take = parts.length; take >= 1; take--) {
      const place = pickPlace(context.python.get(parts.slice(0, take).join('.')) ?? [])
      if (place !== undefined) return { kind: 'path', path: place.path }
    }
    return { kind: 'external', specifier }
  }
  const base = up(dirOf(file), dots.length - 1)
  if (rest === '') return { kind: 'path', path: base }
  const at = `${base === '.' ? '' : `${base}/`}${rest.replace(/\./g, '/')}`
  if (context.paths.has(`${at}.py`)) return { kind: 'path', path: `${at}.py` }
  if (context.paths.has(`${at}/__init__.py`)) return { kind: 'path', path: at }
  return { kind: 'unverified', reason: 'module not found', verifiedBy: `a module at ${at} under the krudo root` }
}

// ---------------------------------------------------------------------------
// Java and Kotlin (decision 26)
// ---------------------------------------------------------------------------

/** Where the types and packages of a tree are. */
export interface JvmPlaces {
  /** Every Java and Kotlin file, by each dotted name it can be imported under. */
  readonly classes: ReadonlyMap<string, ReadonlyArray<string>>
  /** Every directory that holds a Java or Kotlin file, by each dotted name its path can end with. */
  readonly packages: ReadonlyMap<string, ReadonlyArray<string>>
  /** Every package the files declare, with the directories of the files that declare it. */
  readonly declared: ReadonlyMap<string, ReadonlyArray<string>>
}

const JVM_EXTENSIONS = ['.java', '.kt', '.kts']

/** Where Java and Kotlin state a file's package. */
const JVM_PACKAGE: Readonly<Record<'java' | 'kotlin', string>> = {
  java: '(package_declaration) @declaration',
  kotlin: '(package_header) @declaration'
}

/** The package a Java or Kotlin file declares; undefined when it declares none or cannot be read. */
const declaredPackage = (file: string, read: (path: string) => string | undefined): string | undefined => {
  const language = languageOf(file)
  const text = read(file)
  if ((language !== 'java' && language !== 'kotlin') || text === undefined) return undefined
  const parsed = parseTree(text, file)
  const declaration = parsed === undefined ? undefined : queryTree(parsed, JVM_PACKAGE[language])[0]?.captures[0]?.node
  return declaration?.namedChildren[0]?.text
}

/** The types and packages of a tree. A directory is a package by its path only when a Java or Kotlin file sits directly in it. */
const jvmIndex = (files: ReadonlyArray<string>, read: (path: string) => string | undefined): JvmPlaces => {
  const classes = new Map<string, Array<string>>()
  const packages = new Map<string, Array<string>>()
  const declared = new Map<string, Array<string>>()
  const known = new Set<string>()
  for (const file of files) {
    const extension = JVM_EXTENSIONS.find((candidate) => file.endsWith(candidate))
    if (extension === undefined) continue
    const names = file.slice(0, -extension.length).split('/')
    for (const name of dottedSuffixes(names)) addUnder(classes, name, file)
    const dir = names.slice(0, -1)
    if (dir.length === 0) continue
    const dirPath = dir.join('/')
    // A file states its package: that is where a star import of it goes, whatever the source root is called.
    const stated = declaredPackage(file, read)
    if (stated !== undefined) addUnder(declared, stated, dirPath)
    if (known.has(dirPath)) continue
    known.add(dirPath)
    for (const name of dottedSuffixes(dir)) addUnder(packages, name, dirPath)
  }
  return { classes, packages, declared }
}

/**
 * Java and Kotlin: a type is the longest prefix of the import that is a file
 * (a nested type or a static member names the class it sits in), found by the
 * end of its path under whichever source root; `a.b.*` is the package
 * directory. None is a library, kept as written.
 */
export const resolveJvm = (specifier: string, _file: string, context: ResolveContext): Resolution => {
  if (specifier.endsWith('.*')) {
    // A star import names one package, exactly: the one the files declare. Only a tree whose files cannot be read is asked for a path that ends with it.
    const name = specifier.slice(0, -'.*'.length)
    const stated = context.jvm.declared
    const dir = pickPath((stated.size > 0 ? stated.get(name) : context.jvm.packages.get(name)) ?? [])
    return dir === undefined ? { kind: 'external', specifier } : { kind: 'path', path: dir }
  }
  const parts = specifier.split('.')
  for (let take = parts.length; take >= 1; take--) {
    const file = pickPath(context.jvm.classes.get(parts.slice(0, take).join('.')) ?? [])
    if (file !== undefined) return { kind: 'path', path: file }
  }
  return { kind: 'external', specifier }
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

/** One dependency edge: a specifier, the line it is on, and where it resolves. */
export interface Edge {
  readonly specifier: string
  readonly line: number
  readonly resolution: Resolution
}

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

/** What a matched alias with no target in the tree answers: nothing placed it, and this says what would. */
const ALIAS = {
  reason: 'a tsconfig path alias',
  verifiedBy: 'a tsconfig paths resolver'
} as const

/** What an unreadable tsconfig answers: a config krudo cannot fully read places nothing. */
const UNREADABLE = {
  reason: 'tsconfig.json could not be read',
  verifiedBy: 'a tsconfig.json that parses'
} as const

/** Whether a bare specifier matches a `paths` pattern. */
const namesAlias = (alias: PathAlias, specifier: string): boolean =>
  alias.suffix === undefined
    ? specifier === alias.prefix
    : specifier.startsWith(alias.prefix) &&
      specifier.length >= alias.prefix.length + alias.suffix.length &&
      specifier.endsWith(alias.suffix)

/**
 * The file of the tree one matched alias places a specifier on: each target
 * rewritten for what the specifier keeps between the pattern's prefix and
 * suffix, joined to `base`, and probed. A target with more than one `*` is
 * skipped, and so is one whose join folds past the krudo root — a file
 * outside the root cannot be in the tree, and the first such target is
 * remembered so the answer can name it.
 */
const placedByAlias = (
  alias: PathAlias,
  specifier: string,
  base: string,
  paths: ReadonlySet<string>
): { readonly found: string | undefined; readonly outside: string | undefined } => {
  let outside: string | undefined
  for (const target of alias.targets) {
    const star = target.indexOf('*')
    if (twoStars(target)) continue
    const captured =
      star === -1 ? '' : specifier.slice(alias.prefix.length, specifier.length - (alias.suffix?.length ?? 0))
    const rewritten = star === -1 ? target : `${target.slice(0, star)}${captured}${target.slice(star + 1)}`
    const joined = joinPosix(base, rewritten)
    if (joined.startsWith('../')) {
      outside ??= rewritten
      continue
    }
    const found = jsFileOf(joined, paths)
    if (found !== undefined) return { found, outside: undefined }
  }
  return { found: undefined, outside }
}

/** Reads JSON with comments and trailing commas, as a tsconfig is written. Undefined when it is not JSON. Shared with patterns.ts, which follows the tsconfig extends chain. */
export const readJsonc = (text: string): unknown => {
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

/**
 * The default `PackageConfig`: what node_modules holds as it is on disk, by
 * the name the `extends` writes, resolved upward from the config's own
 * directory as TypeScript resolves it. The anchor is built per call so the
 * working directory is read when a config is followed, not when this module
 * is imported. A package extends that names no file is not reported here:
 * the caller treats it as absent, which is this resolver's only way to say
 * so.
 */
const defaultPackageConfig: PackageConfig = (specifier, fromDir) => {
  const anchor = join(process.cwd(), fromDir, 'index.js')
  const candidates = specifier.endsWith('.json')
    ? [specifier]
    : [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`]
  for (const candidate of candidates) {
    try {
      const path = createRequire(anchor).resolve(candidate)
      return { path, text: readFileSync(path, 'utf8') }
    } catch {
      continue
    }
  }
  return undefined
}

/** Whether a pattern or a target carries more than one `*`: such a shape is skipped, never guessed at. */
const twoStars = (shape: string): boolean => {
  const star = shape.indexOf('*')
  return star !== -1 && shape.indexOf('*', star + 1) !== -1
}

/** The `paths` entries one tsconfig declares, keyed by pattern: a pattern with one `*` or none is an entry, more are skipped. */
const entriesInPaths = (json: Record<string, unknown>, dir: string): Record<string, PathAlias> => {
  const compilerOptions = json['compilerOptions']
  const paths = isRecord(compilerOptions) ? compilerOptions['paths'] : undefined
  if (!isRecord(paths)) return {}
  const entries: Record<string, PathAlias> = {}
  for (const pattern of Object.keys(paths)) {
    const star = pattern.indexOf('*')
    if (twoStars(pattern)) continue
    const written = paths[pattern]
    const targets = Array.isArray(written)
      ? written.filter((target): target is string => typeof target === 'string')
      : []
    entries[pattern] = {
      pattern,
      prefix: star === -1 ? pattern : pattern.slice(0, star),
      suffix: star === -1 ? undefined : pattern.slice(star + 1),
      targets,
      declaredIn: dir
    }
  }
  return entries
}

/**
 * The tsconfig one `extends` value names: a relative path is read from the
 * tree, with `.json` added when the value omits it; anything else is a
 * package, put to `packageConfig` the same way. Undefined when nothing names
 * a file, and the parent is then treated as absent — a resolver has no
 * channel to complain in, so the degradation itself is what the user sees.
 */
const followExtends = (
  read: (path: string) => string | undefined,
  packageConfig: PackageConfig,
  value: string,
  dir: string,
  visited: Set<string>
): TsAliases | undefined => {
  if (value.startsWith('./') || value.startsWith('../')) {
    const direct = joinPosix(dir, value)
    const candidates = value.endsWith('.json') ? [direct] : [direct, `${direct}.json`]
    for (const candidate of candidates) {
      if (read(candidate) !== undefined) return readConfig(read, packageConfig, candidate, visited)
    }
    return undefined
  }
  const found =
    packageConfig(value, dir) ??
    (value.endsWith('.json')
      ? undefined
      : (packageConfig(`${value}.json`, dir) ?? packageConfig(`${value}/tsconfig.json`, dir)))
  if (found === undefined) return undefined
  // The parent's text came from node resolution, not the tree: readConfig sees exactly it, at the path it was found at.
  return readConfig((path) => (path === found.path ? found.text : undefined), packageConfig, found.path, visited)
}

/**
 * What one chain of tsconfig files declares: the parents the file extends,
 * left to right, with the file's own entries on top — a child's entry
 * replaces a parent's for the same pattern, its baseUrl replaces theirs. A
 * chain already visited stops, which is the cycle stop; a parent that cannot
 * be found is absent; a config anywhere in the chain that cannot be read
 * makes the whole chain unreadable. Undefined when the file itself is absent.
 */
const readConfig = (
  read: (path: string) => string | undefined,
  packageConfig: PackageConfig,
  file: string,
  visited: Set<string>
): TsAliases | undefined => {
  if (visited.has(file)) return undefined
  visited.add(file)
  const text = read(file)
  if (text === undefined) return undefined
  const json = readJsonc(text)
  if (!isRecord(json)) return { unreadable: true, baseUrl: undefined, entries: [] }
  const dir = dirOf(file)
  const compilerOptions = json['compilerOptions']
  const base = isRecord(compilerOptions) ? compilerOptions['baseUrl'] : undefined
  const baseUrl = typeof base === 'string' ? joinPosix(dir, base) : undefined
  const values: ReadonlyArray<unknown> = Array.isArray(json['extends']) ? json['extends'] : [json['extends']]
  const merged: Record<string, PathAlias> = {}
  let inherited: string | undefined
  for (const value of values.filter((parent): parent is string => typeof parent === 'string')) {
    const parent = followExtends(read, packageConfig, value, dir, visited)
    if (parent === undefined) continue
    // An unreadable parent short-circuits the chain: nothing of it places anything.
    if (parent.unreadable) return parent
    for (const entry of parent.entries) merged[entry.pattern] = entry
    // Later parents win, as TypeScript merges an extends array: entries by replacement above, baseUrl by overwrite here.
    if (parent.baseUrl !== undefined) inherited = parent.baseUrl
  }
  const entries = { ...merged, ...entriesInPaths(json, dir) }
  return { unreadable: false, baseUrl: baseUrl ?? inherited, entries: Object.values(entries) }
}

/**
 * TypeScript and JavaScript: a relative specifier against the file that
 * imports it. A bare specifier is placed by the nearest `tsconfig.json`: a
 * `paths` pattern it matches is rewritten and probed against the tree, and
 * an import no path placed goes under the `baseUrl`. What still lands
 * nowhere is a package, kept as written; a matched alias with no target in
 * the tree stays unverified, saying what would resolve it.
 */
export const resolveJs = (specifier: string, file: string, context: ResolveContext): Resolution => {
  const dir = dirOf(file)
  const bare = specifier.replace(/[?#].*$/, '')
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const base = joinPosix(dir, bare)
    const found = jsFileOf(base, context.paths)
    return found === undefined
      ? { kind: 'unverified', reason: 'file not found', verifiedBy: `a file at ${base} under the krudo root` }
      : { kind: 'path', path: found }
  }
  const placed = context.aliasesOf(dir)
  if (placed === undefined) return { kind: 'external', specifier }
  if (placed.unreadable) return { kind: 'unverified', ...UNREADABLE }
  const alias = placed.entries.find((candidate) => namesAlias(candidate, bare))
  let outside: string | undefined
  if (alias !== undefined) {
    // TypeScript merges first, resolves second: the baseUrl in effect — the child's, else the parents' — applies to every entry, wherever it was declared.
    const placement = placedByAlias(alias, bare, placed.baseUrl ?? alias.declaredIn, context.paths)
    if (placement.found !== undefined) return { kind: 'path', path: placement.found }
    outside = placement.outside
  }
  if (placed.baseUrl !== undefined) {
    const found = jsFileOf(joinPosix(placed.baseUrl, bare), context.paths)
    if (found !== undefined) return { kind: 'path', path: found }
  }
  if (outside !== undefined)
    return {
      kind: 'unverified',
      reason: `alias target ${outside} is outside the krudo root`,
      verifiedBy: 'a target under the krudo root'
    }
  return alias === undefined ? { kind: 'external', specifier } : { kind: 'unverified', ...ALIAS }
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

/**
 * Builds what the resolvers need from a tree: its paths, its module path, and
 * a reader for what sits in it. A package `extends` is resolved through
 * `packageConfig`, node_modules on disk by default; a test injects its own.
 */
export const resolveContext = (
  files: ReadonlyArray<string>,
  read: (path: string) => string | undefined,
  packageConfig: PackageConfig = defaultPackageConfig
): ResolveContext => {
  const paths = new Set(files)
  const cache = new Map<string, TsAliases | undefined>()
  const aliasesOf = (dir: string): TsAliases | undefined => {
    if (cache.has(dir)) return cache.get(dir)
    const at = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`
    const own = read(at) === undefined ? undefined : readConfig(read, packageConfig, at, new Set())
    const aliases = own ?? (dir === '.' ? undefined : aliasesOf(dirOf(dir)))
    cache.set(dir, aliases)
    return aliases
  }
  // The name of the nearest package.json above a directory, for `include.packages` over TypeScript and JavaScript.
  const packageNames = new Map<string, string | undefined>()
  const packageNameOf = (dir: string): string | undefined => {
    if (packageNames.has(dir)) return packageNames.get(dir)
    const text = read(dir === '.' ? 'package.json' : `${dir}/package.json`)
    let name: string | undefined
    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text) as { name?: unknown }
        if (typeof parsed.name === 'string') name = parsed.name
      } catch {
        name = undefined
      }
    }
    const found = name ?? (dir === '.' ? undefined : packageNameOf(dirOf(dir)))
    packageNames.set(dir, found)
    return found
  }
  const go = { module: goModule(read('go.mod')), dirs: goDirs(files.filter((path) => path.endsWith('.go'))) }
  const packageOf = (path: string, language: Language): string | undefined => {
    switch (language) {
      case 'go': {
        if (go.module === undefined) return undefined
        const dir = dirOf(path)
        return dir === '.' ? go.module : `${go.module}/${dir}`
      }
      case 'ts':
      case 'js':
        return packageNameOf(dirOf(path))
      case 'java':
      case 'kotlin':
        return declaredPackage(path, read)
      default:
        return undefined
    }
  }
  return { go, paths, aliasesOf, python: pythonIndex(files), jvm: jvmIndex(files, read), packageOf }
}

/** The resolver table. A language without an entry resolves nothing yet (F11). */
const resolvers: Partial<Record<Language, Resolver>> = {
  go: (specifier, _file, context) => resolveGo(specifier, context.go),
  ts: resolveJs,
  js: resolveJs,
  python: resolvePython,
  java: resolveJvm,
  kotlin: resolveJvm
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

/**
 * A template prefix (`prefix: true` on the spec) is placed at the DIRECTORY it
 * names, relative to the importing file, when the tree holds files under it:
 * the file imports something under that prefix, so a rule that covers the
 * prefix checks this edge; it is not placed as one module. With nothing under
 * it, the import is unverified, saying what would verify it.
 */
const resolvePrefix = (specifier: string, file: string, context: ResolveContext): Resolution => {
  const base = joinPosix(dirOf(file), specifier.replace(/[?#].*$/, ''))
  const under = [...context.paths].some((path) => path.startsWith(`${base}/`))
  return under
    ? { kind: 'path', path: base }
    : { kind: 'unverified', reason: 'file not found', verifiedBy: `a file under ${base} under the krudo root` }
}

/**
 * The dependency edges one extracted import stands for. Most are one. Python's
 * `from M import a, b` also loads `M.a` and `M.b` when those are modules, and
 * a name that is not a module adds nothing: it is a name of `M`, already
 * counted. The names of a module krudo did not place are not read. A spec
 * marked `prefix: true` names a directory prefix, not one module: it is
 * placed by `resolvePrefix`, never at one module, and is one edge.
 */
export const resolveImports = (
  language: Language,
  imported: ImportSpec,
  file: string,
  context: ResolveContext
): ReadonlyArray<Edge> => {
  const resolution =
    imported.prefix === true
      ? resolvePrefix(imported.specifier, file, context)
      : resolveImport(language, imported.specifier, file, context)
  const edges: Array<Edge> = [{ specifier: imported.specifier, line: imported.line, resolution }]
  if (language !== 'python' || imported.names === undefined || resolution.kind !== 'path') return edges
  const [dots, rest] = splitRelative(imported.specifier)
  for (const name of imported.names) {
    const specifier = `${dots}${rest === '' ? '' : `${rest}.`}${name}`
    const found = resolvePython(specifier, file, context)
    if (found.kind === 'path' && found.path !== resolution.path)
      edges.push({ specifier, line: imported.line, resolution: found })
  }
  return edges
}
