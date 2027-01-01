import { readFileSync, statSync } from 'node:fs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Evidence } from '@krudo/core'
import { type Command, parse, runEffect, UsageError } from './command.js'
import { index, type AuditableClaim, type LoadError } from './claims.js'
import { type EvidenceFile, knownKey, readLatest } from './evidence.js'
import { type Workspace, resolveWorkspace, claimFiles, relativeTo } from './workspace.js'
import { emit, type Verb } from './verb.js'
import { good, bad, quiet, head } from './style.js'
import { fouls as computeFouls, type Foul, type FoulsInput } from './guard.js'
import { readLock } from './lock.js'
import { readClaimSource, type ClaimFileSource } from './source.js'
import { loadKrudoConfig } from './krudoconfig.js'
import { list as listBriefs, save as saveBrief, briefsDir } from './briefstore.js'
import { reportCard, formatReportCard } from './reportcard.js'
import { linkedDecisions } from './inbox.js'

export type Status = 'passed' | 'failed' | 'vacuous' | 'todo' | 'skipped'

/** One executor's result for a claim. */
export interface Registration {
  readonly boundary: string
  /** The absolute position of this registration in the claim's registrations array. */
  readonly executorIndex: number
  /** `vacuous` when the claim still passes with act replaced by a no-op. */
  readonly status: Status
}

export interface ClaimVerdict {
  readonly claim: AuditableClaim
  /** One per executor that ran the claim. Empty when none did. */
  readonly registrations: ReadonlyArray<Registration>
  /** Executors the claim has been proven at before, which did not run this time. */
  readonly notRun: ReadonlyArray<string>
}

export interface Verdict {
  readonly done: boolean
  /** When the evidence was recorded; undefined when there is none. */
  readonly evidenceAt: string | undefined
  readonly claims: ReadonlyArray<ClaimVerdict>
  /** Recorded during the run, but no longer a claim of the workspace. */
  readonly stale: ReadonlyArray<string>
  /** Why the workspace is not done, one line each. Empty when it is. */
  readonly reasons: ReadonlyArray<string>
  /** Fouls found by guard, if any. Empty when guard has not run. */
  readonly fouls: ReadonlyArray<Foul>
  /**
   * Fouls that belong to the current open brief (file in brief.applied).
   * Only these block done when a brief is open. Empty when no brief is open
   * or no fouls are in scope.
   */
  readonly briefFouls: ReadonlyArray<Foul>
  /**
   * Fouls that pre-date the current brief — claims added before the lock
   * was agreed, or other pre-existing issues. These are shown separately
   * and do not block done for the current brief's work.
   */
  readonly preExistingFouls: ReadonlyArray<Foul>
  /** Observe changes approved in writing per boundary (auto clears and user approvals). */
  readonly approvedObserveChanges: ReadonlyArray<{
    readonly key: string
    readonly boundary: string
    readonly by: string
    readonly at: string
    readonly auto: boolean
  }>
  /** Rule overrides from krudo.config.ts. Each names a rule and gives a reason. */
  readonly ruleOverrides: ReadonlyArray<{ readonly rule: string; readonly reason: string }>
}

const where = (claim: AuditableClaim): string => (claim.dir === '' ? claim.package : claim.dir)

const registration = (records: ReadonlyArray<Evidence>): Registration => {
  // A slot's records all carry one boundary; a legacy record without the slot reads as executor 0.
  const boundary = records[0]?.boundary ?? ''
  const executorIndex = records[0]?.executorIndex ?? 0
  // With retries, the last attempt is the one that counts.
  const last = (vacuous: boolean): Evidence | undefined => records.filter((r) => r.vacuous === vacuous).at(-1)
  // A todo record means the boundary is claimed but intentionally not run.
  if (records.every((r) => r.status === 'todo')) return { boundary, executorIndex, status: 'todo' }
  // A skipped record means the boundary is permanently excluded by design.
  if (records.every((r) => r.status === 'skipped')) return { boundary, executorIndex, status: 'skipped' }
  const status: Status =
    last(false)?.status === 'failed' ? 'failed' : last(true)?.status === 'failed' ? 'vacuous' : 'passed'
  return { boundary, executorIndex, status }
}

/** `Cli[1]` when several registrations share a boundary name, plain `Cli` when it is unique. */
const slotLabel = (all: ReadonlyArray<Registration>, r: Registration): string =>
  all.filter((other) => other.boundary === r.boundary).length > 1 ? `${r.boundary}[${r.executorIndex}]` : r.boundary

/** A not-run key shown as `Cli[1]` when several known slots share its boundary, else plain `Cli`. */
const knownLabel = (known: ReadonlyArray<string>, key: string): string => {
  const parts = key.split('#')
  const boundary = parts[0] ?? key
  const slot = parts[1] ?? '0'
  const shared = known.filter((k) => (k.split('#')[0] ?? k) === boundary).length > 1
  return shared ? `${boundary}[${slot}]` : boundary
}

/** Joins the claims with the evidence of a run. */
export const judge = (claims: ReadonlyArray<AuditableClaim>, evidence: EvidenceFile | undefined): Verdict => {
  // Index claims by their dot-path id for O(1) lookup.
  const byId = new Map<string, AuditableClaim>()
  for (const claim of claims) byId.set(claim.id, claim)

  const owned = new Map<AuditableClaim, Array<Evidence>>()
  const stale = new Set<string>()
  for (const record of evidence?.records ?? []) {
    const owner = byId.get(record.id)
    if (owner === undefined) {
      stale.add(record.id)
      continue
    }
    owned.set(owner, [...(owned.get(owner) ?? []), record])
  }
  const reasons: Array<string> = []
  if (evidence === undefined) reasons.push('there is no evidence yet: run "krudo run" first')
  const verdicts = claims.map((claim): ClaimVerdict => {
    // Bucket by boundary AND executor slot: two executors at one boundary are two
    // registrations, not retries of each other, so a failing slot cannot be hidden
    // by a passing one.
    const byBoundary = new Map<string, Array<Evidence>>()
    for (const record of owned.get(claim) ?? []) {
      const key = `${record.boundary}#${record.executorIndex ?? 0}`
      byBoundary.set(key, [...(byBoundary.get(key) ?? []), record])
    }
    const registrations = [...byBoundary.values()].map(registration)
    const known = evidence?.known[knownKey(claim.id)] ?? []
    const notRun = known.filter((boundary) => !byBoundary.has(boundary))
    if (registrations.length === 0) {
      reasons.push(
        `${claim.id} (${where(claim)}) was never run: no executor is registered for it, or its tests were not run`
      )
    }
    // A pass must not overstate what was verified: an executor that did not run is named, not skipped.
    if (notRun.length > 0) {
      const at = notRun.map((key) => knownLabel(known, key)).join(', ')
      reasons.push(`${claim.id} (${where(claim)}) was not run at ${at} in this run`)
    }
    for (const r of registrations) {
      const at = slotLabel(registrations, r)
      if (r.status === 'failed') reasons.push(`${claim.id} (${where(claim)}) fails at ${at}`)
      if (r.status === 'vacuous') {
        reasons.push(`${claim.id} (${where(claim)}) still passes at ${at} when act does nothing`)
      }
      // todo boundaries are intentionally not run; they do not block done.
      // skipped boundaries are permanently excluded by design; they do not block done.
    }
    return { claim, registrations, notRun }
  })
  return {
    done: reasons.length === 0,
    evidenceAt: evidence?.at,
    claims: verdicts,
    stale: [...stale],
    reasons,
    fouls: [],
    approvedObserveChanges: [],
    briefFouls: [],
    preExistingFouls: [],
    ruleOverrides: []
  }
}

/**
 * Whether one claim is proven, by the rule of `krudo done`: it ran at
 * least one boundary, every registration that is neither todo nor
 * skipped passed, and no boundary that ran before is missing this
 * time. A todo boundary is claimed but intentionally not run; a
 * skipped one is permanently excluded by design; neither blocks.
 */
export const isProven = (cv: Pick<ClaimVerdict, 'registrations' | 'notRun'>): boolean =>
  cv.registrations.length > 0 &&
  cv.registrations.filter((r) => r.status !== 'todo' && r.status !== 'skipped').every((r) => r.status === 'passed') &&
  cv.notRun.length === 0

/** The verdict as text. */
export const format = (verdict: Verdict): string => {
  const lines = [
    verdict.evidenceAt === undefined
      ? quiet('no evidence yet: run "krudo run" first')
      : quiet(`evidence from ${verdict.evidenceAt}`)
  ]
  for (const { claim, registrations, notRun } of verdict.claims) {
    const prefix = [claim.system, claim.domain].filter((s): s is string => s !== undefined).join(' › ')
    // The fourth clause of the old inline rule (nonTodo.length > 0 ||
    // every registration todo/skipped) was a tautology given clause 1:
    // nonTodo is empty only when every registration is todo or skipped. It
    // is dropped; do not restore it.
    const proven = isProven({ registrations, notRun })
    const claimLine = `${proven ? good('✓') : bad('✗')} ${prefix ? prefix + '  ' : ''}${quiet(claim.feature)}  ${proven ? head(claim.name) : claim.name}`
    lines.push('', claimLine)
    // The claim's known slots: the ones that ran now, plus the ones that did not.
    const knownSlots = [...registrations.map((r) => `${r.boundary}#${r.executorIndex}`), ...notRun]
    const results = [
      ...registrations.map((r) => {
        const at = slotLabel(registrations, r)
        return r.status === 'passed'
          ? good(`✓ ${at}`)
          : r.status === 'todo'
            ? quiet(`○ ${at} (todo)`)
            : r.status === 'skipped'
              ? quiet(`— ${at} (skipped by design)`)
              : bad(`✗ ${at}`)
      }),
      ...notRun.map((key) => quiet(`○ ${knownLabel(knownSlots, key)}`))
    ]
    lines.push(results.length === 0 ? `    ${quiet('never run')}` : `    ${results.join('  ')}`)
  }
  if (verdict.stale.length > 0) {
    lines.push('', quiet('recorded in the run, but no longer a claim:'), ...verdict.stale.map((s) => quiet(`  ${s}`)))
  }
  // Show pre-existing fouls separately so they don't obscure whether the
  // current brief's work is done. They need attention, but not right now.
  if (verdict.preExistingFouls.length > 0) {
    lines.push(
      '',
      quiet(
        `pre-existing fouls (${verdict.preExistingFouls.length}) — not from the current brief, run "krudo claim guard" to fix:`
      ),
      ...verdict.preExistingFouls.map((f) => quiet(`  ${f.message}`))
    )
  }
  lines.push(
    '',
    ...(verdict.done
      ? [good('done: every claim passes wherever it is registered, and none is vacuous')]
      : [bad('not done:'), ...verdict.reasons.map((reason) => `  ${reason}`)]),
    '',
    quiet('Run "krudo brief review" to judge whether the work is on course (needs an open brief).')
  )
  return lines.join('\n')
}

/** The flattened object that `krudo done --json` prints: each claim next to its registrations. */
export const toObject = (verdict: Verdict) => ({
  done: verdict.done,
  evidenceAt: verdict.evidenceAt,
  claims: verdict.claims.map(({ claim, registrations, notRun }) => ({ ...claim, registrations, notRun })),
  stale: verdict.stale,
  reasons: verdict.reasons,
  fouls: verdict.fouls,
  // One human-readable line per approval — the MCP answer carries strings only.
  approvedObserveChanges: verdict.approvedObserveChanges.map(
    (a) => `${a.key} at ${a.boundary} — by ${a.by}${a.auto ? ' (auto)' : ''}`
  ),
  briefFouls: verdict.briefFouls,
  preExistingFouls: verdict.preExistingFouls,
  ruleOverrides: verdict.ruleOverrides
})

/** The verdict as JSON: each claim flattened next to its registrations. */
export const toJson = (verdict: Verdict): string => JSON.stringify(toObject(verdict), null, 2)

const loadFailure = (error: LoadError): string => `could not load ${error.file}: ${error.message}`

/** What judging a workspace gives: the verdict, the load failures that kept it from being done (they go to stderr), and the verdict before the fouls were folded in. */
export interface Judged {
  readonly verdict: Verdict
  readonly diagnostics: ReadonlyArray<string>
  /** What the claims and the evidence alone said. The report card of a closing brief has always been written from this one. */
  readonly judged: Verdict
}

/**
 * Judges a workspace as `krudo done` does, and changes nothing: the claims
 * against the evidence of the last run, the fouls of the open brief against
 * it. The verb closes the brief and remembers the card on top of this; a
 * change's claims gate (C5) stops here.
 */
export const verdictOf = async (workspace: Workspace): Promise<Judged> => {
  const indexed = await runEffect(index(workspace))

  // Load ruleOverrides from the package's config (or none).
  let ruleOverrides: Array<{ rule: string; reason: string }> = []
  {
    const pkg = workspace.packages[0]
    if (pkg !== undefined) {
      const cfgResult = await loadKrudoConfig(pkg.path, workspace.root).catch(() => ({ absent: true as const }))
      if (!('absent' in cfgResult) && cfgResult.config.ruleOverrides) {
        ruleOverrides = [...cfgResult.config.ruleOverrides]
      }
    }
  }

  // A claim in a file that did not load cannot be judged, so the workspace is not done.
  const judged = judge(indexed.claims, readLatest(workspace.root))

  // Find the open frozen brief (if any) so we can partition fouls by scope.
  // A brief's `applied` list names the claim files it wrote, as paths relative
  // to the workspace root (e.g. 'krudo/CART-R.update-quantity.ts').
  const pkg0 = workspace.packages[0]
  const openBrief = pkg0 !== undefined ? listBriefs(pkg0.path).find((b) => b.state === 'frozen') : undefined
  const briefApplied = new Set<string>((openBrief?.applied ?? []) as ReadonlyArray<string>)

  // Run the fouls check — a live foul keeps done false.
  // This mirrors the same check in review.ts, without the guard rails or model.
  const allFouls: Array<Foul> = []
  const approvedObserve: Array<{ key: string; boundary: string; by: string; at: string; auto: boolean }> = []
  {
    const pkg = workspace.packages[0]
    if (pkg !== undefined) {
      const pkgFiles = await runEffect(claimFiles(pkg.path))
      const sources: Map<string, ClaimFileSource> = new Map()
      const texts: Map<string, { text: string; mtimeMs: number }> = new Map()
      const claimList: Array<FoulsInput['claims'][0]> = []
      for (const claimFile of pkgFiles) {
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
        if (!('error' in sourceResult)) {
          sources.set(claimFile, sourceResult)
          for (const src of sourceResult.claims) {
            claimList.push({
              id: src.export,
              code: undefined,
              name: src.name,
              givens: src.givens,
              executors: src.executors.map((e) => e.tag),
              file: relativeTo(workspace.root, claimFile)
            })
          }
        }
      }
      const lock = readLock(pkg.path)
      let agentsText: string | undefined
      try {
        agentsText = readFileSync(join(pkg.path, 'krudo', 'AGENTS.md'), 'utf8')
      } catch {
        /* absent */
      }
      const evidenceFile = readLatest(workspace.root)
      const evidenceAt = evidenceFile?.at ? new Date(evidenceFile.at).getTime() : undefined
      const result = computeFouls({ claims: claimList, sources, lock, texts, agentsText, evidenceAt })
      allFouls.push(...result.fouls)
      approvedObserve.push(
        ...result.approvedObserveChanges.map(({ key, boundary, by, at, auto }) => ({ key, boundary, by, at, auto }))
      )
    }
  }

  // Partition fouls: those belonging to the current brief vs pre-existing ones.
  // When a brief is open, only its fouls block done — pre-existing fouls are
  // shown separately so the agent can tell its new work is done without noise
  // from claims that pre-date the brief's lock agreement.
  const briefFouls = briefApplied.size > 0 ? allFouls.filter((f) => briefApplied.has(f.file)) : allFouls
  const preExistingFouls = briefApplied.size > 0 ? allFouls.filter((f) => !briefApplied.has(f.file)) : []
  // The active blockers are brief fouls when a brief is open, all fouls otherwise.
  const activeFouls = briefFouls

  const verdict: Verdict = {
    ...judged,
    done: judged.done && indexed.errors.length === 0 && activeFouls.length === 0,
    reasons: [
      ...indexed.errors.map(loadFailure),
      ...judged.reasons,
      ...activeFouls.map((f) => `foul: ${f.message} — run "krudo claim guard" to see what it found`)
    ],
    fouls: allFouls,
    approvedObserveChanges: approvedObserve,
    briefFouls,
    preExistingFouls,
    ruleOverrides
  }
  // Load failures always go to stderr, in both text and json mode.
  // (In json mode this is a new addition; krudo claims already behaved this way.)
  const diagnostics = indexed.errors.map((error) => `krudo: could not load ${error.file}: ${error.message}`)
  return { verdict, diagnostics, judged }
}

/**
 * The verb for `krudo done`. The daemon and the MCP door call this directly;
 * the CLI calls it and passes the result to `emit`.
 */
export const doneVerb: Verb<ReturnType<typeof toObject>> = {
  name: 'done',
  run: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'done takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )
    const { verdict, diagnostics, judged } = await verdictOf(workspace)

    // Close the brief when done passes for the package with exactly one open frozen brief.
    if (verdict.done) {
      const pkg = workspace.packages[0]
      if (pkg !== undefined) {
        // Reuse the openBrief found above; re-check there is exactly one.
        const openBriefs = listBriefs(pkg.path).filter((b) => b.state === 'frozen')
        if (openBriefs.length === 1) {
          const brief = openBriefs[0]!
          const now = new Date().toISOString()
          const closedBrief = { ...brief, state: 'closed' as const, donePassedAt: now, closedAt: now }
          saveBrief(pkg.path, closedBrief)

          // Write the report card beside the brief, with the decisions of the linked designs and changes (L2).
          // The approved observe changes come from the verdict's guard results.
          const card = reportCard(
            closedBrief,
            judged.fouls,
            linkedDecisions(workspace.root, brief.id),
            verdict.approvedObserveChanges
          )
          const cardPath = join(briefsDir(pkg.path), `${brief.id}.card.json`)
          writeFileSync(cardPath, JSON.stringify(card, null, 2) + '\n', 'utf8')

          // Remember the closed brief in memory.
          try {
            const { memoryOf } = await import('./roleport.js')
            const memory = await memoryOf(workspace.root)
            await memory.remember({
              kind: 'report-card',
              text: `Report card for brief ${brief.id}: ${formatReportCard({ ...card, agentHost: 'unknown' })}`,
              tags: brief.requirements.map((r) => r.placement.feature)
            })
            await memory.remember({
              kind: 'fact',
              text: `Brief ${brief.id} closed. Requirements: ${brief.requirements.map((r) => r.name).join('; ')}. Fouls: ${judged.fouls.length}`,
              tags: brief.requirements.map((r) => r.placement.feature)
            })
            if (process.env['KRUDO_SESSION'] !== '1') {
              await memory.close()
            }
          } catch {
            // Memory unavailable: skip silently.
          }
        }
      }
    }

    return {
      exit: verdict.done ? 0 : 1,
      result: toObject(verdict),
      text: format(verdict),
      diagnostics
    }
  }
}

/** `krudo done`: whether the claims hold, in business terms. */
export const done: Command = {
  name: 'done',
  summary: 'Answer "am I done?" from the claims and the latest evidence',
  help: `krudo done: whether the claims hold

Joins the claims with the evidence of the last "krudo run". A claim is done
when it passes at every executor that ran it and none of them is vacuous: a
vacuous claim still passes with act replaced by a no-op. A claim that no
executor ran is not done, and so is one an executor did not run this time
although it had before. A boundary that is todo (intentionally not run) or
skipped (excluded by design) does not block done. No model is called.

A foul found by krudo claim guard also keeps done false. Run "krudo claim guard" to see
what it found.

Usage:
  krudo done [--root <dir>] [--json] [package]

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        The krudo root: a package name, or a path relative to the current directory.
                It must use krudo, or be the repository root

Scope: the repository is one unit. krudo keeps one folder, krudo/, at its root;
a krudo folder kept deeper down is found from inside it.
Exit codes: 0 when done, 1 when not, 2 for a usage error.
With --json, unloadable files are also named on stderr.

Example:
  $ krudo done
  evidence from 2026-12-08T21:00:00.000Z

  Shopping cart  I can add a product to my shopping cart
      domain ok, api ok, browser ok
  Shopping cart  I must be signed in to add a product
      api ok, browser VACUOUS

  not done:
    shopping-cart.i-must-be-signed-in-to-add-a-product (@krudo/example-cart) still passes at browser when act does nothing`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    const result = await doneVerb.run(args, cwd)
    return emit(result, parsed.json)
  }
}
