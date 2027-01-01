import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Data } from 'effect'
import type { Claim } from './claims.js'
import type { ClaimSource } from './source.js'

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

/** Thrown when a lock operation cannot proceed. */
export class LockError extends Data.TaggedError('LockError')<{
  readonly message: string
}> {}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The lock file format version. */
export const LOCK_VERSION = 1

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** How an agreement was made. */
export type Through = 'terminal' | 'agent' | 'elicitation'

/** The record of who agreed a claim and when. */
export interface AgreeRecord {
  /** The git identity (name + email) or os username of who agreed. */
  readonly by: string
  /** ISO timestamp when the agreement was recorded. */
  readonly at: string
  /**
   * How the agreement came about.
   * - `terminal`: the user ran `krudo agree` by hand.
   * - `agent`: called through the daemon or the MCP door.
   * - `elicitation`: the harness put the question to the user.
   */
  readonly through: Through
  /** The agent host, when known (e.g. CLAUDECODE). */
  readonly host?: string | undefined
  /** The brief the agreement came from, when any. */
  readonly brief?: string | undefined
}

/** One observe with its hash and agreed text. */
export interface ObserveRecord {
  /** The executor tag name used as the boundary key. */
  readonly boundary: string
  /** The sha256 of the squashed observe text. */
  readonly hash: string
  /** The observe text as it was when agreed. */
  readonly text: string
  /**
   * When true, this boundary was a todo at the time it was agreed.
   * A todo has no real observe; `observe-changed` is suppressed for todo boundaries.
   */
  readonly todo?: true | undefined
}

/** The hash of a claim at a point in time. */
export interface Fingerprint {
  /** The overall hash of name + givens + registrations + observe hashes. */
  readonly hash: string
  /** The squashed claim name. */
  readonly name: string
  /** The squashed given names, in order. */
  readonly givens: ReadonlyArray<string>
  /** The executor keys (tag names), in order. */
  readonly registrations: ReadonlyArray<string>
  /** One entry per executor, in registration order. */
  readonly observes: ReadonlyArray<ObserveRecord>
}

/** A "not proven at this boundary" record. */
export interface NotProvenRecord {
  /** The executor tag name. */
  readonly boundary: string
  /** Why this boundary is not proven here. */
  readonly reason: string
  /** Who made the call. */
  readonly owner: string
}

/** One claim in the lock file. */
export interface LockedClaim extends Fingerprint {
  /** The claim's dot-path id, e.g. `shop.add`. */
  readonly id: string
  /** Path of the claim file, relative to the krudo root. */
  readonly file: string
  /** The agreement record. */
  readonly agreed: AgreeRecord
  /** Earlier hashes, oldest first. */
  readonly history: ReadonlyArray<{ readonly hash: string; readonly agreed: AgreeRecord }>
  /** Boundaries that are knowingly not proven, with reasons. */
  readonly notProven: ReadonlyArray<NotProvenRecord>
  /**
   * When a change to the promise was approved in writing, this records the
   * change request number, who approved it, and when.
   * Present only after `krudo agree <brief> change <n>`.
   */
  readonly changeApproved?:
    | {
        readonly n: number
        readonly by: string
        readonly at: string
      }
    | undefined
  /**
   * Observe changes approved in writing, keyed by boundary
   * (executor tag). Keyed per boundary so one approved boundary
   * cannot silently excuse another. Present only after
   * `krudo claim analyse <code>` cleared a foul automatically or
   * `krudo claim agree <code> observe` approved the change.
   */
  readonly observeApproved?:
    | Record<
        string,
        {
          readonly by: string
          readonly at: string
          /** True when the classifier cleared it; false for a user approval. */
          readonly auto: boolean
          /** The classifier verdict + reason, or the user's note. */
          readonly reason: string
        }
      >
    | undefined
}

/** The contents of `krudo/lock.json`. */
export interface LockFile {
  readonly version: typeof LOCK_VERSION
  /** Claims keyed by `lockKey(claim)`. */
  readonly claims: Readonly<Record<string, LockedClaim>>
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Collapses runs of whitespace into a single space and trims ends.
 * Formatting alone must not look like a change to a fingerprint.
 */
export const squash = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * Returns the SHA-256 hex digest of the given UTF-8 text.
 */
export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * The key a claim is stored under in the lock.
 * Uses the code when present (codes are immutable), otherwise the dot-path id.
 */
export const lockKey = (claim: Pick<Claim, 'id' | 'code'>): string => claim.code ?? claim.id

/**
 * Computes the fingerprint of a claim from its current source.
 *
 * The i-th executor of `source.executors` must be the i-th key of `claim.executors`.
 * When the counts differ, throws `LockError`.
 */
export const fingerprint = (
  claim: Pick<Claim, 'id' | 'name' | 'givens' | 'executors'>,
  source: Pick<ClaimSource, 'name' | 'givens' | 'executors'>
): Fingerprint => {
  const registrations = claim.executors
  const sourceExecutors = source.executors

  if (registrations.length !== sourceExecutors.length) {
    throw new LockError({
      message: `claim ${JSON.stringify(claim.id)} has ${registrations.length} executor(s) but source has ${sourceExecutors.length} — cannot fingerprint`
    })
  }

  const observes: Array<ObserveRecord> = []
  for (let i = 0; i < registrations.length; i++) {
    const boundary = registrations[i]!
    const executor = sourceExecutors[i]!
    const observeHash = sha256(squash(executor.observe))
    const record: ObserveRecord = { boundary, hash: observeHash, text: executor.observe }
    // Mark todo boundaries so diffFingerprint can exempt them from observe-changed.
    if (executor.todo !== undefined) {
      observes.push({ ...record, todo: true })
    } else {
      observes.push(record)
    }
  }

  const squashedName = squash(claim.name)
  // givens may be null when exported from nowhere — represent those as an empty string.
  const squashedGivens = claim.givens.map((g) => (g === null ? '' : squash(g)))
  // The hash covers: name, givens, registrations, and each observe hash in order.
  const hashInput = JSON.stringify({
    name: squashedName,
    givens: squashedGivens,
    registrations: [...registrations],
    observeHashes: observes.map((o) => o.hash)
  })
  const hash = sha256(hashInput)

  return {
    hash,
    name: squashedName,
    givens: squashedGivens,
    registrations: [...registrations],
    observes
  }
}

// ---------------------------------------------------------------------------
// File paths
// ---------------------------------------------------------------------------

/** Absolute path of the lock file for a package at `pkgPath`. */
export const lockFile = (pkgPath: string): string => join(pkgPath, 'krudo', 'lock.json')

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

/** The lock a text holds, when it is one: JSON, of the version krudo writes. */
export const parseLock = (text: string): LockFile | undefined => {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null) return undefined
    if ((parsed as LockFile).version !== LOCK_VERSION) return undefined
    return parsed as LockFile
  } catch {
    return undefined
  }
}

/**
 * Reads the lock file from `pkgPath`, or returns `undefined` when absent or unreadable.
 */
export const readLock = (pkgPath: string): LockFile | undefined => {
  const path = lockFile(pkgPath)
  if (!existsSync(path)) return undefined
  try {
    return parseLock(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Writes `lock` to `pkgPath/krudo/lock.json`, atomically via a temp file.
 * Creates the `krudo/` directory if absent.
 */
export const writeLock = (pkgPath: string, lock: LockFile): void => {
  const target = lockFile(pkgPath)
  mkdirSync(join(pkgPath, 'krudo'), { recursive: true })
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

/** The kinds of change that can be found by diffFingerprint. */
export type ChangeKind = 'observe-changed' | 'name-changed' | 'givens-changed' | 'registrations-changed'

/** One difference between the locked fingerprint and the current one. */
export type Change =
  | {
      readonly kind: 'observe-changed'
      readonly key: string
      readonly boundary: string
      /**
       * Position-qualified boundary name for display, e.g. `Cli[1]`, when two
       * or more observes share the boundary name. `boundary` stays the raw
       * name — it keys observeApproved.
       */
      readonly label?: string | undefined
      readonly before: string
      readonly after: string
    }
  | { readonly kind: 'name-changed'; readonly key: string; readonly before: string; readonly after: string }
  | {
      readonly kind: 'givens-changed'
      readonly key: string
      readonly before: ReadonlyArray<string>
      readonly after: ReadonlyArray<string>
    }
  | {
      readonly kind: 'registrations-changed'
      readonly key: string
      readonly before: ReadonlyArray<string>
      readonly after: ReadonlyArray<string>
    }

/**
 * Returns one Change per difference between the locked fingerprint and the current one.
 * Pure — nothing is read or written.
 */
export const diffFingerprint = (
  key: string,
  locked: Pick<LockedClaim, 'name' | 'givens' | 'registrations' | 'observes'>,
  now: Fingerprint
): ReadonlyArray<Change> => {
  const changes: Array<Change> = []

  // Name.
  if (locked.name !== now.name) {
    changes.push({ kind: 'name-changed', key, before: locked.name, after: now.name })
  }

  // Givens.
  if (JSON.stringify(locked.givens) !== JSON.stringify(now.givens)) {
    changes.push({ kind: 'givens-changed', key, before: locked.givens, after: now.givens })
  }

  // Registrations.
  if (JSON.stringify(locked.registrations) !== JSON.stringify(now.registrations)) {
    changes.push({ kind: 'registrations-changed', key, before: locked.registrations, after: now.registrations })
  }

  // Observes — compare positionally to handle multiple executors on the same boundary.
  // FIX #123: use positional comparison, not Map-by-boundary (which deduplicates same-boundary entries).
  // Count boundary occurrences first, so a repeated boundary's changes can carry a
  // position-qualified display label; unique boundaries keep label undefined.
  const boundaryCounts = new Map<string, number>()
  for (const obs of now.observes) boundaryCounts.set(obs.boundary, (boundaryCounts.get(obs.boundary) ?? 0) + 1)
  for (let i = 0; i < now.observes.length; i++) {
    const nowObs = now.observes[i]!
    const lockedObs = locked.observes[i]
    if (!lockedObs) continue // new registration — not a change here (guard handles unagreed-claim)
    if (lockedObs.boundary !== nowObs.boundary) continue // boundary mismatch — skip
    if (lockedObs.hash !== nowObs.hash) {
      // A boundary that is currently a todo had its observe replaced with an empty placeholder.
      // This is an intentional deferral — not a promise edit. Suppress observe-changed.
      // Symmetrically, if the boundary *was* a todo and now has a real observe, that is a
      // promotion: suppress it here too — the author must re-agree to freeze the new observe.
      if (nowObs.todo || lockedObs.todo) continue
      // Position-qualified label for messages: when two or more entries share this
      // boundary, the position suffix names the right executor. The boundary itself
      // stays plain — approval keying and the hash input use it as-is.
      const label =
        now.observes.filter((o) => o.boundary === nowObs.boundary).length > 1
          ? `${nowObs.boundary}[${i}]`
          : nowObs.boundary
      changes.push({
        kind: 'observe-changed',
        key,
        boundary: nowObs.boundary,
        ...(boundaryCounts.get(nowObs.boundary)! > 1 ? { label: `${nowObs.boundary}[${i}]` } : {}),
        before: lockedObs.text,
        after: nowObs.text
      })
    }
  }

  return changes
}

// ---------------------------------------------------------------------------
// agree
// ---------------------------------------------------------------------------

/** One entry for the agree() call. */
export interface AgreeEntry {
  readonly claim: Pick<Claim, 'id' | 'code'>
  readonly fp: Fingerprint
  readonly file: string
}

/** What agree() reports per entry. */
export interface AgreeEntryResult {
  readonly key: string
  readonly file: string
  readonly hash: string
  readonly changed: boolean
}

/**
 * Writes the agreed state for every entry in `entries` into `pkgPath/krudo/lock.json`.
 *
 * - A new claim gets a fresh entry.
 * - A claim whose hash has not changed is left exactly as it was.
 * - A claim whose hash changed gets its old hash moved into history.
 * - A claim that is in the lock but not in entries is kept (a removed claim is guard's concern).
 *
 * Returns one AgreeEntryResult per entry.
 */
export const agree = async ({
  pkgPath,
  entries,
  agreed
}: {
  readonly pkgPath: string
  readonly entries: ReadonlyArray<AgreeEntry>
  readonly agreed: AgreeRecord
}): Promise<ReadonlyArray<AgreeEntryResult>> => {
  const existing = readLock(pkgPath) ?? { version: LOCK_VERSION, claims: {} }
  const claims: Record<string, LockedClaim> = { ...existing.claims }
  const results: Array<AgreeEntryResult> = []

  for (const entry of entries) {
    const key = entry.claim.code ?? entry.claim.id
    const fp = entry.fp
    const current = claims[key]

    if (current === undefined) {
      // New entry.
      claims[key] = {
        id: entry.claim.id,
        file: entry.file,
        hash: fp.hash,
        name: fp.name,
        givens: fp.givens,
        registrations: fp.registrations,
        observes: fp.observes,
        agreed,
        history: [],
        notProven: []
      }
      results.push({ key, file: entry.file, hash: fp.hash, changed: false })
    } else if (current.hash === fp.hash) {
      // Unchanged — keep exactly as-is.
      results.push({ key, file: entry.file, hash: fp.hash, changed: false })
    } else {
      // Hash changed — move old hash into history.
      claims[key] = {
        ...current,
        hash: fp.hash,
        name: fp.name,
        givens: fp.givens,
        registrations: fp.registrations,
        observes: fp.observes,
        agreed,
        history: [...current.history, { hash: current.hash, agreed: current.agreed }],
        file: entry.file
      }
      results.push({ key, file: entry.file, hash: fp.hash, changed: true })
    }
  }

  writeLock(pkgPath, { version: LOCK_VERSION, claims })
  return results
}

/**
 * Adds or replaces a "not proven at this boundary" record in the lock.
 * Pure — returns the updated lock without writing it.
 */
export const recordNotProven = (lock: LockFile, key: string, record: NotProvenRecord): LockFile => {
  const existing = lock.claims[key]
  if (!existing) return lock
  const notProven = [...existing.notProven.filter((np) => np.boundary !== record.boundary), record]
  return {
    ...lock,
    claims: { ...lock.claims, [key]: { ...existing, notProven } }
  }
}

/**
 * Records a change approval on a lock entry.
 * Pure — returns the updated lock without writing it.
 *
 * Called by `krudo agree <brief> change <n>` when the user approves a
 * promise change. The approval is then in writing on the agreed state itself.
 */
export const recordChangeApproved = (
  lock: LockFile,
  key: string,
  record: { readonly n: number; readonly by: string; readonly at: string }
): LockFile => {
  const existing = lock.claims[key]
  if (!existing) return lock
  return {
    ...lock,
    claims: { ...lock.claims, [key]: { ...existing, changeApproved: record } }
  }
}

/**
 * Records an observe-change approval on a lock entry, keyed by
 * boundary. Pure — returns the updated lock without writing it.
 *
 * A missing entry returns the lock unchanged.
 */
export const recordObserveApproved = (
  lock: LockFile,
  key: string,
  boundary: string,
  record: { readonly by: string; readonly at: string; readonly auto: boolean; readonly reason: string }
): LockFile => {
  const existing = lock.claims[key]
  if (!existing) return lock
  const observeApproved = { ...existing.observeApproved, [boundary]: record }
  return {
    ...lock,
    claims: { ...lock.claims, [key]: { ...existing, observeApproved } }
  }
}
