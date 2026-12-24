import { execSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

/**
 * The git repository top-level for `cwd`, or `undefined` when `cwd` is not
 * inside a git repository, git is unavailable, or the path cannot be resolved.
 *
 * Inside a linked worktree, `git rev-parse --show-toplevel` names that
 * worktree's own root, not the main worktree's — so the workspace root is the
 * worktree in use.
 */
export const gitTopLevel = (cwd: string): string | undefined => {
  try {
    // The 2000 ms timeout keeps a stalled git from blocking workspace
    // resolution, which happens at startup of every command. Git's stderr is
    // deliberately discarded: the failure path returns undefined.
    const top = execSync('git rev-parse --show-toplevel', {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    try {
      return realpathSync(top)
    } catch {
      // Valid but not a resolvable symlink; happens with dangling symlinks in git worktrees.
      return top
    }
  } catch {
    return undefined
  }
}
