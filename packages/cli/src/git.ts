import { execSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

/**
 * Git could not be asked: it is not there, it did not answer in time, or it
 * refused for a reason that is not the absence of a repository. A caller must
 * not read it as an answer about the directory.
 */
export class GitUnavailable extends Error {}

/**
 * The git repository top-level for `cwd`, or `undefined` when git ran and
 * said there is no repository. Any other failure — git not installed, a
 * timeout, a refusal such as an unsafe repository — throws
 * {@link GitUnavailable}, so "git said there is no repository" and "git
 * could not be asked" never read as one answer.
 *
 * Inside a linked worktree, `git rev-parse --show-toplevel` names that
 * worktree's own root, not the main worktree's — so the workspace root is the
 * worktree in use.
 */
export const gitTopLevel = (cwd: string): string | undefined => {
  // The timeout keeps a stalled git from blocking workspace resolution,
  // which happens at startup of every command.
  const timeoutMs = 2000
  try {
    // Git's stderr is captured to tell the answers apart, never printed, and
    // git is asked in English so the answer reads the same on every machine.
    const top = execSync('git rev-parse --show-toplevel', {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
    try {
      return realpathSync(top)
    } catch {
      // Valid but not a resolvable symlink; happens with dangling symlinks in git worktrees.
      return top
    }
  } catch (error) {
    const failure = error as {
      status?: number | null
      signal?: NodeJS.Signals | null
      stderr?: string | Buffer
      code?: string | undefined
    }
    // Git ran, refused the question the way it refuses a missing repository,
    // and said why: there is no repository here.
    if (failure.status === 128 && String(failure.stderr ?? '').includes('not a git repository')) {
      return undefined
    }
    const stderr = String(failure.stderr ?? '').trim()
    const detail =
      failure.signal === 'SIGTERM'
        ? `it did not answer within ${timeoutMs} ms`
        : stderr !== ''
          ? stderr.split('\n')[0]!
          : failure.code === 'ENOENT'
            ? 'there is no git on PATH, or the directory it would run in is not there'
            : `it exited with status ${failure.status ?? 'unknown'}`
    throw new GitUnavailable(`git could not be asked at ${cwd}: ${detail}`)
  }
}
