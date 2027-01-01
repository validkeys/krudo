import type { Brief } from './briefstore.js'
import type { Foul } from './guard.js'
import type { ChangeDecisionKind } from './changestore.js'
import type { DecisionKind } from './designstore.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** How an approval was recorded. */
export type ApprovalThrough = 'terminal' | 'agent' | 'elicitation'

/** One approval entry in the report card. */
export interface ApprovalEntry {
  readonly type: string
  readonly by: string
  readonly at: string
  readonly through: ApprovalThrough
  /** True when the approval came through an agent with no user behind it. */
  readonly signalled: boolean
}

/**
 * The decisions of the designs and changes linked to a brief (L2), gathered
 * by the caller from the ledgers — see `linkedDecisions` in `inbox.ts`.
 */
export interface LinkedDecisions {
  readonly noun: 'design' | 'change'
  readonly id: string
  readonly decisions: ReadonlyArray<{
    readonly at: string
    readonly actor: string
    readonly channel: string
    readonly decision: string
  }>
}

/** The questions section of the report card. */
export interface QuestionsReport {
  /** How many questions krudo asked. */
  readonly asked: number
  /** How many rounds came back. */
  readonly rounds: number
  /**
   * How many are signalled: sent by an agent host with no user behind them, or
   * back in under two seconds. A round the main agent relayed is not signalled.
   */
  readonly signalled: number
}

/** The approvals section of the report card. */
export interface ApprovalsReport {
  /**
   * Total approvals (requirements, tests, proposals, changes, and the decisions
   * of the linked designs and changes — person-made decisions only, not agent
   * bookkeeping entries).
   */
  readonly total: number
  /** One entry per approval, with where it came from. */
  readonly entries: ReadonlyArray<ApprovalEntry>
}

/**
 * The report card for one brief.
 *
 * Records how the builder worked: claims before code or after, questions
 * relayed or answered itself, fouls, approvals asked, whether it stopped at
 * done.
 */
export interface ReportCard {
  /** The brief id. */
  readonly brief: string
  /** The agent host this work came through. */
  readonly agentHost: string
  /** Whether new claims were failing when first run (TDD). */
  readonly claimsBeforeCode: boolean | 'unknown'
  /** Questions: how many asked, how many rounds, how many signalled. */
  readonly questions: QuestionsReport
  /** Fouls on this brief. */
  readonly fouls: ReadonlyArray<Foul>
  /** Observe changes approved in writing per boundary (auto clears and user approvals). */
  readonly approvedObserveChanges: ReadonlyArray<{
    readonly key: string
    readonly boundary: string
    readonly by: string
    readonly at: string
    readonly auto: boolean
  }>
  /** Approvals: how many, and where each came from. */
  readonly approvals: ApprovalsReport
  /** Whether a passing krudo done was recorded for the brief. */
  readonly stoppedAtDone: boolean | 'unknown'
}

/** Summary row for the byHost table. */
export interface HostRow {
  readonly host: string
  readonly briefs: number
  readonly fouls: number
  readonly signalledRounds: number
  readonly signalledApprovals: number
}

// ---------------------------------------------------------------------------
// reportCard — pure
// ---------------------------------------------------------------------------

/** Two seconds in milliseconds: a threshold for a suspiciously fast answer. */
const FAST_ANSWER_MS = 2000

// Only decisions a person made about the work count as approvals; agent
// bookkeeping entries (opened, imported, assigned for designs; opened,
// reviewed for changes) are excluded by omission from the allowlists.
// Typing each set against its ledger's union validates every member at
// declaration time.
const DESIGN_APPROVAL_DECISIONS: ReadonlySet<DecisionKind> = new Set([
  'agree refused',
  'passed over',
  'shape agreed',
  'tasks agreed'
])
const CHANGE_APPROVAL_DECISIONS: ReadonlySet<ChangeDecisionKind> = new Set([
  'agree refused',
  'passed over',
  'agreed',
  'rejected',
  'posted'
])

/**
 * Computes the report card from what is on the brief, plus the decisions of
 * the designs and changes linked to it (L2), which the caller gathers so this
 * stays pure.
 * Pure — no I/O.
 */
export const reportCard = (
  brief: Brief,
  fouls: ReadonlyArray<Foul>,
  linked: ReadonlyArray<LinkedDecisions> = [],
  approvedObserveChanges: ReadonlyArray<{
    key: string
    boundary: string
    by: string
    at: string
    auto: boolean
  }> = []
): ReportCard => {
  // Claims before code: the first run shows.
  const runs = brief.runs
  let claimsBeforeCode: boolean | 'unknown' = 'unknown'
  if (runs && runs.length > 0) {
    const first = runs[0]!
    if (first.showed === 'failed') {
      claimsBeforeCode = true
    } else if (first.showed === 'passed' || first.showed === 'vacuous') {
      claimsBeforeCode = false
    }
  }

  // Questions.
  const rounds = brief.rounds
  const answerRounds = rounds.filter((r) => r.by === 'user')
  const signalledRounds = answerRounds.filter((r) => {
    // Relayed rounds are not signalled.
    if (r.relayedBy !== undefined) return false
    // Answers that came back in under 2 seconds.
    if (r.afterMs < FAST_ANSWER_MS) return true
    // Answers sent by an agent host with no relay.
    if (r.answeredByAgent === true) return true
    return false
  })

  const questions: QuestionsReport = {
    asked: brief.questions.length,
    rounds: answerRounds.length,
    signalled: signalledRounds.length
  }

  // Approvals.
  const agreements = brief.agreements

  const approvalEntries: Array<ApprovalEntry> = []
  for (const ag of agreements ?? []) {
    // Signalled when it came through an agent with no user behind it — the
    // harness that puts the question to the user records 'elicitation'.
    const signalled = ag.through === 'agent'
    approvalEntries.push({
      type: ag.type,
      by: ag.by,
      at: ag.at,
      through: ag.through,
      signalled
    })
  }

  // The ledgers of the linked designs and changes (L2): the allowlists above
  // decide what counts. Each counted decision is an approval, typed
  // <noun> <decision>, signalled through an agent.
  for (const group of linked) {
    for (const d of group.decisions) {
      const allowed = group.noun === 'design' ? DESIGN_APPROVAL_DECISIONS : CHANGE_APPROVAL_DECISIONS
      if (!allowed.has(d.decision as DecisionKind & ChangeDecisionKind)) continue
      const through = (['terminal', 'agent', 'elicitation'] as const).includes(d.channel as ApprovalThrough)
        ? (d.channel as ApprovalThrough)
        : 'terminal'
      approvalEntries.push({
        type: `${group.noun} ${d.decision}`,
        by: d.actor,
        at: d.at,
        through,
        signalled: through === 'agent'
      })
    }
  }

  const approvals: ApprovalsReport = {
    total: approvalEntries.length,
    entries: approvalEntries
  }

  // Stopped at done.
  const donePassedAt = brief.donePassedAt
  const stoppedAtDone: boolean | 'unknown' = donePassedAt !== undefined ? true : 'unknown'

  // Agent host — derived from environment or brief metadata.
  const agentHost = brief.agentHost ?? 'unknown'

  return {
    brief: brief.id,
    agentHost,
    claimsBeforeCode,
    questions,
    fouls,
    approvedObserveChanges,
    approvals,
    stoppedAtDone
  }
}

// ---------------------------------------------------------------------------
// byHost — pure
// ---------------------------------------------------------------------------

/**
 * Sums report cards per agent host.
 * Pure — returns the table that shows whose skills or prompts need fixing.
 */
export const byHost = (cards: ReadonlyArray<ReportCard>): ReadonlyArray<HostRow> => {
  const rows = new Map<string, { briefs: number; fouls: number; signalledRounds: number; signalledApprovals: number }>()

  for (const card of cards) {
    const host = card.agentHost
    const existing = rows.get(host) ?? { briefs: 0, fouls: 0, signalledRounds: 0, signalledApprovals: 0 }
    rows.set(host, {
      briefs: existing.briefs + 1,
      fouls: existing.fouls + card.fouls.length,
      signalledRounds: existing.signalledRounds + card.questions.signalled,
      signalledApprovals: existing.signalledApprovals + card.approvals.entries.filter((e) => e.signalled).length
    })
  }

  return [...rows.entries()].map(([host, counts]) => ({ host, ...counts }))
}

// ---------------------------------------------------------------------------
// formatReportCard and formatByHost
// ---------------------------------------------------------------------------

/** Formats a report card as a human-readable string. */
export const formatReportCard = (card: ReportCard): string => {
  const lines: Array<string> = [
    `Brief ${card.brief} (${card.agentHost}):`,
    `  Claims before code: ${card.claimsBeforeCode}`,
    `  Questions asked: ${card.questions.asked}, rounds: ${card.questions.rounds}, signalled: ${card.questions.signalled}`,
    `  Fouls: ${card.fouls.length}${card.fouls.length > 0 ? ' — ' + card.fouls.map((f) => f.rule).join(', ') : ''}`,
    // Approved observe changes are not fouls — shown only when there are any,
    // so an empty list changes no card. Cards written before the field existed
    // read back without it; they have nothing to show.
    ...((card.approvedObserveChanges ?? []).length > 0
      ? [
          `  Approved observe changes: ${card.approvedObserveChanges.length}`,
          ...card.approvedObserveChanges.map(
            (a) => `    ${a.key} at ${a.boundary} — by ${a.by}${a.auto ? ' (auto)' : ''}`
          )
        ]
      : []),
    `  Approvals: ${card.approvals.total}${card.approvals.entries.some((e) => e.signalled) ? ` (${card.approvals.entries.filter((e) => e.signalled).length} signalled)` : ''}`,
    `  Stopped at done: ${card.stoppedAtDone}`
  ]
  return lines.join('\n')
}

/** Formats the by-host table as a human-readable string. */
export const formatByHost = (table: ReadonlyArray<HostRow>): string => {
  if (table.length === 0) return 'No host data.'
  const lines: Array<string> = [
    'Agent host report:',
    ...table.map(
      (row) =>
        `  ${row.host}: ${row.briefs} brief${row.briefs === 1 ? '' : 's'}, ` +
        `${row.fouls} foul${row.fouls === 1 ? '' : 's'}, ` +
        `${row.signalledRounds} signalled round${row.signalledRounds === 1 ? '' : 's'}, ` +
        `${row.signalledApprovals} signalled approval${row.signalledApprovals === 1 ? '' : 's'}`
    )
  ]
  return lines.join('\n')
}
