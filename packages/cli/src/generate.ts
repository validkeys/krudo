import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import type { Evidence } from '@krudo/core'
import { parseSync } from 'oxc-parser'
import { readClaimSource, replaceRange } from './source.js'
import {
  disguisedTestsInScope,
  kindOf,
  renderCriticInput,
  renderAuthorInput,
  renderGatekeeperInput,
  renderReviserInput,
  runRole,
  critic,
  author,
  gatekeeper,
  reviser,
  rulingOf,
  type CriticInput,
  type AuthorInput,
  type AuthorFile,
  type GatekeeperInput,
  type GateFailure,
  type ModelPort
} from '@krudo/agents'
import { type Command, err, noopPort, startChecklist, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace, claimFiles, type Workspace } from './workspace.js'
import { index as indexWorkspace, type Index } from './claims.js'
import {
  read as readBrief,
  save as saveBrief,
  proposalsDir,
  archivedNote,
  type Brief,
  type Requirement
} from './briefstore.js'
import { toDictionary } from './dictionary.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { patternsOf } from './patterns.js'
import { applyFiles, undoFiles, type AppliedEntry } from './apply.js'
import { head, quiet, caution, cmd as runCmd } from './style.js'
import { lintLines, runTests } from './prove.js'
import { dedupeGaps } from './gapdedupe.js'
import { progressStages, batchStage, reviserStage } from './ui.js'

// ---------------------------------------------------------------------------
// GenerateDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/** Evidence from one claim run, keyed by claim code. */
export interface ClaimEvidence {
  /** The claim's stable dot-path id. Absent in older producers. */
  readonly id?: string | undefined
  /** The claim's code, or its dot-path id when it has no code. */
  readonly code: string
  readonly boundary: string
  readonly passed: boolean
  readonly vacuous?: boolean | undefined
  /**
   * What the runner called the record: `todo` and `skipped` are intentional
   * non-runs the project agreed to, and the green gate follows `krudo done`
   * in not blocking on them. Absent in older producers, which only carry
   * `passed`; the gate then judges on `passed` alone. A record is never
   * `vacuous`: that rides the boolean.
   */
  readonly status?: Evidence['status'] | undefined
  /**
   * The executor slot the record came from, counting from 0. Absent in older
   * producers — treated as slot 0.
   */
  readonly executorIndex?: number | undefined
}

/** The lint report from lintOf. */
export interface LintReport {
  readonly errors: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

/** The external dependencies makeGenerate needs.
 * Tests pass their own; the real deps drive the runner.
 */
export interface GenerateDeps {
  /**
   * Runs the given claim codes and returns evidence.
   * `workspaceRoot` is the resolved workspace root, used to locate evidence files.
   */
  readonly runClaims: (codes: ReadonlyArray<string>, workspaceRoot: string) => Promise<ReadonlyArray<ClaimEvidence>>
  /** Returns the lint report for the given index. */
  readonly lintOf: (index: Index) => Promise<LintReport>
  /**
   * Typechecks the package after placement, when it can. The runner strips
   * types, so a claim that misuses the project's own API runs red and still
   * lies; this is what catches it. Absent: the stage is skipped.
   */
  readonly typecheckOf?: ((pkgPath: string) => Promise<LintReport>) | undefined
  /**
   * The port a role's question is asked through. Absent: the real modelPort
   * from ./roleport.js. Tests inject a recording port to assert what a role
   * was asked.
   */
  readonly modelPort?: ModelPort | undefined
}

/**
 * Progress commentary out of the generate pipeline. The pipeline calls these
 * instead of writing to stderr directly: on a terminal the checklist renders
 * them live, everywhere else they degrade to quiet log lines.
 */
export interface ProgressPort {
  /** Quiet progress commentary — replaces err(quiet(...)). Hard diagnostic err() calls are NOT routed here. */
  readonly log: (msg: string) => void
  readonly onStageStart: (stage: string) => void
  readonly onStageDone: (stage: string, detail?: string) => void
  /** Called after applyFiles returns for a batch — placedNames are known post-placement only. */
  readonly onBatchDone: (index: number, total: number, placedNames: ReadonlyArray<string>) => void
  readonly onReviserAttempt: (attempt: number, max: number, claimName: string) => void
  readonly onGateResult: (kind: 'lint' | 'typecheck' | 'tests', passed: boolean, detail?: string) => void
  /**
   * Renders the final summary lines and unmounts the live view, then makes
   * every method a no-op. Replaces spin().stop(); the solution's interface
   * is extended with it because the pipeline needs one shutdown hook that
   * also carries the "what next" frame. (assumption: true, rationale above)
   */
  readonly finish: (summary: ReadonlyArray<string>) => void
}

// ---------------------------------------------------------------------------
// GenerateResult
// ---------------------------------------------------------------------------

/** One gap proposal: a missing business situation the Critic named. */
export interface GapProposal {
  readonly n: number
  readonly sentence: string
  readonly kind: string
  readonly feature: string
  /** True when the Critic says no feature covers the gap's area, so it belongs in a new one. */
  readonly newFeature?: boolean | undefined
  readonly why: string
  readonly status: 'pending' | 'agreed' | 'passed-over'
  /** Why the proposal was passed over. Said only on one that was. */
  readonly passedOverReason?: string | undefined
  /** When the proposal was passed over. Present only when status is 'passed-over'. */
  readonly passedOverAt?: string | undefined
}

/** The JSON result of krudo generate. */
export interface GenerateResult {
  /** The brief id. */
  readonly brief: string
  /** The state the brief is in after this call. */
  readonly state: Brief['state']
  /** The proposals from the Critic's gap check. */
  readonly proposals: ReadonlyArray<GapProposal>
  /**
   * Notes for the user: unit tests in disguise and stubbed boundaries,
   * as text strings.
   */
  readonly notes: ReadonlyArray<string>
  /** Rule overrides in effect. */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the krudo root. */
  readonly report: string
  /** What to do next. */
  readonly next: string
}

/**
 * How many requirements one Author call writes. A call that must produce a
 * file for every requirement of a large brief in one answer refuses on its
 * own weight — a twenty-requirement brief is ordinary, and no single answer
 * reliably carries twenty claim files. Batching keeps each call small enough
 * to succeed: one call for a brief within the size, several calls for
 * anything larger, each gated before the next goes out.
 */
const AUTHOR_BATCH_SIZE = 5

/** Splits a list into consecutive batches of at most `size`. */
const chunk = <T>(list: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> => {
  const out: Array<Array<T>> = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

// ---------------------------------------------------------------------------
// makeGenerate
// ---------------------------------------------------------------------------

/** Returns an error result with a diagnostic message. */
const errResult = (exit: 1 | 2, message: string, briefId: string): VerbResult<GenerateResult> => ({
  exit,
  result: {
    brief: briefId,
    state: 'requirements',
    proposals: [],
    notes: [],
    ruleOverrides: [],
    report: '',
    next: ''
  },
  text: '',
  diagnostics: [message]
})

/**
 * The result when another live run holds the brief lock: say so, and ask for
 * a poll. Nothing was started here; the running run owns the brief. When the
 * holder left a stage sidecar, its stage is named — with the stage's own
 * em-dashes flattened, since one em-dash already separates it from the rest.
 */
const alreadyGenerating = (
  briefId: string,
  startedAt: string,
  report: string,
  stage?: string | undefined
): VerbResult<GenerateResult> => {
  const stageText = stage === undefined ? '' : ` — ${stage.replace(/ — /g, ' ')}`
  return {
    exit: 0,
    result: {
      brief: briefId,
      state: 'generating',
      proposals: [],
      notes: [],
      ruleOverrides: [],
      report,
      next: `Run \`krudo brief generate ${briefId}\` again to get the result.`
    },
    text: `Brief ${briefId} is already generating${stageText} ${quiet(`(started ${startedAt})`)}. Run ${runCmd(
      `\`krudo brief generate ${briefId}\``
    )} again to get the result.`,
    diagnostics: []
  }
}

/** The checklist's final frame: the result's headline and its next command. */
const summaryLinesOf = (result: VerbResult<GenerateResult>): ReadonlyArray<string> => {
  const headline = result.text.split('\n')[0] ?? ''
  return result.result.next === '' ? [headline] : [headline, result.result.next]
}

/**
 * The next-step line after a gap check: it names the gaps actually waiting on
 * the brief, never a made-up example numbering. Bare `proposals` closes them
 * all; the help example shows how to close or pass over named ones.
 */
export const settleNext = (briefId: string, gaps: ReadonlyArray<{ readonly n: number }>): string => {
  const nums = gaps.map((p) => p.n).join(', ')
  const gapsNote = nums === '' ? '' : `: ${nums}`
  return `Settle them in one batch with ${runCmd(`\`krudo brief agree ${briefId} proposals\``)} (bare ${runCmd(
    '`proposals`'
  )} closes every gap${gapsNote}), then run ${runCmd(`\`krudo brief generate ${briefId}\``)} again.`
}

const formatGapCheckText = (
  briefId: string,
  proposals: ReadonlyArray<GapProposal>,
  notes: ReadonlyArray<string>
): string => {
  const lines: Array<string> = [
    head(`Brief ${briefId}: gap check — ${proposals.length} gap${proposals.length === 1 ? '' : 's'} found.`),
    ''
  ]
  for (const p of proposals) {
    lines.push(`  ${p.n}. ${caution(`[${p.kind}]`)} ${p.sentence}`)
    lines.push(`     ${quiet('Feature:')} ${p.feature}`)
    lines.push(`     ${quiet('Why:')} ${quiet(p.why)}`)
    lines.push('')
  }
  if (notes.length > 0) {
    lines.push(quiet('Notes:'))
    for (const note of notes) {
      lines.push(`  - ${note}`)
    }
    lines.push('')
  }
  lines.push(settleNext(briefId, proposals))
  return lines.join('\n')
}

/** Extracts the boundary names from a claims index. */
const extractBoundaries = (idx: Index): ReadonlyArray<string> => {
  const boundaries = new Set<string>()
  for (const claim of idx.claims) {
    for (const boundary of claim.executors) {
      boundaries.add(boundary)
    }
  }
  return [...boundaries]
}

/**
 * Converts an auto-approved gap proposal into an agreed requirement, numbered
 * after those already on the brief. Used by the Gatekeeper path to agree gaps
 * without user interaction.
 */
const requirementOfProposal = (proposal: GapProposal, requirements: Brief['requirements']): Requirement => ({
  n: (requirements.length > 0 ? Math.max(...requirements.map((r) => r.n)) : 0) + 1,
  name: proposal.sentence,
  outcome: 'constrained',
  givens: [],
  placement: {
    feature: proposal.feature,
    existing: false,
    reason: proposal.why
  },
  behaviour: 'new',
  covers: [],
  agreed: true
})

/**
 * Formats the auto-approved gap section for the gap-check output text.
 * Shows the user which gaps were silently agreed and why.
 */
const formatAutoApprovedText = (autoProposals: ReadonlyArray<GapProposal & { reason: string }>): string => {
  if (autoProposals.length === 0) return ''
  const lines: Array<string> = [quiet('Auto-agreed:')]
  for (const p of autoProposals) {
    lines.push(`  ${quiet('✓')} ${p.sentence}`)
    lines.push(`    ${quiet('Reason:')} ${quiet(p.reason)}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Conflict detection: compare existing claim files against brief requirements
// ---------------------------------------------------------------------------

/**
 * For each path in `preExisting`, reads the file and extracts the
 * `requirement("...")` name from the first exported claim.
 * Returns a map from relative path → requirement name (or undefined when
 * the file is unreadable or has no parseable claim).
 */
const readExistingClaimNames = (
  pkgPath: string,
  preExisting: ReadonlyArray<string>
): ReadonlyMap<string, string | undefined> => {
  const result = new Map<string, string | undefined>()
  for (const relPath of preExisting) {
    try {
      const text = readFileSync(join(pkgPath, relPath), 'utf8')
      const parsed = readClaimSource(relPath, text)
      if ('error' in parsed || parsed.claims.length === 0) {
        result.set(relPath, undefined)
      } else {
        result.set(relPath, parsed.claims[0]!.name)
      }
    } catch {
      result.set(relPath, undefined)
    }
  }
  return result
}

/**
 * Partitions `preExisting` into:
 * - `rewriteFiles`: paths whose existing requirement name exactly matches a
 *   requirement name in `inScope`. These are stale and may be rewritten.
 * - `importOnly`: all other paths (unrelated existing claims the Author must
 *   import from, never rewrite).
 * - `nameByPath`: map from relative path → requirement name, for per-batch use.
 */
const resolveConflicts = (
  pkgPath: string,
  preExisting: ReadonlyArray<string>,
  inScope: ReadonlyArray<{ readonly name: string }>
): {
  rewriteFiles: ReadonlyArray<string>
  importOnly: ReadonlyArray<string>
  nameByPath: ReadonlyMap<string, string>
} => {
  const inScopeNames = new Set(inScope.map((r) => r.name))
  const existingNames = readExistingClaimNames(pkgPath, preExisting)
  const rewriteFiles: Array<string> = []
  const importOnly: Array<string> = []
  const nameByPath = new Map<string, string>()
  for (const relPath of preExisting) {
    const name = existingNames.get(relPath)
    if (name !== undefined) nameByPath.set(relPath, name)
    if (name !== undefined && inScopeNames.has(name)) {
      rewriteFiles.push(relPath)
    } else {
      importOnly.push(relPath)
    }
  }
  return { rewriteFiles, importOnly, nameByPath }
}

/**
 * The correction note for the Author: the user's words recorded after the
 * refusal, or '' when there is nothing to correct with. `answer` keeps a
 * gap-check brief's words as user rounds without running the Analyst, so
 * rounds newer than lastRefusal.at are the user saying the plan itself is
 * wrong.
 */
export const correctionNoteOf = (brief: Brief): string => {
  const refusal = brief.lastRefusal
  if (refusal === undefined) return ''
  const corrections = (brief.rounds ?? []).filter(
    (r) => r.by === 'user' && new Date(r.at).getTime() > new Date(refusal.at).getTime()
  )
  if (corrections.length === 0) return ''
  return (
    '\n\nThe user says the plan itself is wrong:\n' +
    corrections.map((r) => `- ${r.text}`).join('\n') +
    '\nRevise toward this in this attempt.'
  )
}

/**
 * Explains one TypeScript compiler error line in terms of this package's
 * compiler strictness. Hedged: the explanation is meant to be appended to the
 * compiler's own message, never to replace it. Returns undefined for error
 * codes it does not know and for lines that carry no error code at all.
 *
 * Compiler output: "path/to/file.ts(53,33): error TS2532: Object is possibly 'undefined'."
 */
export const explainTypecheckError = (line: string): string | undefined => {
  const match = line.match(/error (TS\d+):/)
  if (match === null) return undefined
  const code = match[1]!
  if (code !== 'TS2532' && code !== 'TS18048') return undefined
  return `commonly caused by this package's \`noUncheckedIndexedAccess\`: index access yields \`T | undefined\`; assert length or use a non-null assertion as the example claim does`
}

/** Appends the strictness explanation to one typecheck error line, when the line has one. */
export const withExplanation = (e: string): string => {
  const explanation = explainTypecheckError(e)
  return explanation === undefined ? e : `${e} (${explanation})`
}

/**
 * The note sent back to the Author when its batch fails the per-batch
 * typecheck: every compiler line as-is, each carrying the strictness
 * explanation when one is known, so the retry fixes the named flag instead
 * of re-rolling blind.
 */
export const typecheckNoteFor = (errors: ReadonlyArray<string>): string =>
  `\n\nThe previous attempt had TypeScript errors. Fix them in this attempt:\n` +
  errors.map((e) => `- ${withExplanation(e)}`).join('\n')

/**
 * Builds the Author input for one batch of requirements.
 *
 * This owns three decisions the per-batch loop used to inline:
 * - Narrowing the base rewrites to this batch: only files whose existing
 *   claim name matches a requirement in this batch.
 * - Widening the rewrites with the batch's own earlier output: paths this
 *   run already placed for one of this batch's requirement numbers, plus
 *   previous-attempt files whose claim name matches a batch requirement.
 *   Without the widening, the owning batch saw its own required path in
 *   existingClaimFiles with no rewrite allowance and refused identically on
 *   every attempt — the retry could only fail (issue #142).
 * - Carrying the ownership and provenance the Author gate reads (issue
 *   #142): `pathOwner` names the requirement that owns a requirement-file
 *   path, so a foreign batch's file there is refused by name and the owning
 *   batch can still write it; `runWrittenFiles` carries the paths this run
 *   placed, so the gate can tell a this-run path apart from a pre-existing
 *   one or one a previous refused call left behind (that one is visible in
 *   `previousFiles`) and refuse each with its own satisfiable wording.
 *
 * Pure: no fs, no IO. A previous file's claim name is read with
 * readClaimSource; a file that does not parse or has no claims widens
 * nothing.
 */
export const buildBatchInput = (parts: {
  readonly batch: ReadonlyArray<Brief['requirements'][number]>
  readonly inScope: ReadonlyArray<Brief['requirements'][number]>
  readonly importOnly: ReadonlyArray<string>
  readonly written: ReadonlySet<string>
  readonly baseRewriteFiles: ReadonlyArray<string>
  readonly nameByPath: ReadonlyMap<string, string>
  readonly writtenByNumber: ReadonlyMap<number, ReadonlySet<string>>
  readonly previousFiles: ReadonlyArray<{ readonly path: string; readonly source: string }>
  readonly boundaries: ReadonlyArray<string>
  readonly patterns: AuthorInput['patterns']
  readonly featureFileExports: ReadonlyMap<string, ReadonlyArray<{ readonly name: string; readonly isClass: boolean }>>
}): AuthorInput => {
  const batchNames = new Set(parts.batch.map((r) => r.name))
  const nByName = new Map(parts.inScope.map((r) => [r.name, r.n]))

  // Start from today's narrowing, then widen. pathOwner carries every
  // writtenByNumber entry — the gate refuses a foreign batch by name — while
  // the rewrite widening takes only this batch's own numbers.
  const rewriteFiles = new Set(
    parts.baseRewriteFiles.filter((f) => parts.batch.some((r) => parts.nameByPath.get(f) === r.name))
  )
  const pathOwner = new Map<string, number>()
  for (const [n, paths] of parts.writtenByNumber) {
    for (const f of paths) pathOwner.set(f, n)
  }
  for (const r of parts.batch) {
    const owned = parts.writtenByNumber.get(r.n)
    if (owned === undefined) continue
    for (const f of owned) rewriteFiles.add(f)
  }
  for (const f of parts.previousFiles) {
    let name: string | undefined
    try {
      const parsed = readClaimSource(f.path, f.source)
      if (!('error' in parsed) && parsed.claims.length > 0) name = parsed.claims[0]!.name
    } catch {
      name = undefined
    }
    if (name === undefined) continue
    if (batchNames.has(name)) rewriteFiles.add(f.path)
    const owner = nByName.get(name)
    if (owner !== undefined) pathOwner.set(f.path, owner)
  }

  return {
    requirements: parts.batch.map((r) => ({
      n: r.n,
      name: r.name,
      outcome: r.outcome,
      behaviour: r.behaviour,
      placement: {
        feature: r.placement.feature,
        existing: r.placement.existing,
        reason: r.placement.reason
      }
    })),
    rewriteFiles: [...rewriteFiles],
    requirementNumbers: parts.batch.map((r) => r.n),
    boundaries: parts.boundaries,
    patterns: parts.patterns,
    previousFiles: parts.previousFiles,
    existingClaimFiles: [...parts.importOnly, ...parts.written],
    pathOwner,
    runWrittenFiles: [...parts.written],
    featureFileExports: parts.featureFileExports
  }
}

/**
 * Records the requirement-file paths of one batch output in the ownership
 * map: requirement file path → the 1-based number of the requirement that
 * wrote it. Feature and helper files own nothing. `untrack` removes the same
 * paths again, which the per-batch typecheck retry calls after undoing its
 * first attempt. The map is mutated in place; it is the batch loop's own
 * state, and nothing else is touched (issue #142).
 */
export const trackOwnershipOf = (
  files: ReadonlyArray<AuthorFile>,
  writtenByNumber: Map<number, Set<string>>,
  mode: 'track' | 'untrack' = 'track'
): void => {
  for (const file of files) {
    if (file.what !== 'requirement' || file.requirementNumber === undefined) continue
    if (mode === 'untrack') {
      writtenByNumber.get(file.requirementNumber)?.delete(file.path)
      continue
    }
    let owned = writtenByNumber.get(file.requirementNumber)
    if (owned === undefined) {
      owned = new Set<string>()
      writtenByNumber.set(file.requirementNumber, owned)
    }
    owned.add(file.path)
  }
}

/**
 * Runs the Author phase after the gap check passes.
 * Writes files to proposals dir, places them, records applied, moves to proposed.
 * If the Author is refused or the gate rejects the tests, any placed files are
 * undone, the refusal is recorded on the brief (lastRefusal), and the brief
 * stays where the next generate retries the Author (gap-check). It does not
 * go back to agreed: that would re-run the gap check, and a re-run after a
 * refusal is how the gap treadmill starts — every retry proposes new gaps
 * beside the ones just closed.
 *
 * `inScope` is the requirements the Author writes: every requirement of the
 * brief, or, on an amended brief, only the amendments — the claims already
 * frozen are not touched.
 */
const runAuthorPhase = async (
  brief: Brief,
  pkgPath: string,
  wsRoot: string,
  idx: Index,
  dictionary: ReturnType<typeof toDictionary>,
  _ctxResult: Awaited<ReturnType<typeof roleContext>>,
  deps: GenerateDeps,
  inScope: ReadonlyArray<Brief['requirements'][number]> = brief.requirements,
  port: ProgressPort
): Promise<VerbResult<GenerateResult>> => {
  // A refusal an earlier attempt left on the brief: carried into the result
  // so a retry shows why the last one failed, even when that response was
  // lost (a timed-out call).
  const priorRefusal = brief.lastRefusal

  // The port every role in this phase is asked through: the one a test
  // injected, else the real port.
  const rolePort = deps.modelPort ?? modelPort

  // Set state to generating before the Author runs, so an interrupted generate
  // is visible as unfinished (not as done). generatingFrom records the state
  // to restore after an interruption, so recovery retries the Author rather
  // than re-running the gap check.
  const generatingBrief: Brief = { ...brief, state: 'generating', generatingFrom: brief.state }
  saveBrief(pkgPath, generatingBrief)

  /**
   * Records a refusal and leaves the brief where the next generate retries
   * the Author. The brief on disk is re-read first — the Author ran for a
   * while, and saving this stale snapshot must not drag newer state
   * backwards. The state goes to gap-check with no pending proposals, the
   * state that re-enters the Author; agreed would re-run the gap check.
   */
  const refused = (
    stage: 'author' | 'lint' | 'typecheck' | 'gate',
    reasons: ReadonlyArray<string>,
    message: string
  ): VerbResult<GenerateResult> => {
    port.finish([message.split('\n')[0] ?? '', ...reasons.slice(0, 3)])
    const fresh = readBrief(pkgPath, brief.id) ?? brief
    const retryable = fresh.state === 'generating' || fresh.state === 'gap-check' || fresh.state === 'agreed'
    saveBrief(pkgPath, {
      ...fresh,
      ...(retryable ? { state: 'gap-check' as const } : {}),
      lastRefusal: { stage, reasons, at: new Date().toISOString() },
      generatingFrom: undefined
    })
    // The proposal dir survives the refusal: it sits outside krudo/ (typecheck
    // never reads it), and the next attempt reads its files as the previous
    // attempt's output, so a retry fixes what the refusal names instead of
    // re-rolling every claim. `krudo answer` clears it; a placed run does too.
    return errResult(
      1,
      `${message}\n\nRun krudo brief generate ${brief.id} again to retry; if the plan itself is wrong, say so with krudo brief answer ${brief.id} "<what is wrong>".`,
      brief.id
    )
  }

  // Gather the patterns to show the Author.
  const patterns = await patternsOf(pkgPath)

  // The claim and feature files the package already has. Files whose
  // requirement name exactly matches a brief requirement in scope are
  // stale copies of that requirement: the Author may overwrite them
  // (rewriteFiles). All other existing files the Author imports from but
  // must not write again (importOnly). Unreadable package: proceed without
  // the list — the gate stays blind but the run goes on.
  let preExisting: ReadonlyArray<string> = []
  try {
    preExisting = (await Effect.runPromise(claimFiles(join(pkgPath, 'krudo')))).map((f) => relative(pkgPath, f))
  } catch {
    preExisting = []
  }

  const { rewriteFiles, importOnly, nameByPath } = resolveConflicts(pkgPath, preExisting, inScope)

  // Build OXC-based export annotation maps for .feature.ts files in a single pass per file.
  // featureExportsMeta: gate metadata (name + isClass), threaded into AuthorInput.featureFileExports
  // featureExportsRender: human-readable string per file, passed to renderAuthorInput
  type FeatureExportEntry = { readonly name: string; readonly isClass: boolean }
  const featureExportsMeta = new Map<string, ReadonlyArray<FeatureExportEntry>>()
  const featureExportsRender = new Map<string, string>()

  const buildFeatureAnnotations = (relPath: string, source: string): void => {
    if (!relPath.endsWith('.feature.ts')) return
    try {
      const parsed = parseSync(relPath, source, { lang: 'ts' })
      if (parsed.errors.length > 0) return
      const entries: Array<FeatureExportEntry> = []
      // Track render labels separately: class vs feature() const vs other const.
      const labels: Array<string> = []
      for (const node of parsed.program.body as unknown as Array<Record<string, unknown>>) {
        if (node['type'] !== 'ExportNamedDeclaration') continue
        const decl = node['declaration'] as Record<string, unknown> | undefined
        if (!decl) continue
        if (decl['type'] === 'ClassDeclaration') {
          const name = (decl['id'] as Record<string, unknown> | undefined)?.['name'] as string | undefined
          if (name) {
            entries.push({ name, isClass: true })
            labels.push(`${name} (class — Context.Tag)`)
          }
        } else if (decl['type'] === 'VariableDeclaration') {
          for (const declarator of (decl['declarations'] as Array<Record<string, unknown>>) ?? []) {
            const name = (declarator['id'] as Record<string, unknown> | undefined)?.['name'] as string | undefined
            if (!name) continue
            const init = declarator['init'] as Record<string, unknown> | undefined
            const isFeatureCall =
              init?.['type'] === 'CallExpression' &&
              (init['callee'] as Record<string, unknown> | undefined)?.['type'] === 'Identifier' &&
              (init['callee'] as Record<string, unknown> | undefined)?.['name'] === 'feature'
            entries.push({ name, isClass: false })
            labels.push(`${name} (${isFeatureCall ? 'const — Feature' : 'const'})`)
          }
        }
      }
      if (entries.length === 0) return
      featureExportsMeta.set(relPath, entries)
      featureExportsRender.set(relPath, labels.join(', '))
    } catch {
      // Annotation is best-effort; never fail the whole run.
    }
  }

  // Scan .feature.ts files already on disk.
  for (const relPath of preExisting) {
    if (!relPath.endsWith('.feature.ts')) continue
    try {
      const source = readFileSync(join(pkgPath, relPath), 'utf8')
      buildFeatureAnnotations(relPath, source)
    } catch {
      // Skip unreadable files.
    }
  }

  if (rewriteFiles.length > 0) {
    // Surface the auto-rewrite decision to the user so it is not invisible.
    const fileList = rewriteFiles.map((f) => `  ${f}`).join('\n')
    err(
      `krudo: ${rewriteFiles.length} existing claim file${rewriteFiles.length === 1 ? '' : 's'} match the brief — rewriting:\n${fileList}`
    )
  }

  // Build the Author's prompt via roleContext (uses the author role).
  // Commentary only: the Critic branch owns the Prepare-context row.
  port.log(`krudo: preparing context…`)
  let authorCtx: Awaited<ReturnType<typeof roleContext>>
  try {
    authorCtx = await roleContext(
      {
        index: idx,
        pkgPath,
        brief,
        tags: brief.requirements.map((r) => r.placement.feature)
      },
      author
    )
  } catch (e) {
    // If role context fails, stay retryable.
    const msg = e instanceof Error ? e.message : String(e)
    return refused('author', [msg], `krudo: ${msg}`)
  }

  // -------------------------------------------------------------------------
  // The queue: the requirements in batches, one Author call each
  // -------------------------------------------------------------------------

  // Everything this run placed, so a refusal anywhere undoes all of it: a
  // refused run leaves nothing behind.
  const applied: Array<AppliedEntry> = []
  // The relative paths on disk from this run: each later batch sees them as
  // existing files to import from; its own requirement paths it may rewrite.
  const written = new Set<string>()
  // Which requirement number owns each requirement-file path this run has
  // placed. A batch gets its own numbers' paths back as rewrites, and a
  // batch that re-emits a foreign path is refused by name (issue #142).
  const writtenByNumber = new Map<number, Set<string>>()
  // Every file the batches produced, for the evidence gate.
  const authorFiles: Array<AuthorFile> = []
  const authorNotes: Array<string> = []

  // The previous attempt's output, when a refused run left it behind. The
  // Author revises it instead of starting over, so a retry converges on the
  // named reasons instead of re-rolling claims that were already right.
  const propDir = proposalsDir(pkgPath, brief.id)
  const previousFiles: Array<{ readonly path: string; readonly source: string }> = []
  if (existsSync(propDir)) {
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const child = join(dir, entry.name)
        const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) walk(child, rel)
        else if (entry.isFile()) previousFiles.push({ path: rel, source: readFileSync(child, 'utf8') })
      }
    }
    walk(propDir, '')
  }

  const batches = chunk(inScope, AUTHOR_BATCH_SIZE)
  // Loop-invariant: the executor boundary names the project has.
  const boundaries = dictionary.features.flatMap((f) => f.claims.flatMap((c) => c.boundaries))
  // One shape for every call site, so they can never drift: the closure reads
  // the mutable run state (written, writtenByNumber) fresh at each call.
  const batchInputOf = (batch: ReadonlyArray<Brief['requirements'][number]>): AuthorInput =>
    buildBatchInput({
      batch,
      inScope,
      importOnly,
      written,
      baseRewriteFiles: rewriteFiles,
      nameByPath,
      writtenByNumber,
      previousFiles,
      boundaries,
      patterns,
      featureFileExports: featureExportsMeta
    })

  for (const [bi, batch] of batches.entries()) {
    port.log(
      `krudo: writing batch ${bi + 1} of ${batches.length} (${batch.length} requirement${batch.length === 1 ? '' : 's'})…`
    )
    port.onStageStart(batchStage(bi + 1, batches.length))
    // Build the Author input for this batch — fresh immediately before every
    // runRole, so each attempt sees the placements and undos of the attempts
    // before it (issue #142, and the stale-snapshot class from issue #118).
    const batchInput = batchInputOf(batch)

    // Run the Author for this batch (up to 3 attempts). A gate refusal a
    // previous attempt left on the brief rides along, so the retry fixes the
    // named claims instead of re-rolling the same coin.
    const refusalNote =
      priorRefusal !== undefined
        ? `\n\nThe previous attempt was refused at the ${priorRefusal.stage}. Its reasons:\n${priorRefusal.reasons
            .map((r) => `- ${r}`)
            .join('\n')}\nFix every named reason in this attempt.`
        : ''
    // The user's correction words, when `answer` recorded any after the
    // refusal. The brief layer already passes those rounds through to the
    // roles as a backstop (rolecontext.ts); the note gives them the Author's
    // attention on the same imperative channel refusals use.
    const correctionNote = correctionNoteOf(brief)
    const authorProposal = await Effect.runPromise(
      runRole(
        author,
        batchInput,
        `${authorCtx.context}\n\n${renderAuthorInput(batchInput, featureExportsRender)}${refusalNote}${correctionNote}`,
        rolePort,
        {
          attempts: 4
        }
      )
    )

    if (authorProposal.status === 'refused') {
      undoFiles(pkgPath, applied)
      return refused(
        'author',
        authorProposal.reasons,
        `krudo: the Author refused (batch ${bi + 1} of ${batches.length}, ${authorProposal.attempts} attempt${authorProposal.attempts === 1 ? '' : 's'}):\n${authorProposal.reasons.map((r) => `  - ${r}`).join('\n')}`
      )
    }

    const authorOutput = authorProposal.output!

    // Refresh the proposal on disk with this batch's output (each batch
    // replaces the files it owns; the dir is outside krudo/ so no typecheck
    // reads it).
    mkdirSync(propDir, { recursive: true })
    for (const file of authorOutput.files) {
      const dest = join(propDir, file.path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.source, 'utf8')
    }

    // Build plans from the Author's exact paths (no path recomputation).
    // The Author has already chosen the right file names; we just place them.
    // A file in `rewriteFiles` for this batch is an overwrite: the Author was
    // explicitly allowed to replace it, so we use 'overwrite' so the existing
    // content is recorded for undo and the file is written regardless.
    const batchRewriteSet = new Set(batchInput.rewriteFiles)
    const plan = authorOutput.files.map((f) => ({
      path: f.path,
      action: (batchRewriteSet.has(f.path) ? 'overwrite' : 'create') as 'create' | 'overwrite',
      exportName: f.exportName,
      source: f.source
    }))

    const batchApplied = applyFiles(pkgPath, plan)
    applied.push(...batchApplied)
    for (const entry of batchApplied) {
      written.add(entry.path)
    }
    trackOwnershipOf(authorOutput.files, writtenByNumber)
    // Placed names are known post-placement only: the batch row's children.
    port.onBatchDone(
      bi + 1,
      batches.length,
      batchApplied.map((e) => e.path)
    )

    authorFiles.push(...authorOutput.files)
    authorNotes.push(...authorOutput.notes)

    // Per-batch typecheck: if deps.typecheckOf is provided, run it now while
    // only this batch's files are placed. Errors go back to the Author as a
    // gate refusal on the next attempt rather than surfacing at the final gate
    // stage where only the Reviser is in scope (and it cannot fix imports).
    if (deps.typecheckOf !== undefined) {
      port.log(`krudo: typechecking batch ${bi + 1}…`)
      const batchTypecheckReport = await deps.typecheckOf(pkgPath)
      if (batchTypecheckReport.errors.length > 0) {
        port.onGateResult('typecheck', false, `batch ${bi + 1} — retrying with the Author`)
        // Undo this batch's placed files and re-run the Author with the
        // typecheck errors injected as a refusal note, up to 2 extra attempts.
        undoFiles(pkgPath, batchApplied)
        for (const entry of batchApplied) written.delete(entry.path)
        // The undone attempt's ownership goes with it, so the rebuilt input
        // does not widen this batch's rewrites with paths no longer on disk.
        trackOwnershipOf(authorOutput.files, writtenByNumber, 'untrack')
        // Remove batchApplied from the accumulated applied list and the author outputs.
        applied.splice(applied.length - batchApplied.length)
        authorFiles.splice(authorFiles.length - authorOutput.files.length)
        authorNotes.splice(authorNotes.length - authorOutput.notes.length)

        const typecheckNote = typecheckNoteFor(batchTypecheckReport.errors)

        // Rebuild the input from the post-undo state: reusing the snapshot
        // would show the Author a rewrite allowance for files it no longer
        // has, and would pin every later attempt to the pre-retry world.
        const retryInput = batchInputOf(batch)
        const retryProposal = await Effect.runPromise(
          runRole(
            author,
            retryInput,
            `${authorCtx.context}\n\n${renderAuthorInput(retryInput, featureExportsRender)}${refusalNote}${correctionNote}${typecheckNote}`,
            rolePort,
            { attempts: 3 }
          )
        )

        if (retryProposal.status === 'refused') {
          undoFiles(pkgPath, applied)
          return refused(
            'author',
            retryProposal.reasons,
            `krudo: the Author refused after typecheck feedback (batch ${bi + 1} of ${batches.length}):\n${retryProposal.reasons.map((r) => `  - ${r}`).join('\n')}`
          )
        }

        const retryOutput = retryProposal.output!

        mkdirSync(propDir, { recursive: true })
        for (const file of retryOutput.files) {
          const dest = join(propDir, file.path)
          mkdirSync(dirname(dest), { recursive: true })
          writeFileSync(dest, file.source, 'utf8')
        }

        const retryRewriteSet = new Set(retryInput.rewriteFiles)
        const retryBatchApplied = applyFiles(
          pkgPath,
          retryOutput.files.map((f) => ({
            path: f.path,
            action: (retryRewriteSet.has(f.path) ? 'overwrite' : 'create') as 'create' | 'overwrite',
            exportName: f.exportName,
            source: f.source
          }))
        )
        applied.push(...retryBatchApplied)
        for (const entry of retryBatchApplied) written.add(entry.path)
        trackOwnershipOf(retryOutput.files, writtenByNumber)
        // The first attempt's files were undone: the batch row must show what
        // is actually placed now, not what the failed attempt placed.
        port.onBatchDone(
          bi + 1,
          batches.length,
          retryBatchApplied.map((e) => e.path)
        )

        authorFiles.push(...retryOutput.files)
        authorNotes.push(...retryOutput.notes)

        for (const f of retryOutput.files) {
          if (f.what === 'feature' && f.path.endsWith('.feature.ts')) {
            buildFeatureAnnotations(f.path, f.source)
          }
        }
        continue
      }
    }

    // Update annotations for feature files produced in this batch so later batches
    // see the exports from feature files produced earlier in the same run.
    for (const f of authorOutput.files) {
      if (f.what === 'feature' && f.path.endsWith('.feature.ts')) {
        buildFeatureAnnotations(f.path, f.source)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Gate: lint then run
  // -------------------------------------------------------------------------

  // Lint: a lint error undoes the run and is refused.
  port.onStageStart(progressStages.lint)
  const lintReport = await deps.lintOf(idx)
  if (lintReport.errors.length > 0) {
    port.onGateResult('lint', false, lintReport.errors[0])
    // Undo everything placed.
    undoFiles(pkgPath, applied)
    return refused(
      'lint',
      lintReport.errors,
      `krudo: lint errors after placing the tests:\n${lintReport.errors.map((e) => `  - ${e}`).join('\n')}`
    )
  }
  port.onGateResult(
    'lint',
    true,
    lintReport.warnings.length > 0
      ? `${lintReport.warnings.length} warning${lintReport.warnings.length === 1 ? '' : 's'}`
      : undefined
  )

  // Run: check each new claim's evidence.
  // Derive the meta code from the file path basename (e.g. krudo/CART-R.foo.ts → CART-R.foo).
  // This matches the code the claim index reads from meta({ code: '...' }) in each file.
  const newClaimCodes = authorFiles
    .filter((f) => f.what === 'requirement')
    .map((f) => f.path.replace(/\.ts$/, '').split('/').pop() ?? f.exportName)

  // -------------------------------------------------------------------------
  // Gate: typecheck + run, with up to 2 Reviser (Tier 2) repair attempts
  // -------------------------------------------------------------------------

  /**
   * Runs the typecheck and test-run gate on the placed files.
   * Returns the gate errors found and the raw evidence from the last run.
   * The stage events live here, so the first gate and every Reviser re-run
   * report the same way.
   */
  const runGate = async (): Promise<{
    typecheckErrors: ReadonlyArray<string>
    runErrors: ReadonlyArray<string>
    lastEvidence: ReadonlyArray<ClaimEvidence>
  }> => {
    // Typecheck first.
    port.log(`krudo: typechecking…`)
    port.onStageStart(progressStages.typecheck)
    if (deps.typecheckOf !== undefined) {
      const typecheckReport = await deps.typecheckOf(pkgPath)
      // The explanation rides on every surface the errors reach: the Reviser
      // prompt, the user-facing refusal and lastRefusal.reasons — and the next
      // run's refusalNote names the flag too.
      const typecheckErrors = typecheckReport.errors.map(withExplanation)
      port.onGateResult('typecheck', typecheckErrors.length === 0, typecheckErrors[0])
      if (typecheckErrors.length > 0) {
        return { typecheckErrors, runErrors: [], lastEvidence: [] }
      }
    } else {
      // No typechecker wired: report the pass so the row does not hang running.
      port.onGateResult('typecheck', true, undefined)
    }

    // Run.
    port.log(`krudo: running tests…`)
    port.onStageStart(progressStages.tests)
    const ev = await deps.runClaims(newClaimCodes, wsRoot)
    const runErrs: Array<string> = []
    const slugify = (s: string): string =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')

    for (const req of brief.requirements) {
      const reqFile = authorFiles.find((f) => f.what === 'requirement' && f.requirementNumber === req.n)
      if (!reqFile) continue
      const reqCode = reqFile.exportName
      const metaCode = reqFile.path.replace(/\.ts$/, '').split('/').pop() ?? reqCode
      const featureSlug = slugify(req.placement.feature)
      const reqSlug = slugify(req.name)
      const dotPathId = `${featureSlug}.${reqSlug}`
      const reqEvidence = ev.filter(
        (e) => e.code === reqCode || e.code === metaCode || e.code === dotPathId || e.id === dotPathId
      )

      // One entry per executor slot, deduplicated by (boundary, executorIndex)
      // in first-appearance order. Evidence without an executorIndex is slot 0.
      const slots = new Map<string, { boundary: string; executorIndex: number }>()
      for (const e of reqEvidence) {
        const executorIndex = e.executorIndex ?? 0
        const slotKey = `${e.boundary}#${executorIndex}`
        if (!slots.has(slotKey)) slots.set(slotKey, { boundary: e.boundary, executorIndex })
      }
      // When a boundary holds more than one slot, errors name the slot position.
      const slotsPerBoundary = new Map<string, number>()
      for (const slot of slots.values()) {
        slotsPerBoundary.set(slot.boundary, (slotsPerBoundary.get(slot.boundary) ?? 0) + 1)
      }
      const boundaryLabel = (boundary: string, executorIndex: number): string =>
        (slotsPerBoundary.get(boundary) ?? 0) > 1 ? `${boundary}[${executorIndex}]` : boundary

      for (const { boundary, executorIndex } of reqEvidence.length > 0
        ? slots.values()
        : [{ boundary: '', executorIndex: 0 }]) {
        const slotKey = `${boundary}#${executorIndex}`
        const realRun = reqEvidence.find((e) => `${e.boundary}#${e.executorIndex ?? 0}` === slotKey && !e.vacuous)
        const vacuityRun = reqEvidence.find(
          (e) => `${e.boundary}#${e.executorIndex ?? 0}` === slotKey && e.vacuous === true
        )

        if (reqEvidence.length === 0) {
          runErrs.push(
            `Claim "${req.name}" did not run — no record found. A claim file that does not load looks like a failing test and is not one.`
          )
          break
        }

        if (!realRun) {
          runErrs.push(
            `Claim "${req.name}" at boundary "${boundaryLabel(boundary, executorIndex)}": no real run record.`
          )
          continue
        }

        if (req.behaviour === 'new') {
          if (realRun.passed) {
            runErrs.push(
              `Claim "${req.name}" at "${boundaryLabel(boundary, executorIndex)}": a new test must fail before the feature exists. This one already passes — today's product fails differently from the design (a missing endpoint answers 404, an unauthenticated page redirects), so an observe that accepts any failure passes by accident. Assert the outcome the design calls for: the new rejection reason or status, the new UI text — the thing that does not exist yet.`
            )
          }
        } else {
          if (!realRun.passed) {
            runErrs.push(
              `Claim "${req.name}" at "${boundaryLabel(boundary, executorIndex)}": existing-behaviour test failed. It must pass.`
            )
          }
        }

        if (!vacuityRun) {
          runErrs.push(
            `Claim "${req.name}" at "${boundaryLabel(boundary, executorIndex)}": vacuity run record missing.`
          )
        } else if (!vacuityRun.passed) {
          runErrs.push(
            `Claim "${req.name}" at "${boundaryLabel(boundary, executorIndex)}": the test is vacuous. The observe still passes when act does nothing.`
          )
        }
      }
    }

    port.onGateResult(
      'tests',
      runErrs.length === 0,
      `${newClaimCodes.length} claim${newClaimCodes.length === 1 ? '' : 's'} run`
    )
    return { typecheckErrors: [], runErrors: runErrs, lastEvidence: ev }
  }

  /**
   * Parses a typecheck error line into a GateFailure, keyed by which claim file
   * the error touches. Returns undefined when the line does not match.
   *
   * Compiler output: "path/to/file.ts(10,5): error TS2345: ..."
   */
  const typecheckErrorToFailure = (errorLine: string, claimFile: AuthorFile): GateFailure | undefined => {
    const fileName = claimFile.path.split('/').pop() ?? claimFile.path
    if (!errorLine.includes(fileName)) return undefined
    const match = errorLine.match(/\((\d+),\d+\):\s*error\s+\w+:\s*(.+)$/)
    if (!match) {
      return { kind: 'typecheck', file: claimFile.path, line: 0, message: errorLine }
    }
    return { kind: 'typecheck', file: claimFile.path, line: parseInt(match[1]!, 10), message: match[2]!.trim() }
  }

  /**
   * Maps a run-gate error message to the GateFailure kind it represents,
   * keyed by claim name. Returns undefined when the error is not mappable
   * (e.g. "did not run" errors that the Reviser cannot help with).
   */
  const runErrorToFailure = (errorMsg: string, claimName: string): GateFailure | undefined => {
    if (!errorMsg.includes(`"${claimName}"`)) return undefined
    if (errorMsg.includes('vacuous')) {
      return { kind: 'vacuous', test: claimName, message: errorMsg }
    }
    if (errorMsg.includes('observe-asserts-nothing')) {
      const boundaryMatch = errorMsg.match(/boundary "([^"]+)"/)
      return { kind: 'observe-asserts-nothing', boundary: boundaryMatch?.[1] ?? '' }
    }
    return undefined
  }

  // Run the gate for the first time. Its stage announcements live inside
  // runGate, so the first gate and every re-run report the same way.
  const firstGateResult = await runGate()
  let firstTypecheckErrors = firstGateResult.typecheckErrors
  let firstRunErrors = firstGateResult.runErrors
  let lastEvidence = firstGateResult.lastEvidence

  const allGateErrors = [...firstTypecheckErrors, ...firstRunErrors]
  const gateNotes: Array<string> = [...lintReport.warnings]

  // -------------------------------------------------------------------------
  // Tier 2: Reviser repair loop (up to 2 attempts)
  // -------------------------------------------------------------------------

  let remainingGateErrors = allGateErrors
  const REVISER_MAX_ATTEMPTS = 2

  if (remainingGateErrors.length > 0) {
    for (let revAttempt = 1; revAttempt <= REVISER_MAX_ATTEMPTS; revAttempt++) {
      // Collect the claim files that have gate failures we can repair.
      const reqFiles = authorFiles.filter((f) => f.what === 'requirement')
      let anyRepaired = false

      for (const reqFile of reqFiles) {
        // Find the req on the brief to get its name.
        const req = brief.requirements.find((r) => r.n === reqFile.requirementNumber)
        if (!req) continue

        // Build a GateFailure for this claim, if any error applies.
        let gateFailure: GateFailure | undefined

        // Typecheck errors: check if any error touches this file.
        for (const errLine of firstTypecheckErrors) {
          const failure = typecheckErrorToFailure(errLine, reqFile)
          if (failure !== undefined) {
            gateFailure = failure
            break
          }
        }

        // Run errors: check if any error mentions this claim's name.
        if (gateFailure === undefined && firstRunErrors.length > 0) {
          for (const errMsg of firstRunErrors) {
            const failure = runErrorToFailure(errMsg, req.name)
            if (failure !== undefined) {
              gateFailure = failure
              break
            }
          }
        }

        if (gateFailure === undefined) continue

        // Read the placed file to extract the current act and observe.
        const placedPath = join(pkgPath, reqFile.path)
        let placedSource: string
        try {
          placedSource = readFileSync(placedPath, 'utf8')
        } catch {
          continue
        }

        const parsed = readClaimSource(reqFile.path, placedSource)
        if ('error' in parsed || parsed.claims.length === 0) continue

        const claim = parsed.claims[0]!
        // Use the first executor that has act and observe (not a todo/skip).
        const executor = claim.executors.find((ex) => ex.act && ex.observe && !ex.todo && !ex.skip)
        if (!executor) continue

        port.log(
          `krudo: Tier 2 — Reviser attempt ${revAttempt}/${REVISER_MAX_ATTEMPTS} for claim "${req.name}" (${gateFailure.kind})…`
        )
        port.onReviserAttempt(revAttempt, REVISER_MAX_ATTEMPTS, req.name)

        const reviserInput = {
          observe: executor.observe,
          failedAct: executor.act,
          gateFailure
        }

        const reviserProposal = await Effect.runPromise(
          runRole(reviser, reviserInput, renderReviserInput(reviserInput), rolePort)
        )

        if (reviserProposal.status === 'refused') {
          // Reviser itself was refused (schema/gate failure) — log and continue.
          err(quiet(`krudo: Tier 2 — Reviser refused for claim "${req.name}": ${reviserProposal.reasons.join('; ')}`))
          port.onStageDone(reviserStage(req.name, revAttempt, REVISER_MAX_ATTEMPTS), 'refused')
          continue
        }

        const revOutput = reviserProposal.output!

        if (revOutput.kind === 'cannot-fix') {
          // Reviser says it cannot fix this — surface as a structured diagnostic.
          err(
            quiet(
              `krudo: Tier 2 — Reviser cannot-fix for claim "${req.name}" (${gateFailure.kind}): ${revOutput.reason}`
            )
          )
          port.onStageDone(reviserStage(req.name, revAttempt, REVISER_MAX_ATTEMPTS), 'cannot-fix')
          undoFiles(pkgPath, applied)
          return refused(
            'gate',
            [`Reviser cannot-fix for claim "${req.name}": ${revOutput.reason}`],
            `krudo: Reviser returned cannot-fix for claim "${req.name}" (failure kind: ${gateFailure.kind}):\n  ${revOutput.reason}\n\nRun krudo brief generate ${brief.id} again to retry; if the claim design is wrong, say so with krudo brief answer ${brief.id} "<what is wrong>".`
          )
        }

        // Reviser returned a change — patch the act in the placed file.
        const newSource = replaceRange(placedSource, executor.actRange, revOutput.act!)
        writeFileSync(placedPath, newSource, 'utf8')
        anyRepaired = true

        err(
          quiet(
            `krudo: Tier 2 — Reviser changed act for claim "${req.name}" (${gateFailure.kind}): ${revOutput.reason}`
          )
        )
        port.onStageDone(reviserStage(req.name, revAttempt, REVISER_MAX_ATTEMPTS), revOutput.reason)
      }

      if (!anyRepaired) break

      // Re-run the gate after repairs.
      port.log(`krudo: re-running gate after repair…`)
      const { typecheckErrors: reTypecheckErrors, runErrors: reRunErrors, lastEvidence: reEvidence } = await runGate()
      firstTypecheckErrors = reTypecheckErrors
      firstRunErrors = reRunErrors
      remainingGateErrors = [...reTypecheckErrors, ...reRunErrors]
      lastEvidence = reEvidence

      if (remainingGateErrors.length === 0) break
    }
  }

  // Final gate check after Tier 2 (or when Tier 2 was not needed).
  const finalGateErrors = remainingGateErrors

  if (finalGateErrors.length > 0) {
    // Undo everything placed.
    undoFiles(pkgPath, applied)
    return refused(
      'gate',
      finalGateErrors,
      `krudo: the gate refused the tests:\n${finalGateErrors.map((e) => `  - ${e}`).join('\n')}`
    )
  }

  // Gate passed: record the brief run time. The proposal dir has served its
  // purpose: every file is placed, so the next brief starts clean.
  rmSync(propDir, { recursive: true, force: true })
  port.onStageStart(progressStages.proposed)
  const gateNotesAll: Array<string> = [
    ...gateNotes,
    ...(batches.length > 1
      ? [`Written in ${batches.length} Author batches of up to ${AUTHOR_BATCH_SIZE} requirements each.`]
      : []),
    ...authorNotes
  ]

  // Record this gate run on the brief: what it showed (failed/passed/vacuous).
  const gateRanAt = new Date().toISOString()
  const gateShowed: 'failed' | 'passed' | 'vacuous' | 'did-not-run' = (() => {
    if (lastEvidence.length === 0) return 'did-not-run'
    if (lastEvidence.some((e) => !e.vacuous && !e.passed)) return 'failed'
    if (lastEvidence.some((e) => e.vacuous && !e.passed)) return 'vacuous'
    return 'passed'
  })()
  const updatedRuns = [...((brief as any).runs ?? []), { at: gateRanAt, showed: gateShowed }]

  // Record the applied list on the brief.
  const appliedPaths = applied.filter((e) => e.action !== 'exists').map((e) => e.path)

  const proposedBrief: Brief = {
    ...brief,
    state: 'proposed',
    applied: appliedPaths,
    runs: updatedRuns,
    lastRefusal: undefined,
    generatingFrom: undefined
  }
  saveBrief(pkgPath, proposedBrief)

  const briefFilePath = saveBrief(pkgPath, proposedBrief)
  const briefFileRelative = relative(wsRoot, briefFilePath)

  const ruleOverrides = authorCtx.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason }))

  const finalResult: VerbResult<GenerateResult> = {
    exit: 0,
    result: {
      brief: brief.id,
      state: 'proposed',
      proposals: (brief.proposals as ReadonlyArray<GapProposal>).filter((p) => p.status === 'agreed'),
      notes: gateNotesAll,
      ruleOverrides,
      report: briefFileRelative,
      next: `krudo brief agree ${brief.id} tests`
    },
    text: [
      head(`Brief ${brief.id}: tests proposed.`),
      ...(priorRefusal !== undefined
        ? ['', caution(`The previous attempt was refused at ${priorRefusal.stage}: ${priorRefusal.reasons.join('; ')}`)]
        : []),
      ...(batches.length > 1
        ? ['', quiet(`Written in ${batches.length} Author batches of up to ${AUTHOR_BATCH_SIZE} requirements each.`)]
        : []),
      '',
      `${appliedPaths.length} file${appliedPaths.length === 1 ? '' : 's'} placed:`,
      ...appliedPaths.map((p) => `  ${p}`),
      '',
      `${quiet('Next:')} ${runCmd(`krudo brief agree ${brief.id} tests`)}`
    ].join('\n'),
    diagnostics: []
  }
  port.onStageDone(progressStages.proposed, `${appliedPaths.length} file${appliedPaths.length === 1 ? '' : 's'} placed`)
  // No finish here: run() ends the view with the result's headline and next
  // command, in the one place every exit flows through.
  return finalResult
}

/**
 * Creates the generate verb with the given dependencies.
 *
 * Tests inject fake deps so no runner is started and no model is called.
 */
/**
 * Module-level registry of all in-flight generate work, by brief id.
 * Session.ts waits on these before exiting when files change.
 */
export const inFlightRegistry = new Map<string, Promise<void>>()

// ---------------------------------------------------------------------------
// The brief lock — one generate run at a time per brief
// ---------------------------------------------------------------------------

/** How long a lock may sit before it is taken over, even if its process lives. */
const BRIEF_LOCK_STALE_MS = 30 * 60 * 1000

/** What a brief lock holds: who started the run and when. */
export interface BriefLock {
  /** The process id of the run that took the lock. */
  readonly pid: number
  /** ISO timestamp when the lock was taken. */
  readonly at: string
}

/** The lock file for a brief, beside its brief JSON. */
export const briefLockFile = (pkgPath: string, id: string): string => join(pkgPath, 'krudo', 'briefs', `${id}.lock`)

/** What a stage sidecar holds: the stage a running generate is at. */
export interface BriefStage {
  readonly stage: string
}

/** The stage sidecar file for a brief, beside its lock file. */
export const briefStageFile = (pkgPath: string, id: string): string => join(pkgPath, 'krudo', 'briefs', `${id}.stage`)

/**
 * Records the stage a running generate is at, beside its lock file. Best
 * effort: a progress write never fails a run. Write-then-rename so a reader
 * never sees a half-written file (macOS/Linux; the same assumption
 * process.kill(pid, 0) in briefLockStale already makes).
 */
export const writeStageSidecar = (pkgPath: string, id: string, stage: string): void => {
  try {
    const file = briefStageFile(pkgPath, id)
    writeFileSync(`${file}.tmp`, JSON.stringify({ stage } satisfies BriefStage))
    renameSync(`${file}.tmp`, file)
  } catch {
    // Never fail a run for progress.
  }
}

/**
 * Reads the stage a running generate is at. The sidecar is valid only while
 * the lock it belongs to is still held: no lock, no stage. Returns undefined
 * when the file is absent, unreadable, or its stage is not a non-empty string.
 */
export const readStageSidecar = (pkgPath: string, id: string): string | undefined => {
  if (readBriefLock(briefLockFile(pkgPath, id)) === undefined) return undefined
  try {
    const raw = JSON.parse(readFileSync(briefStageFile(pkgPath, id), 'utf8')) as Partial<BriefStage>
    return typeof raw.stage === 'string' && raw.stage !== '' ? raw.stage : undefined
  } catch {
    return undefined
  }
}

/** Reads a brief lock, or undefined when it is absent or unreadable. */
export const readBriefLock = (file: string): BriefLock | undefined => {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<BriefLock>
    if (typeof raw.pid !== 'number' || typeof raw.at !== 'string') return undefined
    return { pid: raw.pid, at: raw.at }
  } catch {
    return undefined
  }
}

/** True when the process holding the lock is gone, or the lock is too old. */
export const briefLockStale = (lock: BriefLock): boolean => {
  if (Date.now() - new Date(lock.at).getTime() > BRIEF_LOCK_STALE_MS) return true
  try {
    // Signal 0 asks whether the process can be signalled: it throws ESRCH
    // when it is gone. EPERM means it lives under another user: alive.
    process.kill(lock.pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Takes the brief lock. A stale lock is removed first. Returns the lock when
 * taken, or undefined when another live run holds it — including a racer that
 * took it between this call's read and write.
 */
export const acquireBriefLock = (pkgPath: string, id: string): BriefLock | undefined => {
  const file = briefLockFile(pkgPath, id)
  const existing = readBriefLock(file)
  if (existing !== undefined) {
    if (!briefLockStale(existing)) return undefined
    rmSync(file, { force: true })
    // The stale holder's stage is as dead as its lock: take both over clean.
    rmSync(briefStageFile(pkgPath, id), { force: true })
  }
  const lock: BriefLock = { pid: process.pid, at: new Date().toISOString() }
  try {
    // The exclusive flag makes the take atomic: a second racer's write fails.
    writeFileSync(file, JSON.stringify(lock), { flag: 'wx' })
    return lock
  } catch {
    return undefined
  }
}

/** Releases the brief lock. Only ever releases a take of our own process. */
export const releaseBriefLock = (pkgPath: string, id: string): void => {
  const file = briefLockFile(pkgPath, id)
  const lock = readBriefLock(file)
  if (lock !== undefined && lock.pid !== process.pid) return
  rmSync(file, { force: true })
  // The sidecar is valid only while the lock exists: remove both together.
  rmSync(briefStageFile(pkgPath, id), { force: true })
}

export const makeGenerate = (
  deps: GenerateDeps
): { cmd: Command; run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<GenerateResult>> } => {
  /**
   * Table of in-flight work, by brief id.
   * When a session runs generate async, the work is recorded here so the
   * next call can poll its result. Each entry is a Promise that resolves when
   * the work is done (the brief has been saved). Never rejects.
   * Also recorded in the module-level inFlightRegistry.
   */
  const inFlight = new Map<string, Promise<void>>()

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<GenerateResult>> => {
    const { values, positionals } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: true,
          options: {
            root: { type: 'string' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            wait: { type: 'boolean' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    const briefId = positionals[0]
    if (!briefId) {
      throw new UsageError({ message: 'generate requires a brief id' })
    }

    const root = values['root'] as string | undefined
    let workspace: Workspace
    try {
      workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return errResult(1, `krudo: ${msg}`, briefId)
    }

    const pkg = workspace.packages.find((p) => readBrief(p.path, briefId) !== undefined) ?? workspace.packages[0]
    if (!pkg) {
      return errResult(1, `krudo: no brief ${briefId} here\n\nTo start a new brief: krudo brief "<text>"`, briefId)
    }

    let brief = readBrief(pkg.path, briefId)
    if (brief === undefined) {
      return errResult(1, `krudo: no brief ${briefId} here\n\nTo start a new brief: krudo brief "<text>"`, briefId)
    }

    // An archived brief is kept for the record, but krudo never acts on it.
    const archived = archivedNote(brief)
    if (archived !== undefined) {
      return errResult(1, `krudo: ${archived}`, briefId)
    }

    // Guard: a brief must be in a valid state.
    if (brief.state === 'requirements') {
      return errResult(
        1,
        `krudo: brief ${briefId} is in state "${brief.state}"\n\nRun: krudo brief agree ${briefId} requirements`,
        briefId
      )
    }

    if (brief.state === 'frozen' || brief.state === 'closed') {
      return errResult(1, `krudo: brief ${briefId} is already ${brief.state}`, briefId)
    }

    // -----------------------------------------------------------------------
    // The brief lock: one generate run at a time per brief
    // -----------------------------------------------------------------------
    // A timed-out call keeps running while the caller retries: without a
    // lock, two runs work the same brief at once — double model spend and
    // interleaved writes. A fresh lock says so and asks for a poll; a stale
    // one (its process gone, or too old) is taken over.

    const briefFile = `${pkg.path}/krudo/briefs/${briefId}.json`
    const heldLock = readBriefLock(briefLockFile(pkg.path, briefId))
    if (heldLock !== undefined && !briefLockStale(heldLock)) {
      return alreadyGenerating(briefId, heldLock.at, briefFile, readStageSidecar(pkg.path, briefId))
    }
    if (acquireBriefLock(pkg.path, briefId) === undefined) {
      // A racer took it between the read and the take: it started only
      // moments ago, so no sidecar stage is worth reporting yet.
      return alreadyGenerating(briefId, 'just now', briefFile)
    }

    // The lock is ours, so the previous holder is gone: a brief left in
    // generating is an interrupted run — restore where it came from and
    // carry on (a crash during the Author phase retries the Author).
    if (brief.state === 'generating') {
      err(`krudo: brief ${briefId} was interrupted in the generating state; restarting`)
      const restartedBrief: Brief = {
        ...brief,
        state: brief.generatingFrom ?? 'agreed',
        generatingFrom: undefined
      }
      saveBrief(pkg.path, restartedBrief)
      brief = readBrief(pkg.path, briefId)!
    }

    // Everything from here on is the one run's work. An async dispatch hands
    // the lock to the background work; every other exit releases it.
    let transferred = false
    try {
      // -------------------------------------------------------------------
      // Async dispatch: inside a session without --wait, start work in background
      // -------------------------------------------------------------------

      const isSession = process.env['KRUDO_SESSION'] === '1'
      const shouldWait = (values['wait'] as boolean | undefined) ?? false

      // Only use async dispatch when in a session, not waiting, and the brief
      // needs new work (not already proposed or in gap-check).
      if (isSession && !shouldWait && brief.state !== 'proposed' && brief.state !== 'gap-check') {
        const existing = inFlight.get(briefId)

        if (existing !== undefined) {
          // Work is in flight (or just settled).
          // We need to know if it's done. Check using a 1ms race.
          let settled = false
          const settledPromise = existing.then(() => {
            settled = true
          })
          // If settled, the then() runs synchronously in the next microtask.
          // We race against a brief delay to detect if it's truly pending.
          await Promise.race([settledPromise, new Promise<void>((resolve) => setTimeout(resolve, 0))])

          if (!settled) {
            // Still running: return generating immediately. The lock check
            // above normally catches this first; this is the safety net.
            // When the running work left a stage sidecar, say where it is.
            const stage = readStageSidecar(pkg.path, briefId)
            return {
              exit: 0,
              result: {
                brief: briefId,
                state: 'generating',
                proposals: [],
                notes: [],
                ruleOverrides: [],
                report: briefFile,
                next: `Run \`krudo brief generate ${briefId}\` again to get the result.`
              },
              text: `Brief ${briefId} is still generating${
                stage === undefined ? '' : ` — ${stage.replace(/ — /g, ' ')}`
              }. Run ${runCmd(`\`krudo brief generate ${briefId}\``)} again to get the result.`,
              diagnostics: []
            }
          }

          // Settled: remove from inFlight, re-read brief, fall through.
          inFlight.delete(briefId)
          brief = readBrief(pkg.path, briefId) ?? brief
          // Fall through to the state-specific handling below.
        } else {
          // Start work in background, record in inFlight and the module registry.
          // The detached work never gets a TTY port: the plain port keeps any
          // progress it reports on stderr, exactly as before.
          const workDone = runWork(briefId, pkg, workspace, deps, noopPort)
            .then(() => {
              inFlightRegistry.delete(briefId)
            })
            .catch(() => {
              inFlightRegistry.delete(briefId)
            })
          inFlight.set(briefId, workDone)
          inFlightRegistry.set(briefId, workDone)

          // Save the brief in generating state so the caller sees it.
          const generatingBrief: Brief = { ...brief, state: 'generating', generatingFrom: brief.state }
          saveBrief(pkg.path, generatingBrief)

          // The lock now belongs to the background work: it releases it.
          transferred = true

          return {
            exit: 0,
            result: {
              brief: briefId,
              state: 'generating',
              proposals: [],
              notes: [],
              ruleOverrides: [],
              report: briefFile,
              next: `Run \`krudo brief generate ${briefId}\` again to get the result.`
            },
            text: `Brief ${briefId} started generating. Run ${runCmd(`\`krudo brief generate ${briefId}\``)} again to get the result.`,
            diagnostics: []
          }
        }
      }

      // The blocking path owns the live view: the checklist renders on stderr
      // at a terminal, the plain port runs everywhere else. The view ends
      // here, on the result's headline and next command.
      const port = startChecklist(briefId, brief.state === 'gap-check' ? 'gap-check' : undefined)
      const result = await runLocked(briefId, brief, pkg, workspace, deps, port)
      port.finish(summaryLinesOf(result))
      return result
    } finally {
      if (!transferred) releaseBriefLock(pkg.path, briefId)
    }
  }

  /**
   * The one run's work: the claims index, then the state machine. The caller
   * holds the brief lock, so nothing else touches the brief while this runs.
   */
  const runLocked = async (
    briefId: string,
    brief: Brief,
    pkg: Workspace['packages'][number],
    workspace: Workspace,
    deps: GenerateDeps,
    port: ProgressPort
  ): Promise<VerbResult<GenerateResult>> => {
    // The port every role in a run is asked through: the one a test injected,
    // else the real port.
    const rolePort = deps.modelPort ?? modelPort

    // The one wrapper every caller gets sidecar recording from: each stage
    // start lands on disk beside the lock, so a second call can say where
    // the running generate is.
    const p: ProgressPort = {
      ...port,
      onStageStart: (stage) => {
        writeStageSidecar(pkg.path, briefId, stage)
        port.onStageStart(stage)
      }
    }

    // Build the claims index.
    let idx: Index
    try {
      idx = await Effect.runPromise(Effect.mapError(indexWorkspace(workspace), (e) => new Error(e.message)))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      p.finish([`krudo: ${msg}`])
      return errResult(1, `krudo: ${msg}`, briefId)
    }

    // -----------------------------------------------------------------------
    // Kind: refactor → the green gate (no Critic, no Author, no model)
    // -----------------------------------------------------------------------
    // A refactor brief claims no new behaviour, so there is nothing for the
    // Critic or the Author to do: its whole claim is that the existing suite
    // stays green with typecheck and lint clean. The gate reuses the same
    // deps machinery as the new-behaviour gate, in the same stage order, and
    // writes no claim file — zero claims passes trivially.
    if (brief.kind === 'refactor') {
      const priorRefusal = brief.lastRefusal
      const reasons: Array<string> = []

      // Lint first, exactly like the new-behaviour gate.
      p.onStageStart(progressStages.lint)
      const lintReport = await deps.lintOf(idx)
      p.onGateResult(
        'lint',
        lintReport.errors.length === 0,
        lintReport.errors[0] ??
          (lintReport.warnings.length > 0
            ? `${lintReport.warnings.length} warning${lintReport.warnings.length === 1 ? '' : 's'}`
            : undefined)
      )
      reasons.push(...lintReport.errors)

      // Typecheck next; when no typechecker is wired, report the pass so the
      // row does not hang — the same as the new-behaviour gate.
      p.log(`krudo: typechecking…`)
      p.onStageStart(progressStages.typecheck)
      if (deps.typecheckOf !== undefined) {
        const typecheckReport = await deps.typecheckOf(pkg.path)
        p.onGateResult('typecheck', typecheckReport.errors.length === 0, typecheckReport.errors[0])
        reasons.push(...typecheckReport.errors)
      } else {
        p.onGateResult('typecheck', true, undefined)
      }

      // Then the suite: every claim in the index must run and pass. A claim
      // that did not run is red — this is "the suite stayed green", not a
      // claim review, so there is no vacuity requirement and no rule that a
      // new test must fail first. A boundary the project agreed not to run
      // is not red either: todo and skipped records are intentional
      // non-runs, and done.ts counts them as neither pass nor failure.
      p.log(`krudo: running tests…`)
      p.onStageStart(progressStages.tests)
      const claimCodes = idx.claims.map((c) => c.code ?? c.id)
      const evidence = await deps.runClaims(claimCodes, workspace.root)
      const ran = new Set(evidence.map((e) => e.code))
      const failedCodes = new Set<string>()
      const runReasons: Array<string> = []
      for (const code of claimCodes) {
        if (!ran.has(code)) runReasons.push(`claim "${code}" did not run`)
      }
      for (const record of evidence) {
        const intentionalNonRun = record.status === 'todo' || record.status === 'skipped'
        if (record.passed !== true && !intentionalNonRun && !failedCodes.has(record.code)) {
          failedCodes.add(record.code)
          runReasons.push(`claim "${record.code}" did not pass`)
        }
      }
      p.onGateResult(
        'tests',
        runReasons.length === 0,
        `${claimCodes.length} claim${claimCodes.length === 1 ? '' : 's'} run`
      )
      reasons.push(...runReasons)

      if (reasons.length > 0) {
        // Red: the failure goes on the record and the brief stays at agreed —
        // the state that re-enters this gate, not the Author. The brief on
        // disk is re-read first: the suite may have run for a while, and
        // saving this stale snapshot must not drag newer state backwards. No
        // round is recorded on red, and no claim file is ever written here.
        const fresh = readBrief(pkg.path, briefId) ?? brief
        saveBrief(pkg.path, {
          ...fresh,
          state: 'agreed' as const,
          lastRefusal: { stage: 'gate' as const, reasons, at: new Date().toISOString() },
          generatingFrom: undefined
        })
        const message = `krudo: the green gate refused:\n${reasons.map((e) => `  - ${e}`).join('\n')}`
        p.finish([message.split('\n')[0] ?? '', ...reasons.slice(0, 3)])
        return errResult(
          1,
          `${message}\n\nFix the code and run krudo brief generate ${briefId} again; a refactor brief takes no answers.`,
          briefId
        )
      }

      // Green: the proof is the round on the brief and the run on record.
      // They say exactly what was checked — the suite, lint and typecheck —
      // and nothing more: no behavioural equivalence is claimed, because a
      // refactor brief never names behaviour.
      const gateRanAt = new Date().toISOString()
      const roundText = `green gate passed: ${claimCodes.length} claim(s), typecheck and lint clean`
      const rounds: Brief['rounds'] = [...brief.rounds, { at: gateRanAt, by: 'agent', text: roundText, afterMs: 0 }]
      const updatedRuns: NonNullable<Brief['runs']> = [
        ...(brief.runs ?? []),
        { at: gateRanAt, showed: 'passed' as const }
      ]
      const frozenBrief: Brief = {
        ...brief,
        state: 'frozen' as const,
        applied: [],
        rounds,
        runs: updatedRuns,
        lastRefusal: undefined,
        generatingFrom: undefined
      }
      const briefFilePath = saveBrief(pkg.path, frozenBrief)
      const briefFileRelative = relative(workspace.root, briefFilePath)

      return {
        exit: 0,
        result: {
          brief: brief.id,
          state: 'frozen',
          proposals: [],
          notes: [roundText],
          ruleOverrides: [],
          report: briefFileRelative,
          next: 'krudo done'
        },
        text: [
          head(`Brief ${brief.id}: green gate passed.`),
          ...(priorRefusal !== undefined
            ? [
                '',
                caution(`The previous attempt was refused at ${priorRefusal.stage}: ${priorRefusal.reasons.join('; ')}`)
              ]
            : []),
          '',
          `The suite stayed green (${claimCodes.length} claim${claimCodes.length === 1 ? '' : 's'}), lint and typecheck are clean. No behavioural claim was checked and no claim file was written.`,
          '',
          `${quiet('Next:')} ${runCmd('krudo done')}`
        ].join('\n'),
        diagnostics: []
      }
    }

    const dictionary = toDictionary(idx, pkg.dir)

    // -----------------------------------------------------------------------
    // State: agreed → run the Critic (gap check)
    // -----------------------------------------------------------------------
    // On an amended brief the Critic judges only the amendments: the claims
    // already frozen are settled, and a gap found there is an amendment too.
    const inScope =
      brief.amendment === true ? brief.requirements.filter((r) => r.amendment === true) : brief.requirements
    if (brief.state === 'agreed') {
      const existingProposals = (brief.proposals ?? []) as ReadonlyArray<GapProposal>
      const criticInput: CriticInput = {
        requirements: inScope.map((r) => ({
          n: r.n,
          name: r.name,
          placement: {
            feature: r.placement.feature,
            existing: r.placement.existing,
            reason: r.placement.reason
          }
        })),
        proposals: existingProposals.map((p) => ({ n: p.n, sentence: p.sentence, status: p.status })),
        dictionary,
        boundaries: extractBoundaries(idx)
      }

      let ctxResult: Awaited<ReturnType<typeof roleContext>>
      try {
        p.log(`krudo: preparing context…`)
        p.onStageStart(progressStages.prepare)
        ctxResult = await roleContext(
          {
            index: idx,
            pkgPath: pkg.path,
            brief,
            tags: brief.requirements.map((r) => r.placement.feature)
          },
          critic
        )
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        p.finish([`krudo: ${msg}`])
        return errResult(1, `krudo: ${msg}`, briefId)
      }
      p.onStageDone(progressStages.prepare, 'critic context ready')

      p.log(`krudo: gap check…`)
      p.onStageStart(progressStages.gapCheck)
      const proposal = await Effect.runPromise(
        runRole(critic, criticInput, `${ctxResult.context}\n\n${renderCriticInput(criticInput)}`, rolePort)
      )

      if (proposal.status === 'refused') {
        const message = `krudo: the Critic refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`
        p.finish([message.split('\n')[0] ?? ''])
        return errResult(1, message, briefId)
      }

      const criticOutput = proposal.output!

      // Dedup: what an agreed requirement or an existing proposal already says
      // is not proposed again, word for word or in other words.
      const recorded = [
        ...inScope.map((r) => ({ kind: 'requirement' as const, n: r.n, sentence: r.name })),
        ...existingProposals.map((p) => ({ kind: 'proposal' as const, n: p.n, sentence: p.sentence }))
      ]
      p.log(`krudo: reviewing gaps…`)
      const { kept, dropped } = await dedupeGaps(criticOutput.missingClaims, recorded)
      p.onStageDone(progressStages.gapCheck, `${kept.length} gap${kept.length === 1 ? '' : 's'} found`)

      if (kept.length > 0) {
        // Number the new proposals after the ones the brief already has.
        let n = existingProposals.length > 0 ? Math.max(...existingProposals.map((p) => p.n)) : 0
        const proposals: ReadonlyArray<GapProposal> = kept.map((gap) => ({
          n: ++n,
          sentence: gap.sentence,
          kind: kindOf(gap.kind),
          feature: gap.feature,
          ...(gap.newFeature === true ? { newFeature: true } : {}),
          why: gap.why,
          status: 'pending' as const
        }))

        // Run the Gatekeeper: ask the model whether each gap follows clearly
        // from the brief's Q&A history, or needs the user's attention.
        const gatekeeperInput: GatekeeperInput = {
          gaps: proposals.map((p) => ({
            n: p.n,
            sentence: p.sentence,
            kind: p.kind,
            feature: p.feature,
            why: p.why
          })),
          requirements: inScope.map((r) => ({ n: r.n, name: r.name })),
          rounds: (brief.rounds ?? [])
            .filter((r) => r.by === 'agent' || r.by === 'user')
            .map((r) => ({
              question: r.by === 'agent' ? r.text : '',
              answer: r.by === 'user' ? r.text : ''
            }))
            .filter((r) => r.question || r.answer)
        }

        p.log(`krudo: settling ${proposals.length} gap${proposals.length === 1 ? '' : 's'}…`)
        p.onStageStart(progressStages.settle)
        const gatekeeperProposal = await Effect.runPromise(
          runRole(gatekeeper, gatekeeperInput, renderGatekeeperInput(gatekeeperInput), rolePort)
        )

        // Split proposals into auto-approved and needs-review.
        // On Gatekeeper refusal, fall back to surfacing everything to the user.
        type AutoProposal = GapProposal & { reason: string }
        const autoProposals: Array<AutoProposal> = []
        let pendingProposals = proposals

        if (gatekeeperProposal.status === 'proposed' && gatekeeperProposal.output !== undefined) {
          const output = gatekeeperProposal.output
          const autoSet = new Set<number>()
          const reasonMap = new Map<number, string>()
          for (const ruling of output.rulings) {
            if (rulingOf(ruling.ruling) === 'auto') {
              autoSet.add(ruling.n)
              reasonMap.set(ruling.n, ruling.reason)
            }
          }

          for (const p of proposals) {
            if (autoSet.has(p.n)) {
              autoProposals.push({ ...p, reason: reasonMap.get(p.n) ?? '' })
            }
          }
          pendingProposals = proposals.filter((p) => !autoSet.has(p.n))
        }
        p.onStageDone(progressStages.settle, `${autoProposals.length} auto-agreed, ${pendingProposals.length} pending`)

        // Turn auto-approved proposals into agreed requirements immediately.
        let currentRequirements = [...brief.requirements]
        const agreedProposals: Array<GapProposal> = []
        for (const ap of autoProposals) {
          const req = requirementOfProposal(ap, currentRequirements)
          currentRequirements = [...currentRequirements, req]
          agreedProposals.push({ ...ap, status: 'agreed' as const })
        }

        const allNewProposals: ReadonlyArray<GapProposal> = [...agreedProposals, ...pendingProposals]

        const notes: ReadonlyArray<string> = [
          ...dropped,
          ...disguisedTestsInScope(criticOutput, criticInput).map(
            (u) => `Requirement ${u.requirementNumber} may be a unit test in disguise: ${u.why}`
          ),
          ...criticOutput.stubbedBoundaries.map((s) => `Boundary "${s.boundary}" was stubbed: ${s.why}`)
        ]

        // If every gap was auto-approved, continue straight to the Author.
        if (pendingProposals.length === 0) {
          const autoApprovedBrief: Brief = {
            ...brief,
            requirements: currentRequirements,
            proposals: [...existingProposals, ...allNewProposals]
          }
          saveBrief(pkg.path, autoApprovedBrief)
          return runAuthorPhase(
            autoApprovedBrief,
            pkg.path,
            workspace.root,
            idx,
            dictionary,
            ctxResult,
            deps,
            autoApprovedBrief.requirements,
            p
          )
        }

        // Some gaps need the user's attention.
        const updatedBrief: Brief = {
          ...brief,
          state: 'gap-check',
          requirements: currentRequirements,
          proposals: [...existingProposals, ...allNewProposals]
        }
        const briefFilePath = saveBrief(pkg.path, updatedBrief)
        const briefFileRelative = relative(workspace.root, briefFilePath)

        const autoText = formatAutoApprovedText(autoProposals)
        const reviewText = formatGapCheckText(briefId, pendingProposals, notes)
        const combinedText = autoText ? `${autoText}\n\n${reviewText}` : reviewText

        return {
          exit: 0,
          result: {
            brief: briefId,
            state: 'gap-check',
            proposals: pendingProposals,
            notes,
            ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
            report: briefFileRelative,
            next: settleNext(briefId, pendingProposals)
          },
          text: combinedText,
          diagnostics: []
        }
      }

      // No gaps: move to the Author phase.
      return runAuthorPhase(brief, pkg.path, workspace.root, idx, dictionary, ctxResult, deps, inScope, p)
    }

    // -----------------------------------------------------------------------
    // State: gap-check → check if any proposals are still pending
    // -----------------------------------------------------------------------
    if (brief.state === 'gap-check') {
      const allProposals = brief.proposals as ReadonlyArray<GapProposal>
      const pendingProposals = allProposals.filter((p: GapProposal) => p.status === 'pending')

      if (pendingProposals.length > 0) {
        const briefFileRelative = relative(workspace.root, `${pkg.path}/krudo/briefs/${briefId}.json`)
        const text = formatGapCheckText(briefId, pendingProposals, [])
        p.finish([text.split('\n')[0] ?? ''])
        return {
          exit: 0,
          result: {
            brief: briefId,
            state: 'gap-check',
            proposals: pendingProposals,
            notes: [],
            ruleOverrides: [],
            report: briefFileRelative,
            next: settleNext(briefId, pendingProposals)
          },
          text,
          diagnostics: []
        }
      }

      // All proposals agreed or passed over: move to the Author phase.
      let ctxResult2: Awaited<ReturnType<typeof roleContext>>
      try {
        p.log(`krudo: preparing context…`)
        p.onStageStart(progressStages.prepare)
        ctxResult2 = await roleContext(
          {
            index: idx,
            pkgPath: pkg.path,
            brief,
            tags: brief.requirements.map((r) => r.placement.feature)
          },
          critic
        )
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        p.finish([`krudo: ${msg}`])
        return errResult(1, `krudo: ${msg}`, briefId)
      }
      p.onStageDone(progressStages.prepare, 'author context ready')

      return runAuthorPhase(brief, pkg.path, workspace.root, idx, dictionary, ctxResult2, deps, inScope, p)
    }

    // -----------------------------------------------------------------------
    // State: proposed → waiting for user action
    // -----------------------------------------------------------------------
    if (brief.state === 'proposed') {
      const briefFileRelative = relative(workspace.root, `${pkg.path}/krudo/briefs/${briefId}.json`)
      p.finish([`Brief ${briefId} is in state proposed.`])
      return {
        exit: 0,
        result: {
          brief: briefId,
          state: 'proposed',
          proposals: brief.proposals as ReadonlyArray<GapProposal>,
          notes: [],
          ruleOverrides: [],
          report: briefFileRelative,
          next: `krudo brief agree ${briefId} tests`
        },
        text: `Brief ${briefId} is in state proposed.\n\nRun: ${runCmd(`krudo brief agree ${briefId} tests`)}`,
        diagnostics: []
      }
    }

    p.finish([`krudo: brief ${briefId} is in state "${brief.state}"`])
    return errResult(1, `krudo: brief ${briefId} is in state "${brief.state}"`, briefId)
  }

  /**
   * Runs the full generate work in the background. Called from the async
   * dispatch path, which has already taken the brief lock: the work holds it
   * and releases it when done, whatever the outcome.
   */
  const runWork = async (
    briefId: string,
    pkg: Workspace['packages'][number],
    workspace: Workspace,
    deps: GenerateDeps,
    port: ProgressPort
  ): Promise<void> => {
    try {
      const brief = readBrief(pkg.path, briefId)
      if (brief === undefined) return
      await runLocked(briefId, brief, pkg, workspace, deps, port)
    } catch {
      // Errors are saved to the brief via runLocked.
    } finally {
      releaseBriefLock(pkg.path, briefId)
    }
  }

  const cmd: Command = {
    name: 'generate',
    summary: 'Run the gap check and generate the claims for a brief',
    help: generateHelp,
    main: async (args, cwd) => {
      const json = args.includes('--json')
      if (args.includes('--help') || args.includes('-h')) {
        process.stdout.write(generateHelp + '\n')
        return 0
      }
      try {
        const result = await run(args, cwd)
        return emit(result, json)
      } catch (e) {
        if (e instanceof UsageError) {
          err(`krudo: ${e.message}\n\n${generateHelp}`)
          return 2
        }
        err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
        return 1
      }
    }
  }
  // Expose run so the verb can call it directly (without going through main/stdout).
  return { cmd, run }
}

// ---------------------------------------------------------------------------
// generateVerb — the real verb (uses real deps)
// ---------------------------------------------------------------------------

/**
 * The real deps: the tests are run through `krudo run` and lint is `krudo lint`.
 * The command line, the daemon and the MCP door all use these, so a test is
 * proven the same way wherever the call came from.
 */
export const generateDeps: GenerateDeps = {
  runClaims: (codes, workspaceRoot) => runTests(workspaceRoot, codes),
  lintOf: async (indexed) => lintLines(indexed),
  // The package's own typecheck, when it has one. The compiler's errors name
  // the placed file and the misuse, which is exactly what the Author needs.
  typecheckOf: async (pkgPath) => {
    if (!existsSync(join(pkgPath, 'tsconfig.json'))) return { errors: [], warnings: [] }
    const result = spawnSync('pnpm', ['exec', 'tsc', '--noEmit'], {
      cwd: pkgPath,
      encoding: 'utf8',
      timeout: 180_000
    })
    if (result.error !== undefined) {
      return { errors: [`could not run tsc: ${result.error.message}`], warnings: [] }
    }
    if (result.status === null) {
      return { errors: [`tsc timed out or was killed (signal=${result.signal})`], warnings: [] }
    }
    const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    return { errors: out.split('\n').filter((line) => /error TS\d+/.test(line)), warnings: [] }
  }
}

/**
 * The generate verb, made with the real deps. Used by the CLI dispatcher.
 */
export const generateVerb: Verb<GenerateResult> = {
  name: 'generate',
  daemon: 'start',
  run: async (args, cwd, _context) => {
    // Call run() directly so the verb returns the full VerbResult to the
    // daemon and the MCP door, not just an exit code.
    const { run } = makeGenerate(generateDeps)
    return run([...args], cwd)
  }
}

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

export const generateHelp = `krudo brief generate: run the gap check and write the claims for a brief

The gap check always runs first. The Critic proposes the business situations
not yet claimed. You settle them in one batch with
\`krudo brief agree <brief> proposals 1,3 --pass 2,5\` (bare \`proposals\` closes
every gap; \`--pass\` names the ones to decline). When every gap is settled,
the Author writes the claims and their executors, following the project's
own patterns. Calls the model: the gap check runs the Critic, the Judge and
the Gatekeeper until the gaps are settled, then the Author writes the claims.

The gate checks every test: lint must be clean, a new test must fail before
the feature exists, and an existing one must pass and must not be vacuous.
No test is shown to you until the gate says it is ready.

Only one generate runs at a time for a brief. At a terminal the running
generate shows a live progress checklist — one row per stage, ticking off
as the run walks them. Another call — from a retry after a timeout, or
another terminal — does not start a second run: it reports where the
running generate is (the current stage) and asks you to run it again for
the result.

Freeze the tests with \`krudo brief agree <brief> tests\`. To start over, answer
\`krudo brief answer <brief> "<what is wrong>"\`.

The brief is read at the krudo root: the repository is one unit, and krudo
keeps one folder, krudo/, at its root. --root names it, as a path
relative to the current directory.

Usage:
  krudo brief generate <brief> [--wait]

Options:
  <brief>       A brief id (e.g. b_a1b2c3d4e5f6)
  --wait        Run synchronously (default outside a session)
  --root <dir>  The krudo root. Default: found upward from the current directory
  --json        Print JSON instead of text
  -h, --help    Show what this command does

Exit codes:
  0  The gap check ran, or the tests are ready to agree
  1  Brief not found, Critic refused, or no model is configured
  2  Usage error (brief id missing)

Example:
  $ krudo brief generate b_a1b2c3d4e5f6
  Brief b_a1b2c3d4e5f6: gap check — 2 gaps found.

  1. [limit-reached] A shopper cannot add more items than the stock allows
     Feature: Shopping cart
     Why: Stock limit is a business rule`
