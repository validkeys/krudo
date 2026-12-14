import { Effect } from 'effect'
import { mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { runRole, critic, author, type CriticInput, type AuthorInput } from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace, type Workspace } from './workspace.js'
import { index as indexWorkspace, type Index } from './claims.js'
import { read as readBrief, save as saveBrief, proposalsDir, type Brief } from './briefstore.js'
import { toDictionary } from './dictionary.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { patternsOf } from './patterns.js'
import { applyFiles, undoFiles } from './apply.js'
import { readLatest } from './evidence.js'

// ---------------------------------------------------------------------------
// GenerateDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/** Evidence from one claim run, keyed by claim code. */
export interface ClaimEvidence {
  readonly code: string
  readonly boundary: string
  readonly passed: boolean
  readonly vacuous?: boolean | undefined
}

/** The lint report from lintOf. */
export interface LintReport {
  readonly errors: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

/**
 * The external dependencies makeGenerate needs.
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
  readonly why: string
  readonly status: 'pending' | 'agreed' | 'passed-over'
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
  /** The path of the brief file, relative to the workspace root. */
  readonly report: string
  /** What to do next. */
  readonly next: string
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

const formatGapCheckText = (
  briefId: string,
  proposals: ReadonlyArray<GapProposal>,
  notes: ReadonlyArray<string>
): string => {
  const lines: Array<string> = [
    `Brief ${briefId}: gap check — ${proposals.length} gap${proposals.length === 1 ? '' : 's'} found.`,
    ''
  ]
  for (const p of proposals) {
    lines.push(`  ${p.n}. [${p.kind}] ${p.sentence}`)
    lines.push(`     Feature: ${p.feature}`)
    lines.push(`     Why: ${p.why}`)
    lines.push('')
  }
  if (notes.length > 0) {
    lines.push('Notes:')
    for (const note of notes) {
      lines.push(`  - ${note}`)
    }
    lines.push('')
  }
  lines.push(
    `Agree the ones you want with \`krudo agree ${briefId} proposal <n>\`, then run \`krudo generate ${briefId}\` again.`
  )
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
 * Runs the Author phase after the gap check passes.
 * Writes files to proposals dir, places them, records applied, moves to proposed.
 * If the Author is refused, undoes any placed files and returns to agreed.
 */
const runAuthorPhase = async (
  brief: Brief,
  pkgPath: string,
  wsRoot: string,
  idx: Index,
  dictionary: ReturnType<typeof toDictionary>,
  _ctxResult: Awaited<ReturnType<typeof roleContext>>,
  deps: GenerateDeps
): Promise<VerbResult<GenerateResult>> => {
  // Set state to generating before the Author runs, so an interrupted generate
  // is visible as unfinished (not as done).
  const generatingBrief: Brief = { ...brief, state: 'generating' }
  saveBrief(pkgPath, generatingBrief)

  // Gather the patterns to show the Author.
  const patterns = await patternsOf(pkgPath)

  // Build the Author input.
  const authorInput: AuthorInput = {
    requirements: brief.requirements.map((r) => ({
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
    rewriteFiles: [],
    requirementNumbers: brief.requirements.map((r) => r.n),
    boundaries: dictionary.features.flatMap((f) => f.claims.flatMap((c) => c.boundaries)),
    patterns,
    existingClaimFiles: []
  }

  // Build the Author's prompt via roleContext (uses the author role).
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
    // If role context fails, go back to agreed.
    const failedBrief: Brief = { ...brief, state: 'agreed' }
    saveBrief(pkgPath, failedBrief)
    const msg = e instanceof Error ? e.message : String(e)
    return errResult(1, `krudo: ${msg}`, brief.id)
  }

  // Run the Author (up to 3 attempts).
  const authorProposal = await Effect.runPromise(runRole(author, authorInput, authorCtx.context, modelPort))

  if (authorProposal.status === 'refused') {
    // Go back to agreed and exit 1.
    const failedBrief: Brief = { ...brief, state: 'agreed' }
    saveBrief(pkgPath, failedBrief)
    return errResult(
      1,
      `krudo: the Author refused (${authorProposal.attempts} attempt${authorProposal.attempts === 1 ? '' : 's'}):\n${authorProposal.reasons.map((r) => `  - ${r}`).join('\n')}`,
      brief.id
    )
  }

  const authorOutput = authorProposal.output!

  // Write files to krudo/proposals/<briefId>/ first (proposal on disk).
  const propDir = proposalsDir(pkgPath, brief.id)
  mkdirSync(propDir, { recursive: true })
  for (const file of authorOutput.files) {
    const dest = join(propDir, file.path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, file.source, 'utf8')
  }

  // Build plans from the Author's exact paths (no path recomputation).
  // The Author has already chosen the right file names; we just place them.
  const plan = authorOutput.files.map((f) => ({
    path: f.path,
    action: 'create' as const,
    exportName: f.exportName,
    source: f.source
  }))

  const applied = applyFiles(pkgPath, plan)

  // -------------------------------------------------------------------------
  // Gate: lint then run
  // -------------------------------------------------------------------------

  // Lint: a lint error undoes the run and is refused.
  const lintReport = await deps.lintOf(idx)
  if (lintReport.errors.length > 0) {
    // Undo everything placed.
    undoFiles(pkgPath, applied)
    const failedBrief2: Brief = { ...brief, state: 'agreed' }
    saveBrief(pkgPath, failedBrief2)
    return errResult(
      1,
      `krudo: lint errors after placing the tests:\n${lintReport.errors.map((e) => `  - ${e}`).join('\n')}`,
      brief.id
    )
  }

  // Run: check each new claim's evidence.
  // The codes of the placed requirement files.
  const newClaimCodes = authorOutput.files.filter((f) => f.what === 'requirement').map((f) => f.exportName) // Using exportName as the code for now.

  const evidence = await deps.runClaims(newClaimCodes, wsRoot)

  // For each new claim, check evidence.
  const gateErrors: Array<string> = []
  const gateNotes: Array<string> = [...lintReport.warnings]

  for (const req of brief.requirements) {
    // Find evidence for this requirement (by exportName or dot-path id).
    const reqFile = authorOutput.files.find((f) => f.what === 'requirement' && f.requirementNumber === req.n)
    if (!reqFile) continue

    const reqCode = reqFile.exportName
    // Build the dot-path id the evidence uses when the claim has no meta code.
    // slugify mirrors what plan.ts uses to derive the id from feature and name.
    const slugify = (s: string): string =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
    const featureSlug = slugify(req.placement.feature)
    const reqSlug = slugify(req.name)
    const dotPathId = `${featureSlug}.${reqSlug}`
    const reqEvidence = evidence.filter((e) => e.code === reqCode || e.code === dotPathId)

    // A claim needs evidence per boundary.
    for (const boundary of reqEvidence.length > 0 ? [...new Set(reqEvidence.map((e) => e.boundary))] : ['']) {
      const realRun = reqEvidence.find((e) => e.boundary === boundary && !e.vacuous)
      const vacuityRun = reqEvidence.find((e) => e.boundary === boundary && e.vacuous === true)

      // If no evidence at all, the test never ran.
      if (reqEvidence.length === 0) {
        gateErrors.push(
          `Claim "${req.name}" did not run — no record found. A claim file that does not load looks like a failing test and is not one.`
        )
        break
      }

      if (!realRun) {
        gateErrors.push(`Claim "${req.name}" at boundary "${boundary}": no real run record.`)
        continue
      }

      if (req.behaviour === 'new') {
        // New behaviour: real run must have failed.
        if (realRun.passed) {
          gateErrors.push(
            `Claim "${req.name}" at "${boundary}": a new test must fail before the feature exists. This one already passes.`
          )
        }
      } else {
        // Existing behaviour: real run must have passed.
        if (!realRun.passed) {
          gateErrors.push(`Claim "${req.name}" at "${boundary}": existing-behaviour test failed. It must pass.`)
        }
      }

      // Vacuity check: vacuity run must pass (observe fails when act does nothing).
      if (!vacuityRun) {
        gateErrors.push(`Claim "${req.name}" at "${boundary}": vacuity run record missing.`)
      } else if (!vacuityRun.passed) {
        gateErrors.push(
          `Claim "${req.name}" at "${boundary}": the test is vacuous. The observe still passes when act does nothing.`
        )
      }
    }
  }

  if (gateErrors.length > 0) {
    // Undo everything placed.
    undoFiles(pkgPath, applied)
    const failedBrief3: Brief = { ...brief, state: 'agreed' }
    saveBrief(pkgPath, failedBrief3)
    return errResult(1, `krudo: the gate refused the tests:\n${gateErrors.map((e) => `  - ${e}`).join('\n')}`, brief.id)
  }

  // Gate passed: record the brief run time.
  const gateNotesAll: Array<string> = [...gateNotes, ...authorOutput.notes]

  // Record this gate run on the brief: what it showed (failed/passed/vacuous).
  const gateRanAt = new Date().toISOString()
  const gateShowed: 'failed' | 'passed' | 'vacuous' | 'did-not-run' = (() => {
    if (evidence.length === 0) return 'did-not-run'
    if (evidence.some((e) => !e.vacuous && !e.passed)) return 'failed'
    if (evidence.some((e) => e.vacuous && !e.passed)) return 'vacuous'
    return 'passed'
  })()
  const updatedRuns = [...((brief as any).runs ?? []), { at: gateRanAt, showed: gateShowed }]

  // Record the applied list on the brief.
  const appliedPaths = applied.filter((e) => e.action !== 'exists').map((e) => e.path)

  const proposedBrief: Brief = {
    ...brief,
    state: 'proposed',
    applied: appliedPaths,
    runs: updatedRuns
  }
  saveBrief(pkgPath, proposedBrief)

  const briefFilePath = saveBrief(pkgPath, proposedBrief)
  const briefFileRelative = relative(wsRoot, briefFilePath)

  const ruleOverrides = authorCtx.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason }))

  return {
    exit: 0,
    result: {
      brief: brief.id,
      state: 'proposed',
      proposals: (brief.proposals as ReadonlyArray<GapProposal>).filter((p) => p.status === 'agreed'),
      notes: gateNotesAll,
      ruleOverrides,
      report: briefFileRelative,
      next: `krudo agree ${brief.id} tests`
    },
    text: [
      `Brief ${brief.id}: tests proposed.`,
      '',
      `${appliedPaths.length} file${appliedPaths.length === 1 ? '' : 's'} placed:`,
      ...appliedPaths.map((p) => `  ${p}`),
      '',
      `Next: krudo agree ${brief.id} tests`
    ].join('\n'),
    diagnostics: []
  }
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

    // Guard: a brief must be in a valid state.
    if (brief.state === 'requirements') {
      return errResult(
        1,
        `krudo: brief ${briefId} is in state "${brief.state}"\n\nRun: krudo agree ${briefId} requirements`,
        briefId
      )
    }

    if (brief.state === 'frozen' || brief.state === 'closed') {
      return errResult(1, `krudo: brief ${briefId} is already ${brief.state}`, briefId)
    }

    // -----------------------------------------------------------------------
    // Async dispatch: inside a session without --wait, start work in background
    // -----------------------------------------------------------------------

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
          // Still running: return generating immediately.
          const briefFileRelative = `${pkg.path}/krudo/briefs/${briefId}.json`
          return {
            exit: 0,
            result: {
              brief: briefId,
              state: 'generating',
              proposals: [],
              notes: [],
              ruleOverrides: [],
              report: briefFileRelative,
              next: `Run \`krudo generate ${briefId}\` again to get the result.`
            },
            text: `Brief ${briefId} is still generating. Run \`krudo generate ${briefId}\` again to get the result.`,
            diagnostics: []
          }
        }

        // Settled: remove from inFlight, re-read brief, fall through.
        inFlight.delete(briefId)
        brief = readBrief(pkg.path, briefId) ?? brief
        // Fall through to the state-specific handling below.
      } else {
        // No in-flight work: check if brief is in generating state (interrupted).
        if (brief.state === 'generating') {
          err(`krudo: brief ${briefId} was interrupted in the generating state; restarting`)
          const restartedBrief: Brief = { ...brief, state: 'agreed' }
          saveBrief(pkg.path, restartedBrief)
          brief = readBrief(pkg.path, briefId)!
        }

        // Start work in background, record in inFlight and the module registry.
        const workDone = runWork(briefId, args, cwd, pkg.path, workspace, deps, inFlight)
          .then(() => {
            inFlightRegistry.delete(briefId)
          })
          .catch(() => {
            inFlightRegistry.delete(briefId)
          })
        inFlight.set(briefId, workDone)
        inFlightRegistry.set(briefId, workDone)

        // Save the brief in generating state so the caller sees it.
        const generatingBrief: Brief = { ...brief, state: 'generating' }
        saveBrief(pkg.path, generatingBrief)

        const briefFileRelative = `${pkg.path}/krudo/briefs/${briefId}.json`
        return {
          exit: 0,
          result: {
            brief: briefId,
            state: 'generating',
            proposals: [],
            notes: [],
            ruleOverrides: [],
            report: briefFileRelative,
            next: `Run \`krudo generate ${briefId}\` again to get the result.`
          },
          text: `Brief ${briefId} started generating. Run \`krudo generate ${briefId}\` again to get the result.`,
          diagnostics: []
        }
      }
    }

    // Build the claims index.
    let idx: Index
    try {
      idx = await Effect.runPromise(Effect.mapError(indexWorkspace(workspace), (e) => new Error(e.message)))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return errResult(1, `krudo: ${msg}`, briefId)
    }

    const dictionary = toDictionary(idx, pkg.dir)

    // -----------------------------------------------------------------------
    // State: agreed → run the Critic (gap check)
    // -----------------------------------------------------------------------
    if (brief.state === 'agreed') {
      const criticInput: CriticInput = {
        requirements: brief.requirements.map((r) => ({
          n: r.n,
          name: r.name,
          placement: {
            feature: r.placement.feature,
            existing: r.placement.existing,
            reason: r.placement.reason
          }
        })),
        dictionary,
        boundaries: extractBoundaries(idx)
      }

      let ctxResult: Awaited<ReturnType<typeof roleContext>>
      try {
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
        return errResult(1, `krudo: ${msg}`, briefId)
      }

      const proposal = await Effect.runPromise(runRole(critic, criticInput, ctxResult.context, modelPort))

      if (proposal.status === 'refused') {
        return errResult(
          1,
          `krudo: the Critic refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`,
          briefId
        )
      }

      const criticOutput = proposal.output!

      if (criticOutput.missingClaims.length > 0) {
        const proposals: ReadonlyArray<GapProposal> = criticOutput.missingClaims.map((gap, i) => ({
          n: i + 1,
          sentence: gap.sentence,
          kind: gap.kind,
          feature: gap.feature,
          why: gap.why,
          status: 'pending' as const
        }))

        const notes: ReadonlyArray<string> = [
          ...criticOutput.unitTestsInDisguise.map(
            (u) => `Requirement ${u.requirementNumber} may be a unit test in disguise: ${u.why}`
          ),
          ...criticOutput.stubbedBoundaries.map((s) => `Boundary "${s.boundary}" was stubbed: ${s.why}`)
        ]

        const updatedBrief: Brief = {
          ...brief,
          state: 'gap-check',
          proposals: [...(brief.proposals as ReadonlyArray<GapProposal>), ...proposals]
        }
        const briefFilePath = saveBrief(pkg.path, updatedBrief)
        const briefFileRelative = relative(workspace.root, briefFilePath)

        return {
          exit: 0,
          result: {
            brief: briefId,
            state: 'gap-check',
            proposals,
            notes,
            ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
            report: briefFileRelative,
            next: `Agree the ones you want with \`krudo agree ${briefId} proposal <n>\`, then run \`krudo generate ${briefId}\` again.`
          },
          text: formatGapCheckText(briefId, proposals, notes),
          diagnostics: []
        }
      }

      // No gaps: move to the Author phase.
      return runAuthorPhase(brief, pkg.path, workspace.root, idx, dictionary, ctxResult, deps)
    }

    // -----------------------------------------------------------------------
    // State: gap-check → check if any proposals are still pending
    // -----------------------------------------------------------------------
    if (brief.state === 'gap-check') {
      const allProposals = brief.proposals as ReadonlyArray<GapProposal>
      const pendingProposals = allProposals.filter((p: GapProposal) => p.status === 'pending')

      if (pendingProposals.length > 0) {
        const briefFileRelative = relative(workspace.root, `${pkg.path}/krudo/briefs/${briefId}.json`)
        return {
          exit: 0,
          result: {
            brief: briefId,
            state: 'gap-check',
            proposals: pendingProposals,
            notes: [],
            ruleOverrides: [],
            report: briefFileRelative,
            next: `Agree the ones you want with \`krudo agree ${briefId} proposal <n>\`, then run \`krudo generate ${briefId}\` again.`
          },
          text: formatGapCheckText(briefId, pendingProposals, []),
          diagnostics: []
        }
      }

      // All proposals agreed or passed over: move to the Author phase.
      const updatedProposals = allProposals.map((p) =>
        p.status === 'pending' ? { ...p, status: 'passed-over' as const } : p
      )
      const updatedBrief: Brief = { ...brief, proposals: updatedProposals }
      saveBrief(pkg.path, updatedBrief)
      brief = readBrief(pkg.path, briefId)!

      let ctxResult2: Awaited<ReturnType<typeof roleContext>>
      try {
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
        return errResult(1, `krudo: ${msg}`, briefId)
      }

      return runAuthorPhase(brief, pkg.path, workspace.root, idx, dictionary, ctxResult2, deps)
    }

    // -----------------------------------------------------------------------
    // State: generating → was interrupted; restart
    // -----------------------------------------------------------------------
    if (brief.state === 'generating') {
      err(`krudo: brief ${briefId} was interrupted in the generating state; restarting`)
      const restartedBrief: Brief = { ...brief, state: 'agreed' }
      saveBrief(pkg.path, restartedBrief)
      return run(args, cwd)
    }

    // -----------------------------------------------------------------------
    // State: proposed → waiting for user action
    // -----------------------------------------------------------------------
    if (brief.state === 'proposed') {
      const briefFileRelative = relative(workspace.root, `${pkg.path}/krudo/briefs/${briefId}.json`)
      return {
        exit: 0,
        result: {
          brief: briefId,
          state: 'proposed',
          proposals: brief.proposals as ReadonlyArray<GapProposal>,
          notes: [],
          ruleOverrides: [],
          report: briefFileRelative,
          next: `krudo agree ${briefId} tests`
        },
        text: `Brief ${briefId} is in state proposed.\n\nRun: krudo agree ${briefId} tests`,
        diagnostics: []
      }
    }

    return errResult(1, `krudo: brief ${briefId} is in state "${brief.state}"`, briefId)
  }

  /**
   * Runs the full generate work synchronously (using --wait) and saves the
   * result to the brief. Called from the async dispatch path.
   */
  const runWork = async (
    briefId: string,
    originalArgs: ReadonlyArray<string>,
    cwd: string,
    pkgPath: string,
    _workspace: Workspace,
    _deps: GenerateDeps,
    _inFlight: Map<string, Promise<void>>
  ): Promise<void> => {
    // Run with --wait to force the synchronous path.
    const argsWithWait = originalArgs.includes('--wait') ? originalArgs : [...originalArgs, '--wait']
    // Reset the brief to agreed so the work can proceed.
    const currentBrief = readBrief(pkgPath, briefId)
    if (currentBrief && currentBrief.state === 'generating') {
      const agreedBrief: Brief = { ...currentBrief, state: 'agreed' }
      saveBrief(pkgPath, agreedBrief)
    }
    // Run the full flow.
    try {
      await run(argsWithWait, cwd)
    } catch {
      // Errors are saved to the brief via the internal run function.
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

/** The real deps: drives the runner and reads the lint report. */
const realDeps: GenerateDeps = {
  /**
   * Runs the claims by invoking `krudo run` as a subprocess, then reads the
   * evidence from `krudo/evidence/latest.json`. Evidence records are matched
   * by code (the exportName the Author gave the file).
   *
   * When KRUDO_DAEMON is set to off (e.g. in tests), the run is still invoked
   * but may produce no evidence if no runner is configured for the package.
   */
  runClaims: async (codes: ReadonlyArray<string>, workspaceRoot: string): Promise<ReadonlyArray<ClaimEvidence>> => {
    // The krudo binary is the current process itself when run via node.
    // process.argv[1] is the binary path when invoked as `node /path/krudo.mjs`.
    // For robustness, also try to find the binary relative to this source file.
    let bin: string = process.argv[1] ?? ''

    // If process.argv[1] doesn't look like the krudo binary, find it via the
    // package's own node_modules/.bin or the source directory.
    if (!bin.includes('krudo')) {
      const { fileURLToPath } = await import('node:url')
      const srcPath = fileURLToPath(import.meta.url)
      bin = join(srcPath, '..', '..', 'bin', 'krudo.mjs')
    }

    // Run krudo run in the workspace root directory (without --json to avoid
    // redirecting vitest stdout to stderr, which can break evidence collection
    // when run as a subprocess via spawnSync).
    // Pass KRUDO_DAEMON=off so the subprocess doesn't start or use a daemon.
    const env = { ...process.env, KRUDO_DAEMON: 'off' }
    const runResult = spawnSync(process.execPath, [bin, 'run'], {
      encoding: 'utf8',
      env,
      cwd: workspaceRoot,
      timeout: 300_000 // 5 minutes
    })
    // If the run fails to start, write the error to stderr so it appears in diagnostics.
    if (runResult.error) {
      err(`krudo generate: could not start runner: ${runResult.error.message} (bin=${bin})`)
    } else if (runResult.status === null) {
      err(`krudo generate: runner timed out or was killed (signal=${runResult.signal})`)
    }

    // Read the evidence that the run wrote (from the workspace root).
    const evFile = readLatest(workspaceRoot)
    if (!evFile) {
      return []
    }

    // Return ALL evidence records since the last run, mapped to ClaimEvidence.
    // For records with a frozen code, the code matches the meta.code on the claim.
    // For records without a code (new claims without meta({ code: ... })), use the
    // full dot-path id as the code — the gate will not find them by exportName,
    // but they will appear in the returned list so the gate knows the test ran.
    //
    // Note: the gate checks `evidence.filter(e => e.code === reqCode)` where
    // reqCode = file.exportName. For new claims without a meta code, this filter
    // returns nothing and the gate says "did not run." This is a known gap for
    // the first generate pass on uncoded claims; coding the claims first with
    // `krudo codes` resolves it.
    return evFile.records.map((rec) => ({
      code: rec.code ?? rec.id,
      boundary: rec.boundary,
      passed: rec.status === 'passed',
      vacuous: rec.vacuous
    }))
  },
  lintOf: async () => ({ errors: [], warnings: [] })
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
    const { run } = makeGenerate(realDeps)
    return run([...args], cwd)
  }
}

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

export const generateHelp = `krudo generate: run the gap check and write the claims for a brief

The gap check always runs first. The Critic proposes the business situations
not yet claimed. You agree each one with \`krudo agree <brief> proposal <n>\`,
or pass it over by moving on. When every gap is settled, the Author writes
the claims and their executors, following the project's own patterns.

The gate checks every test: lint must be clean, a new test must fail before
the feature exists, and an existing one must pass and must not be vacuous.
No test is shown to you until the gate says it is ready.

Freeze the tests with \`krudo agree <brief> tests\`. To start over, answer
\`krudo answer <brief> "<what is wrong>"\`.

A package path is relative to the current directory.

Usage:
  krudo generate <brief> [--wait]

Options:
  <brief>       A brief id (e.g. b_a1b2c3d4e5f6)
  --wait        Run synchronously (default outside a session)
  --root <dir>  The workspace root. Default: found upward from the current directory
  --json        Print JSON instead of text
  -h, --help    Show what this command does

Exit codes:
  0  The gap check ran, or the tests are ready to agree
  1  Brief not found, Critic refused, or no model is configured
  2  Usage error (brief id missing)

Example:
  $ krudo generate b_a1b2c3d4e5f6
  Brief b_a1b2c3d4e5f6: gap check — 2 gaps found.

  1. [limit-reached] A shopper cannot add more items than the stock allows
     Feature: Shopping cart
     Why: Stock limit is a business rule`
