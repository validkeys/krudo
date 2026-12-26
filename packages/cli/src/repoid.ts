import { execFileSync, execSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'

// ---------------------------------------------------------------------------
// Remote normalisation
// ---------------------------------------------------------------------------

/**
 * Reduces the three common spellings of one remote URL to a canonical key:
 *   https://github.com/owner/repo.git  →  github.com/owner/repo
 *   https://github.com/owner/repo      →  github.com/owner/repo
 *   git@github.com:owner/repo.git      →  github.com/owner/repo
 * A user embedded in the HTTPS URL (https://user@host/…) is stripped.
 */
export const normalizeRemote = (url: string): string => {
  let s = url.trim()
  // git@ SCP form: git@host:path → host/path
  const scp = /^git@([^:]+):(.+)$/.exec(s)
  if (scp) {
    s = `${scp[1]}/${scp[2]}`
  } else {
    // Strip protocol (https://, http://, git://)
    s = s.replace(/^[a-z]+:\/\//, '')
    // Strip optional user@ prefix
    s = s.replace(/^[^@]+@/, '')
  }
  // Drop trailing .git
  s = s.replace(/\.git$/, '')
  return s
}

// ---------------------------------------------------------------------------
// Git introspection
// ---------------------------------------------------------------------------

/** Runs git in `root` and returns the first remote URL, or undefined when there is none. */
export const gitRemote = (root: string): Effect.Effect<string | undefined> =>
  Effect.sync(() => {
    try {
      const out = execSync('git remote get-url origin', { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
        .toString()
        .trim()
      return out.length > 0 ? out : undefined
    } catch {
      // No origin, or not a git repo
      try {
        // Fall back to the first remote of any name
        const remotes = execSync('git remote', { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
          .toString()
          .trim()
        const first = remotes.split('\n')[0]?.trim()
        if (!first) return undefined
        const url = execFileSync('git', ['remote', 'get-url', first], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
          .toString()
          .trim()
        return url.length > 0 ? url : undefined
      } catch {
        return undefined
      }
    }
  })

/**
 * Returns the common git directory for `root` (the `.git` folder, or the
 * shared `.git` for a worktree). Two worktrees of one repository share one
 * common dir; two separate clones do not.
 */
export const gitCommonDir = (root: string): Effect.Effect<string | undefined> =>
  Effect.sync(() => {
    try {
      // --git-common-dir is available since git 2.5; it resolves to the shared
      // .git folder for a linked worktree, and to the main .git for the main tree.
      const out = execSync('git rev-parse --absolute-git-dir', { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
        .toString()
        .trim()
      // For a linked worktree, --absolute-git-dir gives the per-worktree dir.
      // We want the shared one, which is one level up for typical setups.
      // Use --git-common-dir for the canonical answer.
      const common = execSync('git rev-parse --git-common-dir', { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
        .toString()
        .trim()
      // git may return a relative path; make it absolute based on the git dir.
      if (common.startsWith('/') || common.startsWith('\\') || /^[A-Za-z]:/.test(common)) {
        return common
      }
      // The common dir is relative to the worktree root (not the git dir).
      const gitDir = out.startsWith('/') ? out : join(root, out)
      return join(gitDir, '..', common)
    } catch {
      return undefined
    }
  })

// ---------------------------------------------------------------------------
// Repository key
// ---------------------------------------------------------------------------

/**
 * Returns the stable key for a repository.
 *
 * When a remote is known, the key is the normalised remote URL — so all
 * worktrees of one hosted repository share one key.
 *
 * When there is no remote (a local repo), the key is derived from the common
 * git directory, so two worktrees of one local repository share one key, but
 * two independent local repositories do not.
 */
export const repositoryKey = (remote: string | undefined, commonDir: string | undefined): string => {
  if (remote) return normalizeRemote(remote)
  // No remote: use the real path of the common .git folder as the unique key.
  // We normalise the separator and trim leading separators so the key is portable.
  const dir = (commonDir ?? 'unknown').replace(/\\/g, '/').replace(/\/$/, '')
  // Produce a human-readable slug from the path tail (last two segments).
  const parts = dir.split('/')
  return `local/${parts.slice(-2).join('/')}`
}

// ---------------------------------------------------------------------------
// Memory home and file paths
// ---------------------------------------------------------------------------

/**
 * The directory where krudo keeps its per-repository memory files.
 * Overridden by the `KRUDO_MEMORY_HOME` environment variable, which is
 * set to a temporary folder in tests.
 */
export const memoryHome = (): string =>
  process.env['KRUDO_MEMORY_HOME'] ?? join(homedir(), '.config', 'krudo', 'memory')

/**
 * The JSONL file for one repository, inside the memory home.
 * The key is embedded as a folder name so each repository is isolated.
 * Slashes in the key become path separators, so the structure mirrors the
 * remote's host/owner/repo layout on disk.
 */
export const memoryFile = (key: string): string => join(memoryHome(), key, 'memory.jsonl')

/**
 * The memory file of the repository at `root`: where `memoryOf` writes
 * through the memory server, and where `krudo recall search` reads the same
 * lessons back as a file.
 */
export const memoryFilePath = (root: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const remote = yield* gitRemote(root)
    const commonDir = yield* gitCommonDir(root)
    return memoryFile(repositoryKey(remote, commonDir))
  })
