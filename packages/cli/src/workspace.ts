import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { Data, Effect } from 'effect'
import { parse } from 'yaml'
import { gitTopLevel } from './git.js'

export class WorkspaceError extends Data.TaggedError('WorkspaceError')<{
  readonly message: string
  /** True when the root is no workspace at all: no workspace file, no package.json, and no git repository that names it as its top. An answer, not a failure. */
  readonly noWorkspace?: true | undefined
}> {}

/** Thrown where a root turns out to be no workspace; `attempt` marks the error so a caller may take it as an answer. */
class NoWorkspace extends Error {}

/** A package of the workspace: a directory with a `package.json`. */
export interface WorkspacePackage {
  /** Its name in `package.json`, or the directory's name when there is none. */
  readonly name: string
  /** Absolute path of its directory. */
  readonly path: string
  /** Its directory relative to the workspace root. Empty: the krudo root is the root of its own workspace. */
  readonly dir: string
}

/**
 * A workspace: the krudo root and its one package. A command treats the
 * repository as one unit, so it holds one directory and nothing beside it.
 */
export interface Workspace {
  /** The krudo root: the one directory a command works on. */
  readonly root: string
  readonly packages: ReadonlyArray<WorkspacePackage>
}

export interface ResolveOptions {
  /** Where to start. Default: the current directory. */
  readonly start?: string | undefined
  /** `--root`: the krudo root, which skips the search. */
  readonly root?: string | undefined
  /** A package name or a path: the krudo root, when that directory uses krudo or is the repository itself. */
  readonly target?: string | undefined
}

// Dependencies, build output and test data are never where a claim lives.
// Directories never entered when scanning for claim files. 'proposals', 'briefs'
// and 'evidence' are krudo's own generated folders; scanning them as claim files
// would pick up Author drafts and stale copies that are not live tests.
const skipped = new Set(['node_modules', '.git', 'dist', 'fixtures', '__fixtures__', 'proposals', 'briefs', 'evidence'])
const maxDepth = 5

const toPosix = (path: string): string => path.split(sep).join('/')

const asRecord = (file: string): Record<string, unknown> | undefined => {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

const strings = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined

/** The workspace globs of a directory, or undefined when it is not a workspace root. */
const workspaceGlobs = (dir: string): ReadonlyArray<string> | undefined => {
  const pnpm = join(dir, 'pnpm-workspace.yaml')
  if (existsSync(pnpm)) {
    return strings((parse(readFileSync(pnpm, 'utf8')) as { packages?: unknown }).packages) ?? []
  }
  const workspaces = asRecord(join(dir, 'package.json'))?.workspaces
  return strings(workspaces) ?? strings((workspaces as { packages?: unknown } | undefined)?.packages)
}

interface Root {
  readonly root: string
  readonly globs: ReadonlyArray<string>
}

/** The workspace root above `start`: the nearest with a workspace file, else the nearest package. */
const findRoot = (start: string): Root => {
  let nearestPackage: string | undefined
  let dir = start
  for (;;) {
    const globs = workspaceGlobs(dir)
    if (globs !== undefined) return { root: dir, globs }
    if (nearestPackage === undefined && existsSync(join(dir, 'package.json'))) nearestPackage = dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (nearestPackage === undefined) {
    // A repository without a package.json is still a workspace: the git top
    // is where krudo keeps its one folder.
    const gitTop = gitTopLevel(start)
    if (gitTop !== undefined) return { root: gitTop, globs: [] }
    throw new NoWorkspace(`${start} is not inside a git repository and has no package.json`)
  }
  return { root: nearestPackage, globs: [] }
}

/** The workspace at a directory taken as the root itself, whatever lies above it. */
const atRoot = (dir: string): Root => {
  const globs = workspaceGlobs(dir)
  if (globs !== undefined) return { root: dir, globs }
  if (existsSync(join(dir, 'package.json'))) return { root: dir, globs: [] }
  // Nothing else marks a workspace: git's word decides, as it does when the
  // root is found by search, so a repository in another language works too.
  // A directory deeper down is not the root the caller named.
  const top = gitTopLevel(dir)
  if (top === dir) return { root: dir, globs: [] }
  throw new NoWorkspace(
    top !== undefined
      ? `${dir} is inside a git repository but not its top; pass the repository root or a directory with a package.json`
      : `${dir} is not a git repository and has no package.json; pass the repository root or a directory with a package.json`
  )
}

const packageAt = (dir: string): WorkspacePackage => {
  const name = asRecord(join(dir, 'package.json'))?.name
  return { name: typeof name === 'string' && name !== '' ? name : basename(dir), path: dir, dir: '' }
}

/** Every directory under the root that has a `package.json` and matches a workspace glob. */
const listPackages = (root: string, globs: ReadonlyArray<string>): ReadonlyArray<WorkspacePackage> => {
  const included = globs.filter((g) => !g.startsWith('!'))
  const excluded = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  const packages: Array<WorkspacePackage> = []
  const visit = (dir: string, depth: number): void => {
    const rel = toPosix(relative(root, dir))
    if (dir !== root && existsSync(join(dir, 'package.json'))) {
      if (included.some((g) => matchesGlob(rel, g)) && !excluded.some((g) => matchesGlob(rel, g))) {
        // Workspace packages do not nest, so a match is not descended into.
        packages.push({ ...packageAt(dir), dir: rel })
        return
      }
    }
    if (depth >= maxDepth) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !skipped.has(entry.name) && !entry.name.startsWith('.')) {
        visit(join(dir, entry.name), depth + 1)
      }
    }
  }
  visit(root, 0)
  return packages
}

const contains = (dir: string, path: string): boolean => path === dir || path.startsWith(dir + sep)

// The rule, in the words of every refusal that applies it.
const oneFolder = 'krudo keeps one folder, krudo/, at the root of the repository'

// The runner config files, in the order loadKrudoConfig looks for them.
const runnerConfigs = ['krudo.config.ts', 'krudo.config.js', join('dist', 'krudo.config.js')]

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * True when a directory uses krudo: it has a runner config, or a `krudo/`
 * folder with project rules or at least one `.ts` file.
 *
 * A `krudo/` folder holding only evidence does not count. Evidence is what a
 * run leaves behind, not a decision to test with krudo, and a repository that
 * merely ran a deeper project must not pass for one that uses krudo itself.
 */
const usesKrudo = (dir: string): boolean => {
  if (runnerConfigs.some((file) => existsSync(join(dir, file)))) return true
  const krudo = join(dir, 'krudo')
  if (!isDirectory(krudo)) return false
  return readdirSync(krudo).some((name) => name === 'AGENTS.md' || name.endsWith('.ts'))
}

/** The package a directory is in: itself, or the nearest directory above it up to the repository, with a `package.json`. */
const packageOf = (dir: string, base: string): string | undefined => {
  for (let at = dir; contains(base, at); at = dirname(at)) {
    if (existsSync(join(at, 'package.json'))) return at
    if (at === base) break
  }
  return undefined
}

/**
 * The krudo root found from a directory inside the repository `base`.
 *
 * The rule: krudo keeps one folder at the root of the repository, so the root
 * is `base`. Three exceptions keep a folder that sits deeper down working:
 * the nearest directory from `start` upward that uses krudo comes first, so a
 * command run inside such a directory works there; every folder directly
 * under `examples/` is its own krudo root, before or after it has krudo, so
 * `krudo init` inside a new example writes there and never at the top; and
 * when the command runs at the top, the one package of the workspace that
 * uses krudo is chosen, so it is still found. Several such packages are
 * refused, since krudo cannot say which one was meant.
 */
const findKrudoRoot = (start: string, base: string, all: ReadonlyArray<WorkspacePackage>): string => {
  for (let dir = start; contains(base, dir); dir = dirname(dir)) {
    if (usesKrudo(dir)) return dir
    if (dirname(dir) === join(base, 'examples') && dir !== base) return dir
    if (dir === base) break
  }
  const users = all.filter((pkg) => usesKrudo(pkg.path))
  if (users.length > 1) {
    throw new Error(
      `several packages use krudo: ${users.map((pkg) => pkg.dir).join(', ')}. ${oneFolder}; run from inside one of them to work there`
    )
  }
  return users[0]?.path ?? base
}

/**
 * The krudo root a positional names: a package of the workspace by name, or
 * the package a path from `from` is in. It qualifies only when it uses krudo
 * or is the repository itself; anything else is refused with the rule.
 */
const namedRoot = (target: string, from: string, base: string, all: ReadonlyArray<WorkspacePackage>): string => {
  const asPath = resolve(from, target)
  const existing = existsSync(asPath) ? realpathSync(asPath) : undefined
  if (existing === base) return base
  const pkg =
    all.find((p) => p.name === target)?.path ?? (existing === undefined ? undefined : packageOf(existing, base))
  if (pkg === undefined) throw new Error(`${target} is not a package of ${base}`)
  // Every folder directly under examples/ is its own krudo root, before or
  // after it has krudo.
  if (dirname(pkg) === join(base, 'examples')) return pkg
  if (usesKrudo(pkg)) return pkg
  throw new Error(
    `${target} does not use krudo. ${oneFolder}: run from inside it, or name a directory that has krudo.config.ts or a krudo/ folder`
  )
}

const toWorkspaceError = (error: unknown): WorkspaceError =>
  new WorkspaceError({
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof NoWorkspace ? { noWorkspace: true as const } : {})
  })

const attempt = <A>(f: () => A): Effect.Effect<A, WorkspaceError> => Effect.try({ try: f, catch: toWorkspaceError })

/**
 * Finds the krudo root: the one directory a command works on. The repository
 * is one unit, so that is the root of the repository (the nearest with a
 * workspace file above the start, else the nearest package), except where a
 * directory deeper down already uses krudo; see {@link findKrudoRoot}.
 *
 * `--root` names the root and nothing else is searched. A positional names it
 * too, when that directory uses krudo or is the repository itself.
 *
 * The workspace holds that directory alone, so every command keeps briefs,
 * the lock, the config and the evidence in one place.
 */
export const resolveWorkspace = (options: ResolveOptions = {}): Effect.Effect<Workspace, WorkspaceError> =>
  attempt(() => {
    const from = resolve(options.start ?? process.cwd())
    // A relative --root is the verb's, so it is read from where the verb ran,
    // not from where the process happens to be: one call, one root.
    const given = options.root === undefined ? from : resolve(from, options.root)
    if (!existsSync(given) || !statSync(given).isDirectory()) throw new Error(`${given} is not a directory`)
    // Paths are made canonical, so that what child processes report as their directory compares equal to them.
    const start = realpathSync(given)
    const found = options.root === undefined ? findRoot(start) : atRoot(start)
    const base = found.root === start ? start : realpathSync(found.root)
    const all = found.globs.length === 0 ? [packageAt(base)] : listPackages(base, found.globs)
    const root =
      options.target !== undefined
        ? namedRoot(options.target, from, base, all)
        : options.root === undefined
          ? findKrudoRoot(start, base, all)
          : start
    return { root, packages: [packageAt(root)] }
  })

/**
 * The workspace at `options`, or undefined when the root is no workspace at
 * all: no workspace file, no package.json, and no git repository that names
 * it as its top. A caller that has none of a workspace's things to read takes
 * that as an answer. Any other failure, a folder that cannot be listed for
 * one, is still the caller's to end with.
 */
export const resolveWorkspaceIfAny = (
  options: ResolveOptions = {}
): Effect.Effect<Workspace | undefined, WorkspaceError> =>
  resolveWorkspace(options).pipe(
    Effect.catchIf(
      (error) => error.noWorkspace === true,
      () => Effect.succeed(undefined)
    )
  )

// The value types that make a file a claims file when imported from @krudo/core.
// A file that imports only `slug` or only types is not a claims file.
const coreNodeConstructors = /\b(system|domain|feature|requirement)\b/

/** True when the first 256 KB of a TypeScript file imports a node constructor from @krudo/core. */
const importsNodeConstructor = (path: string): boolean => {
  let text: string
  try {
    // Read only the beginning of the file; large executor files need not be read in full.
    const buf = Buffer.alloc(256 * 1024)
    const fd = openSync(path, 'r')
    let bytesRead = 0
    try {
      bytesRead = readSync(fd, buf, 0, buf.length, 0)
    } finally {
      closeSync(fd)
    }
    text = buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return false
  }
  // Look for an import of @krudo/core that names at least one node constructor.
  // A simple regex is sufficient: this is a cheap filter, not a full parser.
  const importClause = /import\s*\{([^}]*)\}\s*from\s*['"]@krudo\/core['"]/g
  let match: RegExpExecArray | null
  while ((match = importClause.exec(text)) !== null) {
    if (coreNodeConstructors.test(match[1]!)) return true
  }
  return false
}

/**
 * Every file that declares claims under a directory, sorted by absolute path.
 *
 * A file is a claims file when it:
 * - ends in `.feature.ts`, OR
 * - ends in `.ts` (but not `.test.ts`, `.spec.ts`, or `.d.ts`) and imports
 *   `system`, `domain`, `feature`, or `requirement` from `@krudo/core`.
 *
 * Dot-folders (e.g. `.krudo/`) and the directories in `skipped` are never entered.
 */
export const claimFiles = (dir: string): Effect.Effect<ReadonlyArray<string>, WorkspaceError> =>
  attempt(() => {
    const found: Array<string> = []
    const visit = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) {
          // Dot-folders are skipped so .krudo/ is never read.
          if (!skipped.has(entry.name) && !entry.name.startsWith('.')) visit(path)
        } else if (entry.isFile()) {
          const name = entry.name
          if (!name.endsWith('.ts')) continue
          // Never return type declaration or test files.
          if (name.endsWith('.d.ts') || name.endsWith('.test.ts') || name.endsWith('.spec.ts')) continue
          if (name.endsWith('.feature.ts')) {
            found.push(path)
          } else if (importsNodeConstructor(path)) {
            // Only include non-feature .ts files that actually declare claims.
            found.push(path)
          }
        }
      }
    }
    visit(dir)
    return found.sort()
  })

/** A path relative to the root, with forward slashes, as shown in output. */
export const relativeTo = (root: string, path: string): string => toPosix(relative(root, path))

/**
 * True when a claim belongs to a workspace package.
 *
 * A claim belongs to a package when its `dir` field equals the package's
 * directory relative to the workspace root, or when `dir` is `''` (which
 * identifies claims in a single-package / root workspace).
 *
 * Takes primitive strings only so that callers in `run.ts` need not import
 * the `Claim` type, keeping this module free of circular dependencies.
 *
 * @param claimDir - The claim's `.dir` field (posix-relative to workspace root; `''` for root packages).
 * @param pkg - The workspace package to test against.
 * @param workspaceRoot - The absolute path of the workspace root.
 */
export const claimBelongsToPackage = (claimDir: string, pkg: WorkspacePackage, workspaceRoot: string): boolean =>
  claimDir === relativeTo(workspaceRoot, pkg.path) || claimDir === ''
