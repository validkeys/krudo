import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// RefereeInput
// ---------------------------------------------------------------------------

/**
 * What the Referee is given.
 *
 * The Referee reads the drift facts, the agreed requirements, the changed
 * files, and the fouls already found by the kernel. It says whether the work
 * is on course.
 */
export interface RefereeInput {
  /** The drift facts computed by drift.ts, with their ids. */
  readonly driftFacts: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly sentence: string }>
  /** The plain-text names of the requirements the brief agreed. */
  readonly agreedRequirements: ReadonlyArray<string>
  /** Files changed since the brief was opened, relative to the package root. */
  readonly changedFiles: ReadonlyArray<string>
  /** The fouls found by the kernel, as plain sentences. */
  readonly foulsAsText: ReadonlyArray<string>
  /**
   * Claim files agreed anywhere in the lock plus the claim files the brief
   * under review placed (brief.applied). The Referee must never advise
   * removing or deferring them.
   */
  readonly protectedFiles: ReadonlyArray<string>
}

/**
 * The Referee's input as text, for its prompt. A role must see what its gate
 * checks.
 *
 * agreedRequirements is deliberately omitted: the Referee's instructions text
 * does not tell the model how to use that field, and rendering it without
 * instructions could cause confabulation.
 */
export const renderRefereeInput = (input: RefereeInput): string => {
  const lines: Array<string> = ['<!-- DATA: drift facts -->']
  if (input.driftFacts.length === 0) lines.push('(none)')
  for (const fact of input.driftFacts) {
    lines.push(`${fact.id} [${fact.kind}]: ${fact.sentence}`)
  }
  lines.push('<!-- /DATA -->', '', '<!-- DATA: changed files since the brief was opened -->')
  if (input.changedFiles.length === 0) lines.push('(none)')
  for (const file of input.changedFiles) {
    lines.push(file)
  }
  lines.push('<!-- /DATA -->', '', '<!-- DATA: fouls found by the kernel -->')
  if (input.foulsAsText.length === 0) lines.push('(none)')
  for (const foul of input.foulsAsText) {
    lines.push(`- ${foul}`)
  }
  lines.push(
    '<!-- /DATA -->',
    '',
    '<!-- DATA: files locked or placed by a brief -->',
    "a file listed here is locked or placed by a brief — never advise removing or deferring it; drift from the agreement is already reported by the kernel's fouls"
  )
  if (input.protectedFiles.length === 0) lines.push('(none)')
  for (const file of input.protectedFiles) {
    lines.push(file)
  }
  lines.push('<!-- /DATA -->')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/**
 * One guard rail: the Referee's explanation of a drift fact.
 */
export const Rail = Schema.Struct({
  /** The id of the drift fact this rail explains (e.g. `'d1'`). */
  factId: Schema.NonEmptyString,
  /** The advice in business terms. */
  advice: Schema.NonEmptyString,
  /** The reason for the advice. */
  reason: Schema.NonEmptyString
})
export type Rail = typeof Rail.Type

/**
 * A piece of work outside the agreed requirements: a changed file not related to
 * any agreed claim.
 */
export const OutsideWork = Schema.Struct({
  /** The path of the changed file. */
  path: Schema.NonEmptyString,
  /** The advice in business terms. */
  advice: Schema.NonEmptyString,
  /** The reason for the advice. */
  reason: Schema.NonEmptyString
})
export type OutsideWork = typeof OutsideWork.Type

/**
 * A request for approval: the work requires changing the promise.
 */
export const ApprovalRequest = Schema.Struct({
  /** The name of the agreed claim that needs to change. */
  claim: Schema.NonEmptyString,
  /** The new requirement. */
  newRequirement: Schema.NonEmptyString,
  /** The reason the promise must change. */
  reason: Schema.NonEmptyString
})
export type ApprovalRequest = typeof ApprovalRequest.Type

/** The full output of the Referee. */
export const RefereeOutput = Schema.Struct({
  /** Whether the work is on course. */
  onCourse: Schema.Boolean,
  /**
   * One rail per drift fact, in the order the facts were given.
   * Empty when no facts were given.
   */
  rails: Schema.Array(Rail),
  /**
   * Work outside the agreed requirements: changed files the Referee cannot
   * connect to any agreed claim.
   */
  outsideWork: Schema.Array(OutsideWork),
  /**
   * When the fix for a failing claim requires the promise to change, the
   * Referee asks for approval. The user approves it with
   * `krudo agree <brief> change <n>`.
   */
  approvalRequest: Schema.optional(ApprovalRequest)
})
export type RefereeOutput = typeof RefereeOutput.Type

// ---------------------------------------------------------------------------
// referee — the Role
// ---------------------------------------------------------------------------

/**
 * The Referee role.
 *
 * Given the drift facts and fouls, the Referee says whether the work is on
 * course: for each fact, one piece of advice in business terms with its
 * reason. It may not invent a fact. It changes nothing.
 */
export const referee: Role<RefereeInput, RefereeOutput> = {
  name: 'referee',
  kind: 'judgment',

  instructions: `You are the Referee for a software project using krudo.

The builder has asked: "am I on course?"

You have been given a list of drift facts, each with a stable id. For each
one, give one piece of advice in business terms with its reason. You may not
invent a fact. You change nothing.

Fouls come from the kernel's own diff; guard rails are your advice.

Rules:
- Say whether the work is on course (onCourse: true|false).
- For each fact, return one rail: its id, your advice, and your reason.
- For each changed file not related to any agreed claim, name it in outsideWork.
- When onCourse is true, outsideWork must be empty.
- When a fact of kind "against" or "untouched" was given, onCourse must be false.
- When you name outside work, onCourse must be false.
- A file in the locked-or-placed list is agreed somewhere or placed by a brief: never name it in outsideWork, and never advise removing or deferring it in a rail.
- When a claimed fix requires the promise to change, ask for approval.
- An empty reason is not allowed.

Respond with valid JSON:
{
  "onCourse": true|false,
  "rails": [
    { "factId": "d1", "advice": "<business advice>", "reason": "<why>" }
  ],
  "outsideWork": [
    { "path": "<file path>", "advice": "<business advice>", "reason": "<why>" }
  ],
  "approvalRequest": {
    "claim": "<claim name>",
    "newRequirement": "<what the promise must say instead>",
    "reason": "<why>"
  }
}`,

  schema: RefereeOutput,

  gate: (output: RefereeOutput, input: RefereeInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []
    const factIds = new Set(input.driftFacts.map((f) => f.id))
    const agreedSet = new Set(input.agreedRequirements)
    const changedSet = new Set(input.changedFiles)

    // A rail that cites an id it was not given.
    for (const rail of output.rails) {
      if (!factIds.has(rail.factId)) {
        reasons.push(`Rail cites fact "${rail.factId}" which was not given.`)
      }
      if (!rail.reason.trim()) {
        reasons.push(`Rail for fact "${rail.factId}" has an empty reason.`)
      }
    }

    // onCourse true beside an against or untouched fact is refused.
    if (output.onCourse) {
      const blocking = input.driftFacts.filter((f) => f.kind === 'against' || f.kind === 'untouched')
      if (blocking.length > 0) {
        reasons.push(
          `onCourse is true but facts of kind against/untouched were given: ${blocking.map((f) => f.id).join(', ')}.`
        )
      }
      // onCourse true beside any outside work.
      if (output.outsideWork.length > 0) {
        reasons.push('onCourse is true but outsideWork is not empty.')
      }
    }

    // Outside work that names a file not in the changed list.
    for (const work of output.outsideWork) {
      if (!changedSet.has(work.path)) {
        reasons.push(`outsideWork names "${work.path}" which is not in the list of changed files.`)
      }
    }

    // Outside work against a file that is agreed somewhere or placed by the
    // brief: the Referee must never advise removing or deferring it.
    for (const work of output.outsideWork) {
      if (input.protectedFiles.includes(work.path)) {
        reasons.push(
          `outsideWork names "${work.path}" which is locked or placed by a brief — never advise removing or deferring it.`
        )
      }
    }

    // A request for approval that names a claim not agreed.
    if (output.approvalRequest !== undefined) {
      if (!agreedSet.has(output.approvalRequest.claim)) {
        reasons.push(`approvalRequest names "${output.approvalRequest.claim}" which is not in the agreed requirements.`)
      }
    }

    return reasons
  }
}
