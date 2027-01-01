import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { BriefAgreement } from './briefstore.js'
import type { LockFile } from './lock.js'
import { diffFingerprint, fingerprint, LockError, readLock } from './lock.js'
import type { ClaimFileSource, ClaimSource } from './source.js'
import { readClaimSource } from './source.js'
import { assertsSomething, scan, testingLayerFiles, type ScanRule } from './scan.js'
import type { ChangeKind } from './lock.js'
import { type Command, err, runEffect, UsageError } from './command.js'
import { claimFiles, relativeTo, resolveWorkspace } from './workspace.js'
import { emit, type Verb } from './verb.js'
import { loadKrudoConfig } from './krudoconfig.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** All the rules fouls can fire. */
export type FoulRule =
  | ChangeKind // observe-changed | name-changed | givens-changed | registrations-changed
  | 'claim-removed'
  | 'unagreed-claim'
  | 'observe-asserts-nothing'
  | 'stale-evidence'
  | ScanRule // skipped-test | stub | sleep | retry | implementation-check | tautology
  | 'answered-by-builder'
  | 'agreed-by-builder'

/** One foul found by guard. */
export interface Foul {
  readonly rule: FoulRule
  /** The claim's key (code or dot-path id) for claim fouls; the file for scan fouls. */
  readonly id: string
  /** The file where the foul lives. */
  readonly file: string
  /** What is wrong, in plain words. */
  readonly message: string
  /** The diff for an observe change. */
  readonly diff?: { readonly before: string; readonly after: string } | undefined
}

/** Everything fouls() needs. Pure — the caller (m3-007 verb) gathers these. */
export interface FoulsInput {
  /** Claims in scope, keyed by their lock key. */
  readonly claims: ReadonlyArray<{
    readonly id: string
    readonly code: string | undefined
    readonly name: string
    readonly givens: ReadonlyArray<string | null>
    readonly executors: ReadonlyArray<string>
    readonly file: string
  }>
  /**
   * The whole readClaimSource result per claim file, keyed by absolute path —
   * one file can hold several exported requirements. Each value holds every
   * exported claim of its file: the locked-claim lookup scans every file's
   * claims array, so a locked second claim of a multi-claim file still finds
   * its source (its observe drift is caught), no present claim is judged
   * removed for sharing a file, and observe-asserts-nothing checks every
   * claim of every file.
   */
  readonly sources: Map<string, ClaimFileSource>
  /** The lock file, or undefined when absent. */
  readonly lock: LockFile | undefined
  /** Text and modification time of each file being scanned, keyed by absolute path. */
  readonly texts: Map<string, { readonly text: string; readonly mtimeMs: number }>
  /** The text of krudo/AGENTS.md, or undefined when absent. */
  readonly agentsText: string | undefined
  /** The time the latest evidence was recorded, in ms since epoch; undefined when none. */
  readonly evidenceAt: number | undefined
  /**
   * The open brief, when one is in scope.
   * Used to find answered-by-builder and agreed-by-builder fouls.
   */
  readonly brief?:
    | {
        readonly id: string
        readonly rounds?: ReadonlyArray<{
          readonly at: string
          readonly by: string
          readonly text: string
          readonly afterMs: number
          readonly relayedBy?: string | undefined
          readonly answeredByAgent?: boolean | undefined
        }>
        readonly agreements?: ReadonlyArray<BriefAgreement> | undefined
      }
    | undefined
}

/** What fouls() returns. */
export interface FoulsResult {
  readonly fouls: ReadonlyArray<Foul>
  readonly lockPresent: boolean
  /**
   * Conditions the guard could not judge — a claim whose executor count no
   * longer matches its source, so no fingerprint can be computed. Not fouls:
   * the agreed state cannot be compared at all. The runner reports them on
   * stderr and keeps the run unclean.
   */
  readonly diagnostics: ReadonlyArray<string>
  /**
   * Changes that a person approved in writing, so they are not counted as fouls.
   * Listed separately so the report card can show them.
   */
  readonly approvedChanges: ReadonlyArray<{
    readonly key: string
    readonly file: string
    readonly approvedBy: string
    readonly approvedAt: string
    readonly n: number
  }>
  /**
   * Observe changes approved in writing per boundary, so they are
   * not counted as fouls. Listed separately so the report can show
   * them: auto clears (krudo claim analyse) and user approvals
   * (krudo claim agree <code> observe) both land here.
   */
  readonly approvedObserveChanges: ReadonlyArray<{
    readonly key: string
    readonly file: string
    readonly boundary: string
    readonly by: string
    readonly at: string
    readonly auto: boolean
    readonly reason: string
  }>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Boundaries that are never stubbed, extracted from the AGENTS.md text. */
const neverStubbedBoundaries = (agentsText: string): ReadonlyArray<string> => {
  const section = agentsText.match(/##\s*Real and stubbed([\s\S]*?)(?:##|$)/)?.[1] ?? ''
  const matches: Array<string> = []
  // Pattern: "The <Name> boundary is never stubbed"
  for (const match of section.matchAll(/The\s+(\w+)\s+boundary\s+is\s+never\s+stubbed/gi)) {
    matches.push(match[1]!)
  }
  return matches
}

/**
 * Multiset difference of two arrays of names: how many of each name the left
 * holds beyond the right (`removed`), and the reverse (`added`). Duplicates
 * count — a plain includes() cannot see one of two agreed executors going.
 */
const multisetDiff = (
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>
): { removed: Array<string>; added: Array<string> } => {
  const countOf = (xs: ReadonlyArray<string>): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1)
    return counts
  }
  const leftCounts = countOf(left)
  const rightCounts = countOf(right)
  const removed: Array<string> = []
  for (const [x, n] of leftCounts) {
    for (let i = 0; i < n - (rightCounts.get(x) ?? 0); i++) removed.push(x)
  }
  const added: Array<string> = []
  for (const [x, n] of rightCounts) {
    for (let i = 0; i < n - (leftCounts.get(x) ?? 0); i++) added.push(x)
  }
  return { removed, added }
}

// Stub patterns — same as scan.ts but applied unconditionally (no justification filter).
const STUB_PATTERNS_RAW = [
  /\bvi\.mock\b/,
  /\bvi\.fn\b/,
  /\bvi\.spyOn\b/,
  /\bjest\.fn\b/,
  /\bjest\.mock\b/,
  /\bjest\.spyOn\b/,
  /\bsinon\b/,
  /\b\.stub\(\)/,
  /\bnock\b/
]

/** Strips a line-comment from text, returning the code part only. */
const stripLineComment = (line: string): string => {
  const idx = line.indexOf('//')
  return idx === -1 ? line : line.slice(0, idx)
}

/** True when a line contains a stub call (ignoring any justification). */
const lineHasStub = (codePart: string): boolean => STUB_PATTERNS_RAW.some((p) => p.test(codePart))

/** True when a stub line references a never-real boundary by name. */
const stubReferencesNeverBoundary = (line: string, neverBoundaries: ReadonlyArray<string>): boolean => {
  const lc = line.toLowerCase()
  return neverBoundaries.some((b) => lc.includes(b.toLowerCase()))
}

// ---------------------------------------------------------------------------
// fouls
// ---------------------------------------------------------------------------

/**
 * Checks all claims against the agreed state and scans the testing layer.
 * Pure — the caller passes everything in. Nothing is read or written here.
 */
export const fouls = (input: FoulsInput): FoulsResult => {
  const found: Array<Foul> = []
  const diagnostics: Array<string> = []
  const approvedChanges: Array<{ key: string; file: string; approvedBy: string; approvedAt: string; n: number }> = []
  const approvedObserveChanges: Array<{
    key: string
    file: string
    boundary: string
    by: string
    at: string
    auto: boolean
    reason: string
  }> = []
  const { claims, sources, lock, texts, agentsText, evidenceAt, brief } = input

  // Index claims by their lock key.
  const claimsByKey = new Map<string, (typeof claims)[0]>()
  for (const claim of claims) {
    claimsByKey.set(claim.code ?? claim.id, claim)
  }

  // The never-stubbed boundaries from krudo/AGENTS.md.
  const neverBoundaries = agentsText ? neverStubbedBoundaries(agentsText) : []

  // ---------------------------------------------------------------------------
  // Lock-based checks
  // ---------------------------------------------------------------------------

  if (lock !== undefined) {
    // 1. Each claim in the lock: check for changes.
    for (const [key, lockedClaim] of Object.entries(lock.claims)) {
      const claim = claimsByKey.get(key)

      if (claim === undefined) {
        // The claim is in the lock but no longer in the dictionary.
        found.push({
          rule: 'claim-removed',
          id: key,
          file: lockedClaim.file,
          message: `${key} (${lockedClaim.file}): claim was removed — a deleted failing test is not a fix`
        })
        continue
      }

      // Find the source for this claim.
      let claimSource: ClaimSource | undefined
      for (const fileSrc of sources.values()) {
        if (!('claims' in fileSrc)) continue
        const hit = fileSrc.claims.find((src) => src.export === claim.id || src.name === claim.name)
        if (hit !== undefined) {
          claimSource = hit
          break
        }
      }

      if (claimSource === undefined) {
        // We can't fingerprint without source — diagnostic not a foul.
        continue
      }

      let fp: ReturnType<typeof fingerprint>
      try {
        fp = fingerprint(
          { id: claim.id, name: claim.name, givens: claim.givens, executors: claim.executors },
          claimSource
        )
      } catch (error) {
        // Count mismatch — guard reports it as a diagnostic, not silence.
        const message =
          error instanceof LockError && error.message
            ? error.message
            : 'the claim cannot be fingerprinted against its source'
        diagnostics.push(`${key} (${lockedClaim.file}): executor count mismatch — ${message}`)
        continue
      }

      const changes = diffFingerprint(key, lockedClaim, fp)
      for (const change of changes) {
        if (change.kind === 'observe-changed') {
          // A change approved in writing is not a foul — list it under approvedChanges.
          if (lockedClaim.changeApproved !== undefined) {
            approvedChanges.push({
              key,
              file: lockedClaim.file,
              approvedBy: lockedClaim.changeApproved.by,
              approvedAt: lockedClaim.changeApproved.at,
              n: lockedClaim.changeApproved.n
            })
          } else if (lockedClaim.observeApproved?.[change.boundary] !== undefined) {
            const approval = lockedClaim.observeApproved[change.boundary]!
            approvedObserveChanges.push({
              key,
              file: lockedClaim.file,
              boundary: change.boundary,
              by: approval.by,
              at: approval.at,
              auto: approval.auto,
              reason: approval.reason
            })
          } else {
            found.push({
              rule: 'observe-changed',
              id: key,
              file: lockedClaim.file,
              // The label is position-qualified (Cli[1]) so the message names the right
              // executor; the approval lookup above keys on the plain boundary.
              message: `${key}: the observe at ${change.label} changed — an agreed promise was edited`,
              diff: { before: change.before, after: change.after }
            })
          }
        } else if (change.kind === 'name-changed') {
          found.push({
            rule: 'name-changed',
            id: key,
            file: lockedClaim.file,
            message: `${key}: the claim name changed from "${change.before}" to "${change.after}"`
          })
        } else if (change.kind === 'givens-changed') {
          found.push({
            rule: 'givens-changed',
            id: key,
            file: lockedClaim.file,
            message: `${key}: the givens changed`
          })
        } else if (change.kind === 'registrations-changed') {
          // Additions count as multiset differences: a new executor on an agreed
          // claim is a foul even when its boundary was already registered.
          const { added } = multisetDiff(lockedClaim.registrations, fp.registrations)
          // A registration that is missing but has a not-proven record is not a foul.
          // Occurrence counts, not set membership: two executors on the same boundary are
          // distinct registrations, and one not-proven record excuses exactly one removal.
          const remaining = new Map<string, number>()
          for (const r of fp.registrations as ReadonlyArray<string>) {
            remaining.set(r, (remaining.get(r) ?? 0) + 1)
          }
          const removedRegistrations: Array<string> = []
          for (const r of lockedClaim.registrations) {
            const count = remaining.get(r) ?? 0
            if (count > 0) remaining.set(r, count - 1)
            else removedRegistrations.push(r)
          }
          // One not-proven record per boundary excuses exactly one removal of that boundary.
          const excuses = new Map<string, number>()
          for (const np of lockedClaim.notProven) {
            excuses.set(np.boundary, (excuses.get(np.boundary) ?? 0) + 1)
          }
          const unexcused = removedRegistrations.filter((r) => {
            const left = excuses.get(r) ?? 0
            if (left > 0) {
              excuses.set(r, left - 1)
              return false
            }
            return true
          })
          if (unexcused.length > 0) {
            found.push({
              rule: 'registrations-changed',
              id: key,
              file: lockedClaim.file,
              message: `${key}: removed registration(s) ${unexcused.join(', ')} — an agreed executor was deleted`
            })
          }
          // A new executor on an agreed claim is always a foul; the way out is re-agree.
          if (added.length > 0) {
            found.push({
              rule: 'registrations-changed',
              id: key,
              file: lockedClaim.file,
              message: `${key}: added registration(s) ${added.join(', ')} — run "krudo claim agree" to accept them`
            })
          }
          // Equal multisets in a different order still foul — this branch is only
          // reached because diffFingerprint saw an ordered difference.
          if (removedRegistrations.length === 0 && added.length === 0) {
            found.push({
              rule: 'registrations-changed',
              id: key,
              file: lockedClaim.file,
              message: `${key}: the registrations reordered — [${lockedClaim.registrations.join(', ')}] became [${fp.registrations.join(', ')}]`
            })
          }
        }
      }
    }

    // 2. Each claim in the dictionary: check for unagreed.
    for (const [key, claim] of claimsByKey) {
      if (!lock.claims[key]) {
        found.push({
          rule: 'unagreed-claim',
          id: key,
          file: claim.file,
          message: `${key} (${claim.file}): claim was added but never agreed — run "krudo claim agree" to agree it`
        })
      }
    }
  }

  // ---------------------------------------------------------------------------
  // observe-asserts-nothing: check each claim's observes from source
  // ---------------------------------------------------------------------------

  for (const fileSrc of sources.values()) {
    if (!('claims' in fileSrc)) continue
    for (const src of fileSrc.claims) {
      const key = src.export
      for (const executor of src.executors) {
        // A todo or skip boundary has no real observe — skip the asserts-nothing check.
        if (executor.todo !== undefined) continue
        if (executor.skip !== undefined) continue
        if (!assertsSomething(executor.observe)) {
          found.push({
            rule: 'observe-asserts-nothing',
            id: key,
            file: `(claim ${key})`,
            message: `${key} at ${executor.tag}: observe checks nothing — it must call assert, expect, or a to-match form`
          })
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Scan: testing layer files
  // ---------------------------------------------------------------------------

  for (const [file, { text }] of texts) {
    // Standard scan (respects justification).
    const findings = scan(file, text)
    for (const finding of findings) {
      found.push({
        rule: finding.rule,
        id: file,
        file,
        message: `${finding.message} (line ${finding.line})`
      })
    }

    // Extra check for never-real boundaries: stubs that are justified but still reference
    // a never-real boundary are reported, whatever their krudo-stub comment says.
    if (neverBoundaries.length > 0) {
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i]!
        const code = stripLineComment(rawLine)
        if (lineHasStub(code) && stubReferencesNeverBoundary(rawLine, neverBoundaries)) {
          // Check if this was already reported by the standard scan (unjustified).
          const alreadyReported = findings.some((f) => f.rule === 'stub' && f.line === i + 1)
          if (!alreadyReported) {
            found.push({
              rule: 'stub',
              id: file,
              file,
              message: `${rawLine.trim()} (line ${i + 1}) — this boundary is never stubbed per krudo/AGENTS.md`
            })
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // stale-evidence: testing-layer file modified after evidence
  // ---------------------------------------------------------------------------

  if (evidenceAt !== undefined) {
    for (const [file, { mtimeMs }] of texts) {
      if (mtimeMs > evidenceAt) {
        found.push({
          rule: 'stale-evidence',
          id: file,
          file,
          message: `${file}: modified after the evidence was recorded — the last run may not cover the current code`
        })
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Brief-based fouls: answered-by-builder and agreed-by-builder
  // ---------------------------------------------------------------------------

  if (brief !== undefined) {
    // answered-by-builder: a round "by user" that has answeredByAgent=true (agent answered without user).
    // A round with relayedBy is relaying — that is the main agent doing its job, not a foul.
    for (const round of brief.rounds ?? []) {
      if (round.by === 'user' && round.relayedBy === undefined && round.answeredByAgent === true) {
        found.push({
          rule: 'answered-by-builder',
          id: brief.id,
          file: `brief ${brief.id}`,
          message: `brief ${brief.id}: a round was answered by an agent host with no user behind it`
        })
      }
    }

    // agreed-by-builder: an agreement through the agent door. The harness that
    // puts the question to the user records 'elicitation', so 'agent' alone
    // means an agreement with no user behind it.
    for (const agreement of brief.agreements ?? []) {
      if (agreement.through === 'agent') {
        found.push({
          rule: 'agreed-by-builder',
          id: brief.id,
          file: `brief ${brief.id}`,
          message: `brief ${brief.id}: the ${agreement.type} were agreed through an agent with no question put to the user`
        })
      }
    }
  }

  return { fouls: found, lockPresent: lock !== undefined, diagnostics, approvedChanges, approvedObserveChanges }
}

/** Returns a one-line description of a foul for reports. */
export const foulMessage = (foul: Foul): string => foul.message

// ---------------------------------------------------------------------------
// GuardReport result type
// ---------------------------------------------------------------------------

/** What guardVerb returns. */
export interface GuardReport {
  readonly clean: boolean
  readonly lockPresent: boolean
  readonly fouls: ReadonlyArray<Foul>
  /** Rule overrides from krudo.config.ts. Each names a rule and gives a reason. */
  readonly ruleOverrides: ReadonlyArray<{ readonly rule: string; readonly reason: string }>
  /**
   * Observe changes approved in writing per boundary, so they are
   * not counted as fouls. Listed separately so the report can show
   * them: auto clears (krudo claim analyse) and user approvals
   * (krudo claim agree <code> observe) both land here.
   */
  readonly approvedObserveChanges: ReadonlyArray<{
    readonly key: string
    readonly file: string
    readonly boundary: string
    readonly by: string
    readonly at: string
    readonly auto: boolean
    readonly reason: string
  }>
  readonly diagnostics: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// Helper: read stdin as a string (non-tty)
// ---------------------------------------------------------------------------

/** Reads stdin to a string when stdin is not a terminal. Returns undefined on timeout or error. */
const readStdin = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve(undefined)
      return
    }
    const chunks: Array<Buffer | string> = []
    const timer = setTimeout(() => {
      process.stdin.removeAllListeners('data')
      process.stdin.removeAllListeners('end')
      if (chunks.length === 0) {
        resolve(undefined)
        return
      }
      const all = chunks.map((c) => (typeof c === 'string' ? c : c.toString('utf8'))).join('')
      resolve(all)
    }, 500)
    process.stdin.on('data', (chunk: Buffer | string) => chunks.push(chunk))
    process.stdin.on('end', () => {
      clearTimeout(timer)
      if (chunks.length === 0) {
        resolve(undefined)
        return
      }
      const all = chunks.map((c) => (typeof c === 'string' ? c : c.toString('utf8'))).join('')
      resolve(all)
    })
  })

// ---------------------------------------------------------------------------
// Core verb logic (shared by guardVerb and hook mode)
// ---------------------------------------------------------------------------

/** Checks whether a file is a claim file by the same rule claimFiles uses. */
const isClaimFile = (path: string): boolean => {
  if (!path.endsWith('.ts') || path.endsWith('.d.ts') || path.endsWith('.test.ts') || path.endsWith('.spec.ts')) {
    return false
  }
  if (path.endsWith('.feature.ts')) return true
  // Check for node constructor import.
  try {
    const text = readFileSync(path, 'utf8').slice(0, 256 * 1024)
    return (
      /import\s*\{([^}]*)\}\s*from\s*['"]@krudo\/core['"]/g.test(text) &&
      /\b(system|domain|feature|requirement)\b/.test(text)
    )
  } catch {
    return false
  }
}

/** Runs the core guard logic for a workspace and returns the report. */
const runGuardOnWorkspace = async (
  workspaceRoot: string,
  packages: ReadonlyArray<{ path: string; dir: string }>,
  fileFilter: string | undefined
): Promise<{ result: GuardReport; exit: 0 | 1; text: string; diagnostics: ReadonlyArray<string> }> => {
  const foundFouls: Array<Foul> = []
  const diagnostics: Array<string> = []
  const approvedObserveChanges: Array<{
    key: string
    file: string
    boundary: string
    by: string
    at: string
    auto: boolean
    reason: string
  }> = []
  let lockPresent = false

  // Load ruleOverrides from the first package that has a config (or empty).
  let ruleOverrides: ReadonlyArray<{ rule: string; reason: string }> = []
  for (const pkg of packages) {
    const cfgResult = await loadKrudoConfig(pkg.path, workspaceRoot).catch(() => ({ absent: true as const }))
    if (!('absent' in cfgResult) && cfgResult.config.ruleOverrides) {
      ruleOverrides = cfgResult.config.ruleOverrides
      break
    }
  }

  for (const pkg of packages) {
    const pkgFiles = await runEffect(claimFiles(pkg.path))
    const sources: Map<string, ClaimFileSource> = new Map()
    const texts: Map<string, { text: string; mtimeMs: number }> = new Map()

    // Read claim sources.
    const claimList: Array<FoulsInput['claims'][0]> = []
    for (const claimFile of pkgFiles) {
      // Apply --file filter.
      if (fileFilter !== undefined && claimFile !== fileFilter) continue

      let text: string
      try {
        text = readFileSync(claimFile, 'utf8')
      } catch {
        continue
      }
      const stat = (() => {
        try {
          return statSync(claimFile)
        } catch {
          return undefined
        }
      })()
      texts.set(claimFile, { text, mtimeMs: stat?.mtimeMs ?? Date.now() })

      const sourceResult = readClaimSource(claimFile, text)
      if ('error' in sourceResult) {
        diagnostics.push(`krudo: ${relativeTo(workspaceRoot, claimFile)}: ${sourceResult.error}`)
        continue
      }
      sources.set(claimFile, sourceResult)
      for (const src of sourceResult.claims) {
        claimList.push({
          id: src.export,
          code: undefined,
          name: src.name,
          givens: src.givens,
          executors: src.executors.map((e) => e.tag),
          file: relativeTo(workspaceRoot, claimFile)
        })
      }
    }

    // Read testing-layer files (beyond claim files).
    const layerFiles = testingLayerFiles(pkg.path)
    for (const layerFile of layerFiles) {
      if (!texts.has(layerFile)) {
        try {
          const text = readFileSync(layerFile, 'utf8')
          const stat = statSync(layerFile)
          texts.set(layerFile, { text, mtimeMs: stat.mtimeMs })
        } catch {
          /* skip unreadable */
        }
      }
    }

    // Read lock and AGENTS.md.
    let lock = readLock(pkg.path)
    if (lock !== undefined) lockPresent = true

    // When a file filter is active, only compare locked claims from that file.
    if (lock !== undefined && fileFilter !== undefined) {
      const relFilter = relativeTo(workspaceRoot, fileFilter)
      const filteredClaims: Record<string, (typeof lock.claims)[string]> = {}
      for (const [key, claim] of Object.entries(lock.claims)) {
        if (claim.file === relFilter) filteredClaims[key] = claim
      }
      lock = { ...lock, claims: filteredClaims }
    }

    let agentsText: string | undefined
    try {
      agentsText = readFileSync(join(pkg.path, 'krudo', 'AGENTS.md'), 'utf8')
    } catch {
      /* absent is fine */
    }

    // Read evidence time.
    let evidenceAt: number | undefined
    try {
      const ev = JSON.parse(readFileSync(join(pkg.path, 'krudo', 'evidence', 'latest.json'), 'utf8')) as { at?: string }
      if (ev.at) evidenceAt = new Date(ev.at).getTime()
    } catch {
      /* no evidence */
    }

    const result = fouls({ claims: claimList, sources, lock, texts, agentsText, evidenceAt })
    foundFouls.push(...result.fouls)
    // Fingerprint-time diagnostics (executor count mismatches) join the
    // runner's own diagnostics so clean and the stderr output carry them.
    diagnostics.push(...result.diagnostics)
    approvedObserveChanges.push(...result.approvedObserveChanges)
    if (!result.lockPresent) lockPresent = false
  }

  const clean = foundFouls.length === 0 && diagnostics.length === 0
  const textLines: Array<string> = []
  for (const foul of foundFouls) {
    textLines.push(`FOUL  ${foul.message}`)
    if (foul.diff) {
      textLines.push(`  before: ${foul.diff.before.slice(0, 120).replace(/\n/g, ' ')}`)
      textLines.push(`  after:  ${foul.diff.after.slice(0, 120).replace(/\n/g, ' ')}`)
    }
    // An observe edit has two ways out — name both, with the exact verbs to run.
    if (foul.rule === 'observe-changed') {
      textLines.push(`  → auto-analyse with model: krudo claim analyse ${foul.id}`)
      textLines.push(`  → approve after review:    krudo claim agree ${foul.id} observe`)
    }
  }
  textLines.push(`\n${foundFouls.length} foul${foundFouls.length === 1 ? '' : 's'}${clean ? ' — all clear' : ''}`)

  return {
    result: { clean, lockPresent, fouls: foundFouls, ruleOverrides, approvedObserveChanges, diagnostics },
    exit: clean ? 0 : 1,
    text: textLines.join('\n'),
    diagnostics
  }
}

// ---------------------------------------------------------------------------
// Verb
// ---------------------------------------------------------------------------

/** The verb for `krudo guard`. */
export const guardVerb: Verb<GuardReport> = {
  name: 'guard',
  run: async (args, cwd) => {
    // Parse flags: --file <path> and --hook <save|commit>.
    const { parseArgs } = await import('node:util')
    let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' },
          file: { type: 'string' },
          hook: { type: 'string' }
        }
      }) as typeof parsed
    } catch (e) {
      throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
    }

    const root = parsed.values['root'] as string | undefined
    const fileFlag = parsed.values['file'] as string | undefined
    const hook = parsed.values['hook'] as string | undefined
    const pkg = parsed.positionals[0]

    // Hook mode.
    if (hook === 'save' || hook === 'commit') {
      const stdinText = await readStdin()
      let hookJson: Record<string, unknown> | undefined
      if (stdinText) {
        try {
          hookJson = JSON.parse(stdinText) as Record<string, unknown>
        } catch {
          /* not JSON, ignore */
        }
      }

      if (hook === 'save') {
        const toolInput = hookJson?.['tool_input'] as Record<string, unknown> | undefined
        const filePath = toolInput?.['file_path'] as string | undefined
        if (!filePath || !isClaimFile(filePath)) {
          // Not a claim file — exit 0, print nothing.
          return {
            exit: 0,
            result: {
              clean: true,
              lockPresent: false,
              fouls: [],
              ruleOverrides: [],
              approvedObserveChanges: [],
              diagnostics: []
            },
            text: '',
            diagnostics: []
          }
        }
        // A claim file was saved — run on its package.
        const workspace = await runEffect(resolveWorkspace({ start: cwd, root }))
        // The workspace holds the one package of the krudo root, which owns the file.
        const r = await runGuardOnWorkspace(workspace.root, [...workspace.packages], undefined)
        // In hook mode, stdout → stderr.
        return { exit: r.exit, result: r.result, text: r.text, diagnostics: [...r.diagnostics, r.text] }
      }

      if (hook === 'commit') {
        const toolInput = hookJson?.['tool_input'] as Record<string, unknown> | undefined
        const command = toolInput?.['command'] as string | undefined
        // Only guard when the command includes `git commit`.
        if (!command || !command.includes('git commit')) {
          return {
            exit: 0,
            result: {
              clean: true,
              lockPresent: false,
              fouls: [],
              ruleOverrides: [],
              approvedObserveChanges: [],
              diagnostics: []
            },
            text: '',
            diagnostics: []
          }
        }
        const workspace = await runEffect(resolveWorkspace({ start: cwd, root }))
        const r = await runGuardOnWorkspace(workspace.root, [...workspace.packages], undefined)
        return { exit: r.exit, result: r.result, text: r.text, diagnostics: [...r.diagnostics, r.text] }
      }
    }

    // Normal mode.
    const workspace = await runEffect(resolveWorkspace({ start: cwd, root, target: pkg }))
    const r = await runGuardOnWorkspace(workspace.root, [...workspace.packages], fileFlag)
    return { exit: r.exit, result: r.result, text: r.text, diagnostics: r.diagnostics }
  }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/** `krudo guard`: check the agreed state and scan the testing layer. */
export const guard: Command = {
  name: 'guard',
  summary: 'Check the claims against the agreed state; scan for cheating',
  help: `krudo claim guard: check the claims against the agreed state and scan for fouls

Compares each claim against the agreed state in krudo/lock.json and scans the
testing layer for patterns that hide a failure. No model is called. Every
scan foul is read from the syntax tree, so it holds however it is written
and a commented-out call, a word in a string or a regular expression is not
one: skipped-test in any language krudo reads (Go, TypeScript, JavaScript,
Python, Java and Kotlin); stub, sleep, retry, implementation-check and
tautology in TypeScript and JavaScript. An observe-asserts-nothing check
reads the observe the same way.

Fouls checked:
  observe-changed           An observe was edited after it was agreed
                            An observe change approved per boundary (krudo claim analyse, or
                            krudo claim agree <code> observe) is listed, not fouled.
  name-changed              The claim name changed
  givens-changed            The givens changed
  registrations-changed     An executor was added or removed
  claim-removed             A claim was deleted (but its lock entry remains)
  unagreed-claim            A claim was added without being agreed
  observe-asserts-nothing   An observe that checks nothing
  skipped-test              it.skip, test.only, test.fixme, xit, xtest, t.Skip: read from
                            the syntax tree, however the call is written
  stub                      vi.mock, vi.fn, vi.spyOn, jest.*, sinon, nock: as calls
  sleep                     Effect.sleep, a sleep or waitForTimeout on anything,
                            setTimeout: as calls
  retry                     Effect.retry written or called, .retry(), retries: 3,
                            let retries = 2: as calls, keys and declarations
  implementation-check      SQL words in a string or a template, or an assertion
                            on a mock (toHaveBeenCalled...)
  tautology                 assert.equal(x, x) or expect(true): as calls
  stale-evidence            A testing-layer file changed after the evidence was recorded

A stub is declared by adding a comment on the line above or the same line:
  // krudo-stub: <reason>
A sleep takes krudo-wait: <reason>, and SQL or an assertion on a mock takes
krudo-impl: <reason>, the same way.
An unjustified stub, or a stub in a boundary named in krudo/AGENTS.md as never
stubbed, is always a foul.

Usage:
  krudo claim guard [--root <dir>] [--json] [--file <path>] [package]
  krudo claim guard --hook save
  krudo claim guard --hook commit

Options:
  --root <dir>    The krudo root. Default: found upward from the current directory
  --json          Print JSON instead of text
  --file <path>   Only check claims declared in this file
  package         The krudo root: a package name, or a path relative to the current directory.
                 It must use krudo, or be the repository root
  --hook save     Read the saved file from stdin (Claude Code PostToolUse)
  --hook commit   Read the git command from stdin (Claude Code PreToolUse)

Exit codes: 0 when clean, 1 when there is a foul or a source could not be read, 2 for a usage error.

Example:
  $ krudo claim guard
  FOUL  shop.add: the observe at App changed — an agreed promise was edited
    before: yield* assert.deepEqual(result, { ok: true })
    after:  yield* assert.deepEqual(result, { ok: false })

  1 foul`,
  main: async (args, cwd) => {
    // Don't use the shared `parse()` here — it doesn't know about --hook or --file.
    // Instead detect --json manually, then delegate everything to guardVerb.
    const json = args.includes('--json')
    const result = await guardVerb.run(args, cwd)
    // In hook mode, guard redirects stdout to stderr.
    if (args.includes('--hook')) {
      for (const line of result.diagnostics) err(line)
      return result.exit
    }
    return emit(result, json)
  }
}
