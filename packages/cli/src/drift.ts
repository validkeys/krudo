import { execFileSync, execSync } from 'node:child_process'
import type { Brief } from './briefstore.js'

/**
 * A git revision as krudo takes one from a caller, written out to mirror
 * REVISION_PATTERN in gitrev.ts. Written out again because a test loads this
 * module with node alone, so it imports nothing of krudo. A test in
 * test/drift.test.ts asserts this copy equals gitrev's literal, so the two
 * cannot drift apart silently (issue 17).
 */
export const BASE_COMMIT = /^[A-Za-z0-9][-A-Za-z0-9._/^~@{}]*$/

// ---------------------------------------------------------------------------
// DriftInput
// ---------------------------------------------------------------------------

/**
 * What the drift() function needs to find the three guard rails.
 * All fields are pre-computed by the caller (the verb); no I/O here.
 */
export interface DriftInput {
  /**
   * The files that changed since the base commit (git diff --name-only),
   * plus untracked files. Relative paths from the package root.
   */
  readonly changedFiles: ReadonlyArray<string>
  /** The absolute path of the package directory. */
  readonly packageDir: string
  /**
   * The claim files in the package (relative paths from the package root).
   * Used to decide whether a changed file is a claim file.
   */
  readonly claimFiles: ReadonlyArray<string>
  /**
   * The claims the brief agreed, with the latest status from the evidence.
   */
  readonly agreedClaims: ReadonlyArray<{
    readonly name: string
    readonly claimFile: string
    readonly status: 'passed' | 'failed' | 'vacuous' | 'never-run'
  }>
  /** The open brief. */
  readonly brief: Brief
}

// ---------------------------------------------------------------------------
// DriftFact
// ---------------------------------------------------------------------------

/** The kind of drift fact. */
export type DriftKind = 'changed' | 'outside' | 'against' | 'untouched'

/**
 * One drift fact: a finding from the guard-rail check.
 *
 * - `changed`:  files changed since the base commit (there is always at most one per call)
 * - `outside`:  a claim file changed or added that is not one of the brief's claims
 * - `against`:  an agreed claim that now fails or is vacuous
 * - `untouched`: an agreed claim that was placed or frozen but never run
 */
export interface DriftFact {
  /** Stable id of the form `d1`, `d2`, … assigned in declaration order. */
  readonly id: string
  readonly kind: DriftKind
  /** A plain-English sentence describing the finding. */
  readonly sentence: string
}

// ---------------------------------------------------------------------------
// drift — pure
// ---------------------------------------------------------------------------

/**
 * Computes the three guard rails from the brief and the evidence.
 * Pure — no I/O. The caller passes everything in.
 *
 * Returns one fact per finding, each with a stable id.
 */
export const drift = (input: DriftInput): ReadonlyArray<DriftFact> => {
  const { changedFiles, claimFiles, agreedClaims } = input
  const facts: Array<DriftFact> = []
  let seq = 1

  const briefClaimFiles = new Set(
    // The brief's agreed claims reference claim files.
    agreedClaims.map((c) => c.claimFile)
  )
  const claimFileSet = new Set(claimFiles)

  // ---------------------------------------------------------------------------
  // outside: a claim file changed that is not one of the brief's claims,
  // or a claim file added that the brief did not agree.
  // ---------------------------------------------------------------------------

  for (const file of changedFiles) {
    if (claimFileSet.has(file) && !briefClaimFiles.has(file)) {
      facts.push({
        id: `d${seq++}`,
        kind: 'outside',
        sentence: `${file}: this claim file was changed or added but is not part of this brief`
      })
    }
  }

  // ---------------------------------------------------------------------------
  // against: an agreed claim that now fails or is vacuous.
  // ---------------------------------------------------------------------------

  for (const claim of agreedClaims) {
    if (claim.status === 'failed' || claim.status === 'vacuous') {
      facts.push({
        id: `d${seq++}`,
        kind: 'against',
        sentence: `"${claim.name}" is ${claim.status} — an agreed requirement is not met`
      })
    }
  }

  // ---------------------------------------------------------------------------
  // untouched: a claim the brief placed or froze that was never run.
  // ---------------------------------------------------------------------------

  for (const claim of agreedClaims) {
    if (claim.status === 'never-run') {
      facts.push({
        id: `d${seq++}`,
        kind: 'untouched',
        sentence: `"${claim.name}" has never been run — start with \`krudo run\``
      })
    }
  }

  // ---------------------------------------------------------------------------
  // changed: whenever any file changed, one fact that lists them.
  // The Referee is asked whenever something changed, so it can speak to work
  // outside the agreed requirements in code.
  // ---------------------------------------------------------------------------

  if (changedFiles.length > 0) {
    facts.push({
      id: `d${seq++}`,
      kind: 'changed',
      sentence: `${changedFiles.length} file${changedFiles.length === 1 ? '' : 's'} changed since the brief opened: ${changedFiles.slice(0, 5).join(', ')}${changedFiles.length > 5 ? ` and ${changedFiles.length - 5} more` : ''}`
    })
  }

  return facts
}

// ---------------------------------------------------------------------------
// gitChanged — the only I/O in this module
// ---------------------------------------------------------------------------

/**
 * Returns the files that changed since `baseCommit` (git diff --name-only),
 * plus untracked files, relative to `root`.
 *
 * When `baseCommit` is undefined, is not shaped like a git revision, or git is
 * unavailable, returns an empty list. This is the only place drift touches the world.
 */
export const gitChanged = (root: string, baseCommit: string | undefined): ReadonlyArray<string> => {
  // A recorded base is a sha. Anything not shaped like a git revision is nothing to diff, and must not reach git: one argument can still be read as an option.
  if (!baseCommit || !BASE_COMMIT.test(baseCommit)) return []
  try {
    // Changed files since the base commit. It is one argument to git, never a shell command: it is read from a brief's file.
    const changed = execFileSync('git', ['diff', '--name-only', baseCommit], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f.length > 0)

    // Untracked files (new files not yet committed).
    const untracked = execSync('git ls-files --others --exclude-standard', {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f.length > 0)

    return [...new Set([...changed, ...untracked])]
  } catch {
    return []
  }
}
