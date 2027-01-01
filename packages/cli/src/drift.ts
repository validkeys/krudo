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
 * What the drift() function needs to find the guard rails.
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
   * The claim files whose claim is agreed somewhere in the lock, by any
   * brief, in the same root-relative path space as claimFiles. The lock
   * decides what counts as agreed; a changed file among these is not
   * outside work.
   */
  readonly lockedFiles: ReadonlyArray<string>
  /**
   * The claims the brief agreed, with the latest status from the evidence.
   * The lock already knows each claim's file, so drift does not need it.
   */
  readonly agreedClaims: ReadonlyArray<{
    readonly name: string
    readonly status: 'passed' | 'failed' | 'vacuous' | 'never-run'
  }>
  /** The open brief. */
  readonly brief: Brief
}

// ---------------------------------------------------------------------------
// DriftFact
// ---------------------------------------------------------------------------

/** The kind of drift fact. */
export type DriftKind = 'changed' | 'outside' | 'against' | 'untouched' | 'placed'

/**
 * One drift fact: a finding from the guard-rail check.
 *
 * - `changed`:  files changed since the base commit (there is always at most one per call)
 * - `outside`:  a claim file changed or added that neither the lock agrees nor this brief placed
 * - `against`:  an agreed claim that now fails or is vacuous
 * - `untouched`: an agreed claim that was placed or frozen but never run
 * - `placed`:   a file this brief placed per brief.applied — unagreed, or gone from the claim files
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
 * Computes the guard rails from the brief, the lock and the evidence.
 * Pure — no I/O. The caller passes everything in.
 *
 * Returns one fact per finding, each with a stable id.
 */
export const drift = (input: DriftInput): ReadonlyArray<DriftFact> => {
  const { changedFiles, claimFiles, agreedClaims, lockedFiles } = input
  const facts: Array<DriftFact> = []
  let seq = 1

  const claimFileSet = new Set(claimFiles)
  // review.ts hands lockedFiles, claimFiles, changedFiles and brief.applied
  // in one root-relative path space, so the sets compare without path maths here.
  const lockedSet = new Set(lockedFiles)
  const appliedSet = new Set(input.brief.applied)

  // ---------------------------------------------------------------------------
  // outside: a claim file changed that is agreed nowhere — not in the lock
  // by any brief, and not placed by this brief. The lock decides; a sibling
  // brief's agreement is still an agreement.
  // ---------------------------------------------------------------------------

  for (const file of changedFiles) {
    if (claimFileSet.has(file) && !lockedSet.has(file) && !appliedSet.has(file)) {
      facts.push({
        id: `d${seq++}`,
        kind: 'outside',
        sentence: `${file}: this claim file was changed or added but is not part of this brief`
      })
    }
  }

  // ---------------------------------------------------------------------------
  // placed: the kernel decides over brief.applied, no model. Present but
  // unagreed asks for the agreement; gone or no longer a claim file names
  // the real verbs — there is no verb that drops one file from a brief.
  // ---------------------------------------------------------------------------

  for (const file of input.brief.applied) {
    if (!claimFileSet.has(file)) {
      facts.push({
        id: `d${seq++}`,
        kind: 'placed',
        sentence: `${file}: this file was placed by this brief but is gone or is no longer a claim file — re-run \`krudo brief generate ${input.brief.id}\` to re-place it, or \`krudo brief ${input.brief.id} archive\` / \`krudo brief ${input.brief.id} delete\` to abandon it`
      })
    } else if (!lockedSet.has(file)) {
      facts.push({
        id: `d${seq++}`,
        kind: 'placed',
        sentence: `${file}: this claim file was placed by this brief but is not agreed yet — run \`krudo brief agree ${input.brief.id}\``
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
    // k is the precise overlap, not two unlike numbers the model can
    // confabulate from: of the changed files, exactly the claim files whose
    // agreement the lock records.
    const n = changedFiles.length
    const k = changedFiles.filter((f) => lockedSet.has(f)).length
    facts.push({
      id: `d${seq++}`,
      kind: 'changed',
      sentence: `${n} file${n === 1 ? '' : 's'} changed since this brief opened: ${changedFiles.slice(0, 5).join(', ')}${n > 5 ? ` and ${n - 5} more` : ''}; of these, ${k} ${k === 1 ? 'is a claim file' : 'are claim files'} whose agreement is recorded in the lock.`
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
