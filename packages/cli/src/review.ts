import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { runRole, referee, type RefereeInput, renderRefereeInput } from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import {
  read as readBrief,
  save as saveBrief,
  list as listBriefs,
  mostRecentAgreed,
  hasAgreedGoalposts,
  archivedNote
} from './briefstore.js'
import type { Brief } from './briefstore.js'
import { readLatest } from './evidence.js'
import { fouls as computeFouls, type FoulsInput, type Foul } from './guard.js'
import { drift, type DriftInput, type DriftFact } from './drift.js'
import { reportCard, byHost, formatReportCard, formatByHost, type ReportCard, type HostRow } from './reportcard.js'
import { linkedDecisions } from './inbox.js'
import { readClaimSource, type ClaimFileSource } from './source.js'
import { readLock } from './lock.js'
import { claimFiles, relativeTo } from './workspace.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { loadKrudoConfig } from './krudoconfig.js'

// ---------------------------------------------------------------------------
// ReviewDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/**
 * The external dependencies makeReview needs.
 * Tests pass their own; the real command uses the real deps.
 */
export interface ReviewDeps {
  /** Returns the files that changed since the base commit. */
  readonly gitChanged: (root: string, baseCommit: string | undefined) => ReadonlyArray<string>
  /** Runs a role with the given input. Tests can pass a scripted one. */
  readonly runRole?: typeof runRole | undefined
}

// ---------------------------------------------------------------------------
// ReviewResult
// ---------------------------------------------------------------------------

/** One guard rail in the review result. */
export interface ReviewRail {
  readonly fact: string
  readonly advice: string
  readonly reason: string
}

/** The JSON result of krudo review. */
export interface ReviewResult {
  /** The brief id. */
  readonly brief: string
  /** Whether the work is on course. */
  readonly onCourse: boolean
  /** Fouls found by the kernel. */
  readonly fouls: ReadonlyArray<Foul>
  /** Guard rails from the Referee. */
  readonly rails: ReadonlyArray<ReviewRail>
  /** When set, the Referee was not asked and this field says why. */
  readonly refereeSkipped?: string | undefined
  /** Drift facts. */
  readonly facts: ReadonlyArray<DriftFact>
  /** The report card for this brief. */
  readonly reportCard: ReportCard
  /** The report cards by agent host. */
  readonly byHost: ReadonlyArray<HostRow>
  /** Rule overrides in effect. */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the krudo root. */
  readonly report: string
}

// ---------------------------------------------------------------------------
// makeReview
// ---------------------------------------------------------------------------

/** Returns an error result. */
const errResult = (exit: 1 | 2, message: string, brief: string): VerbResult<ReviewResult> => ({
  exit,
  result: {
    brief,
    onCourse: false,
    fouls: [],
    rails: [],
    facts: [],
    reportCard: {
      brief,
      agentHost: 'unknown',
      claimsBeforeCode: 'unknown',
      questions: { asked: 0, rounds: 0, signalled: 0 },
      fouls: [],
      approvedObserveChanges: [],
      approvals: { total: 0, entries: [] },
      stoppedAtDone: 'unknown'
    },
    byHost: [],
    ruleOverrides: [],
    report: ''
  },
  text: '',
  diagnostics: [message]
})

/**
 * Builds the `krudo review` command with injected deps. The verb's `run` sits
 * beside `main`, so the daemon and the MCP door get the whole result.
 */
export const makeReview = (
  deps: ReviewDeps
): Command & {
  readonly run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<ReviewResult>>
} => {
  const help = `krudo brief review: answer "am I on course?"

Reads the latest open brief, gathers the fouls and the guard rails, and
shows the report card. The fouls need no model; the rails need one when
something has changed, and then the model is called. A change the Referee asks
for is saved on the brief, and each foul is remembered.

Usage:
  krudo brief review [<brief>] [--json]
  krudo brief review --help

Options:
  --root <path>   The krudo root (resolved from the current directory when absent)
  --json          Print JSON instead of text

Exit codes:
  0  On course and no foul
  1  Off course or a foul
  2  Usage error

Example:
  krudo brief review b_abc123def456
  (--root is a path relative to the current directory)`

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<ReviewResult>> => {
    let parsed: { values: { root?: string; json?: boolean }; positionals: string[] }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' }
        }
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new UsageError({ message: msg })
    }

    const briefId = parsed.positionals[0]

    // Resolve workspace.
    const workspace = await Effect.runPromise(
      resolveWorkspace({ start: cwd, root: parsed.values.root }).pipe(
        Effect.mapError((e) => new UsageError({ message: e.message }))
      )
    )

    const pkg = workspace.packages[0]
    if (!pkg) {
      return errResult(1, 'krudo: no package found', briefId ?? '')
    }
    const pkgPath = pkg.path

    // Find the brief. When none is named, the pick must have agreed
    // goalposts — a never-agreed draft would judge the whole repo against
    // nothing. The notice and the refusal ride diagnostics (stderr), so
    // stdout stays the protocol channel for the daemon and the MCP door.
    let brief: Brief | undefined
    const diagnostics: Array<string> = []
    if (briefId) {
      brief = readBrief(pkgPath, briefId)
      if (!brief) {
        const msg = `krudo: brief ${briefId} not found — start one with \`krudo brief "<text>"\``
        return errResult(1, msg, briefId)
      }
      // An archived brief is kept for the record, but krudo never acts on it.
      const archived = archivedNote(brief)
      if (archived !== undefined) {
        return errResult(1, `krudo: ${archived}`, brief.id)
      }
      // The caller named this brief deliberately, so a draft is warned
      // about, not refused.
      if (!hasAgreedGoalposts(brief)) {
        diagnostics.push(
          `krudo: brief ${brief.id} has no agreed goalposts (state ${brief.state}) — reviewing it anyway`
        )
      }
    } else {
      const picked = mostRecentAgreed(pkgPath)
      if (picked === undefined) {
        const all = listBriefs(pkgPath)
        if (all.length === 0) {
          const msg = `krudo: no open brief — start one with \`krudo brief "<text>"\``
          return errResult(1, msg, '')
        }
        const msg = `krudo: no brief with agreed goalposts to review — candidates: ${all
          .map((b) => `${b.id} (${b.state})`)
          .join(', ')} — name one, or agree a brief first`
        return errResult(1, msg, '')
      }
      brief = picked
      diagnostics.push(
        `krudo: no brief named — reviewing ${picked.id} (state ${picked.state}, the most recently agreed)`
      )
    }

    // Load the index.
    const pkgFiles = await Effect.runPromise(claimFiles(pkgPath).pipe(Effect.mapError((e) => new Error(e.message))))

    // Build fouls input from the claim files.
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
        // Every parsed claim joins the list, like guard's runGuardOnWorkspace:
        // one file can hold several exported requirements, and the lock may
        // agree any of them. code stays undefined: production locks are keyed
        // by id, and populating code would break lock lookup and guard's
        // claimsByKey matching, producing false claim-removed fouls.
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

    const lock = readLock(pkgPath)
    // Claim files whose claim is agreed somewhere in the lock, by any brief —
    // the dual lookup: production locks are keyed by id, and a code (when a
    // claim ever carries one) is the immutable key. Drift scopes outside work
    // by this list, not by the brief under review.
    const lockedFiles = [
      ...new Set(
        claimList
          .filter(
            (c) => lock?.claims[c.id] !== undefined || (c.code !== undefined && lock?.claims[c.code] !== undefined)
          )
          .map((c) => c.file)
      )
    ]
    let agentsText: string | undefined
    try {
      agentsText = readFileSync(join(pkgPath, 'krudo', 'AGENTS.md'), 'utf8')
    } catch {
      /* absent */
    }

    const evidenceFile = readLatest(workspace.root)
    let evidenceAt: number | undefined
    if (evidenceFile?.at) evidenceAt = new Date(evidenceFile.at).getTime()

    // Compute fouls.
    const foulsResult = computeFouls({
      claims: claimList,
      sources,
      lock,
      texts,
      agentsText,
      evidenceAt,
      brief: brief as any
    })

    // Compute drift facts.
    const changedFiles = deps.gitChanged(workspace.root, brief.baseCommit)

    // Build agreed claims with status from evidence. The lock already knows
    // each claim's file, so no file rides along here.
    const agreedClaims = brief.requirements
      .filter((r) => r.agreed)
      .map((r) => {
        const records = (evidenceFile?.records ?? []).filter(
          (rec) => rec.id === r.name || rec.id.endsWith(`.${r.name}`)
        )
        const failed = records.some((rec) => rec.status === 'failed' && !rec.vacuous)
        const vacuous = records.some((rec) => rec.vacuous && rec.status === 'failed')
        const passed = records.some((rec) => rec.status === 'passed' && !rec.vacuous)
        const status: 'passed' | 'failed' | 'vacuous' | 'never-run' = failed
          ? 'failed'
          : vacuous
            ? 'vacuous'
            : passed
              ? 'passed'
              : 'never-run'
        return {
          name: r.name,
          status
        }
      })

    // brief.applied paths are package-root-relative; claimFiles and
    // changedFiles are workspace-root-relative, so normalize them before
    // drift compares the two. m3 wires the same list into the Referee input.
    const appliedRootRelative = brief.applied.map((p) => relativeTo(workspace.root, join(pkgPath, p)))

    const driftInput: DriftInput = {
      changedFiles,
      packageDir: pkgPath,
      claimFiles: pkgFiles.map((f) => relativeTo(workspace.root, f)),
      lockedFiles,
      agreedClaims,
      brief: { ...brief, applied: appliedRootRelative }
    }
    const driftFacts = drift(driftInput)

    // Files the Referee must never dismiss: everything the lock agrees by
    // any brief, plus everything this brief placed. One set, since a file
    // can be both.
    const protectedFiles = [...new Set([...lockedFiles, ...appliedRootRelative])]

    // Load ruleOverrides.
    let ruleOverrides: Array<{ rule: string; reason: string }> = []
    try {
      const cfgResult = await loadKrudoConfig(pkgPath, workspace.root)
      if ('config' in cfgResult && cfgResult.config.ruleOverrides) {
        ruleOverrides = [...cfgResult.config.ruleOverrides]
      }
    } catch {
      /* no config */
    }

    // Placed facts become rails directly, with no model call: the kernel
    // decides, a role proposes (role.ts). The count is kept separately so
    // isOnCourse reads plainly.
    const placedRails: Array<ReviewRail> = driftFacts
      .filter((f) => f.kind === 'placed')
      .map((f) => ({
        fact: f.id,
        advice: f.sentence,
        reason: 'kernel rule: the brief placed this file (brief.applied) — no model decides this'
      }))
    const rails: Array<ReviewRail> = [...placedRails]
    let refereeSkipped: string | undefined
    // Placed facts alone never wake the model: the rail above is the whole
    // answer, so a clean tree with only placed facts still skips the Referee.
    const needsReferee = changedFiles.length > 0 || driftFacts.some((f) => f.kind !== 'placed')
    let onCourse = foulsResult.fouls.length === 0

    if (needsReferee) {
      // Try to load the model.
      const roleRunner = deps.runRole ?? runRole
      let ctx: Awaited<ReturnType<typeof roleContext>> | undefined
      try {
        const minimalIndex = {
          root: workspace.root,
          claims: claimList,
          features: [],
          errors: [],
          systems: [],
          domains: []
        }
        ctx = await roleContext(
          { index: minimalIndex as any, pkgPath, brief, tags: brief.requirements.map((r) => r.placement.feature) },
          referee
        )
      } catch {
        ctx = undefined
      }

      if (ctx === undefined) {
        err(
          `krudo: no model set for the Referee — run \`krudo setup config ai:register <provider>\` to enable guard rails`
        )
        refereeSkipped =
          'no model configured for the Referee — run `krudo setup config ai:register <provider>` to enable guard rails'
      } else {
        const refereeInput: RefereeInput = {
          // Placed facts never reach the model: needsReferee already
          // excludes them, and this filter asserts that defensively.
          driftFacts: driftFacts
            .filter((f) => f.kind !== 'placed')
            .map((f) => ({ id: f.id, kind: f.kind, sentence: f.sentence })),
          agreedRequirements: brief.requirements.filter((r) => r.agreed).map((r) => r.name),
          changedFiles: [...changedFiles],
          foulsAsText: foulsResult.fouls.map((f) => f.message),
          protectedFiles
        }
        const proposal = await Effect.runPromise(
          roleRunner(referee, refereeInput, `${ctx.context}\n\n${renderRefereeInput(refereeInput)}`, modelPort)
        )

        if (proposal.status === 'proposed' && proposal.output) {
          const output = proposal.output
          onCourse = output.onCourse

          // Rails from facts, then from outside work, filtered as one list.
          const refereeRails: Array<ReviewRail> = []
          for (const rail of output.rails) {
            refereeRails.push({ fact: rail.factId, advice: rail.advice, reason: rail.reason })
          }
          for (const work of output.outsideWork) {
            refereeRails.push({ fact: work.path, advice: work.advice, reason: work.reason })
          }
          // Post-filter rather than gate-refusing the whole output: refusing
          // burns retries and, on exhaustion, loses all rails, so a
          // confabulated rail naming an agreed file is dropped here instead.
          // The rail's fact field is checked too — an outsideWork-derived
          // rail carries the path itself there, and the gate backstop can
          // only catch what still matches exactly at the gate. Placed rails
          // never pass through this filter.
          rails.push(
            ...refereeRails.filter(
              (r) => !protectedFiles.some((p) => r.advice.includes(p) || r.reason.includes(p) || r.fact.includes(p))
            )
          )

          // Approval requests become pending change requests.
          if (output.approvalRequest) {
            const changeRequests = Array.isArray(brief.changeRequests) ? [...brief.changeRequests] : []
            const n = changeRequests.length + 1
            changeRequests.push({
              n,
              status: 'pending',
              claim: output.approvalRequest.claim,
              claimName: output.approvalRequest.claim,
              newRequirement: output.approvalRequest.newRequirement,
              reason: output.approvalRequest.reason,
              observeTexts: []
            })
            const updatedBrief: Brief = { ...brief, changeRequests }
            saveBrief(pkgPath, updatedBrief)
          }
        } else if (proposal.cause === 'gate' || proposal.cause === 'answer') {
          // The role refused its own answer: surface its reasons. This is
          // not a missing model, so the ai:register line would be a lie here.
          for (const reason of proposal.reasons) {
            err(`krudo: the Referee was refused: ${reason}`)
          }
          const n = proposal.reasons.length
          refereeSkipped = `the Referee was refused by its gate (${n} ${n === 1 ? 'reason' : 'reasons'})`
        } else {
          // No model available, or nothing came back the role could read.
          err(
            `krudo: no model set for the Referee — run \`krudo setup config ai:register <provider>\` to enable guard rails`
          )
          refereeSkipped = 'the Referee ran but produced no valid output'
        }
      }
    } else {
      // Nothing changed: on course.
      onCourse = foulsResult.fouls.length === 0
    }

    // Compute the report card, with the decisions of the linked designs and changes (L2).
    // The approved observe changes come straight from the guard result.
    const card = reportCard(
      brief,
      foulsResult.fouls,
      linkedDecisions(workspace.root, brief.id),
      foulsResult.approvedObserveChanges.map(({ key, boundary, by, at, auto }) => ({ key, boundary, by, at, auto }))
    )

    // Compute byHost.
    const allBriefs = listBriefs(pkgPath)
    const allCards = allBriefs.map((b) => reportCard(b, [])) as Array<ReportCard & { agentHost: string }>
    const hostTable = byHost(allCards)

    // Remember fouls in memory.
    if (foulsResult.fouls.length > 0) {
      try {
        const { memoryOf } = await import('./roleport.js')
        const memory = await memoryOf(workspace.root)
        for (const foul of foulsResult.fouls) {
          await memory.remember({
            kind: 'finding',
            text: `Foul in brief ${brief.id}: ${foul.message}`,
            tags: brief.requirements.map((r) => r.placement.feature)
          })
        }
        if (process.env['KRUDO_SESSION'] !== '1') {
          await memory.close()
        }
      } catch {
        /* memory unavailable */
      }
    }

    // A placed rail keeps the work off course even when the fouls and the
    // Referee are clean: the brief's own placement still asks for agreement.
    const isOnCourse = onCourse && foulsResult.fouls.length === 0 && placedRails.length === 0
    const textLines: Array<string> = [`Brief ${brief.id}: ${isOnCourse ? 'on course' : 'off course'}`, '']
    if (foulsResult.fouls.length > 0) {
      textLines.push('Fouls:')
      for (const f of foulsResult.fouls) textLines.push(`  ${f.message}`)
      textLines.push('')
    }
    if (rails.length > 0) {
      textLines.push('Guard rails:')
      for (const r of rails) textLines.push(`  [${r.fact}] ${r.advice} — ${r.reason}`)
      textLines.push('')
    }
    if (refereeSkipped !== undefined) {
      textLines.push(`Guard rails: not checked — ${refereeSkipped}`)
      textLines.push('')
    }
    textLines.push(formatReportCard({ ...card, agentHost: 'unknown' }))
    if (hostTable.length > 0) {
      textLines.push('')
      textLines.push(formatByHost(hostTable))
    }

    return {
      exit: isOnCourse ? 0 : 1,
      result: {
        brief: brief.id,
        onCourse: isOnCourse,
        fouls: foulsResult.fouls,
        rails,
        refereeSkipped,
        facts: driftFacts,
        reportCard: card,
        byHost: hostTable,
        ruleOverrides,
        report: `krudo/briefs/${brief.id}.json`
      },
      text: textLines.join('\n'),
      diagnostics
    }
  }

  const main = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    try {
      const result = await run(args, cwd)
      return emit(result, args.includes('--json'))
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  return {
    name: 'review',
    summary: 'Answer "am I on course?" with the fouls, guard rails, and report card',
    help,
    main,
    run
  }
}

// ---------------------------------------------------------------------------
// The real command
// ---------------------------------------------------------------------------

import { gitChanged } from './drift.js'

/** The real `krudo review` command. */
export const reviewVerb: Verb<ReviewResult> = {
  name: 'review',
  daemon: 'start',
  // Call run() directly so the verb returns the full VerbResult to the
  // daemon and the MCP door, and prints nothing: on the MCP door stdout is
  // the protocol channel.
  run: async (args, cwd) => makeReview({ gitChanged, runRole }).run([...args], cwd)
}

export const review: Command = makeReview({ gitChanged, runRole })
