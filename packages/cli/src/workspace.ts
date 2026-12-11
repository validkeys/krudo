import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { Data, Effect } from 'effect'
import { parse } from 'yaml'

export class WorkspaceError extends Data.TaggedError('WorkspaceError')<{
  readonly message: string
}> {}

/** A package of the workspace: a directory with a `package.json`. */
export interface WorkspacePackage {
  /** Its name in `package.json`, or the directory's name when there is none. */
  readonly name: string
  /** Absolute path of its directory. */
  readonly path: string
  /** Its directory relative to the workspace root. Empty for a single-package workspace. */
  readonly dir: string
}

/** A workspace: its root and the packages a command is scoped to. */
export interface Workspace {
  readonly root: string
  readonly packages: ReadonlyArray<WorkspacePackage>
}

export interface ResolveOptions {
  /** Where to start. Default: the current directory. */
  readonly start?: string | undefined
  /** `--root`: the workspace root, which skips the search upward. */
  readonly root?: string | undefined
  /** A package name or a path, to scope to that package. */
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
    throw new Error(`${start} is not inside a Node project: no package.json was found above it`)
  }
  return { root: nearestPackage, globs: [] }
}

/** The workspace at a directory taken as the root itself, whatever lies above it. */
const atRoot = (dir: string): Root => {
  const globs = workspaceGlobs(dir)
  if (globs !== undefined) return { root: dir, globs }
  if (existsSync(join(dir, 'package.json'))) return { root: dir, globs: [] }
  throw new Error(`${dir} is not a package: it has no package.json`)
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

const toWorkspaceError = (error: unknown): WorkspaceError =>
  new WorkspaceError({ message: error instanceof Error ? error.message : String(error) })

const attempt = <A>(f: () => A): Effect.Effect<A, WorkspaceError> => Effect.try({ try: f, catch: toWorkspaceError })

/**
 * Finds the workspace root and the packages in scope. Started inside one
 * package, the scope is that package; at the root, every package.
 */
export const resolveWorkspace = (options: ResolveOptions = {}): Effect.Effect<Workspace, WorkspaceError> =>
  attempt(() => {
    const from = resolve(options.start ?? process.cwd())
    const given = resolve(options.root ?? from)
    if (!existsSync(given) || !statSync(given).isDirectory()) throw new Error(`${given} is not a directory`)
    // Paths are made canonical, so that what child processes report as their directory compares equal to them.
    const start = realpathSync(given)
    const found = options.root === undefined ? findRoot(start) : atRoot(start)
    const root = found.root === start ? start : realpathSync(found.root)
    const all = found.globs.length === 0 ? [packageAt(root)] : listPackages(root, found.globs)
    let packages = all
    if (options.target !== undefined) {
      const asPath = resolve(from, options.target)
      const target =
        all.find((p) => p.name === options.target)?.path ?? (existsSync(asPath) ? realpathSync(asPath) : asPath)
      packages = all.filter((p) => contains(target, p.path) || contains(p.path, target))
      if (packages.length === 0) throw new Error(`${options.target} is not a package of ${root}`)
    } else if (options.root === undefined) {
      const around = all.filter((p) => contains(p.path, start))
      if (around.length === 1 && around[0]?.path !== root) packages = around
    }
    if (packages.length === 0) throw new Error(`no packages found under ${root}`)
    return { root, packages }
  })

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
