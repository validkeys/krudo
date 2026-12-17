import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// GatekeeperInput
// ---------------------------------------------------------------------------

/** One gap proposed by the Critic, presented to the Gatekeeper for a ruling. */
export interface GatekeeperGap {
  /** The gap's sequence number, 1-based among the gaps being ruled on. */
  readonly n: number
  /** The gap sentence: one business situation not yet claimed. */
  readonly sentence: string
  /** The kind of business situation this is. */
  readonly kind: string
  /** The feature this gap belongs to. */
  readonly feature: string
  /** Why the gap matters to the business. */
  readonly why: string
}

/** One requirement already agreed on the brief. */
export interface GatekeeperRequirement {
  /** The requirement's sequence number on the brief. */
  readonly n: number
  /** The requirement name. */
  readonly name: string
}

/** One round of Q&A from the brief's history. */
export interface GatekeeperRound {
  /** The question the Analyst asked. */
  readonly question: string
  /** The user's answer. */
  readonly answer: string
}

/**
 * What the Gatekeeper is given.
 *
 * The Gatekeeper reads the gaps, the agreed requirements, and the brief's
 * Q&A history. It decides whether each gap follows clearly from what the user
 * already settled, or whether it is ambiguous enough to need their attention.
 */
export interface GatekeeperInput {
  /** The new gaps to rule on. */
  readonly gaps: ReadonlyArray<GatekeeperGap>
  /** The requirements already agreed on the brief. */
  readonly requirements: ReadonlyArray<GatekeeperRequirement>
  /** The Q&A rounds from the brief — the user's stated intentions. */
  readonly rounds: ReadonlyArray<GatekeeperRound>
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/**
 * One ruling on one gap: auto-approve it, or surface it for user review.
 */
export const GatekeeperRuling = Schema.Struct({
  /**
   * The 1-based number of the gap being ruled on. A model sometimes writes the
   * number as a string, which reads the same, so both are accepted.
   */
  n: Schema.Union([Schema.Number, Schema.NumberFromString]),
  /**
   * The ruling: "auto" to agree the gap without asking the user, or
   * "needs-review" to surface it. An unknown word reads as needs-review,
   * which is the safe default.
   */
  ruling: Schema.String,
  /** Why this ruling was reached. One sentence. */
  reason: Schema.String
})
export type GatekeeperRuling = typeof GatekeeperRuling.Type

/** The full output the Gatekeeper returns. */
export const GatekeeperOutput = Schema.Struct({
  /** One ruling per gap presented. */
  rulings: Schema.Array(GatekeeperRuling)
})
export type GatekeeperOutput = typeof GatekeeperOutput.Type

// ---------------------------------------------------------------------------
// gatekeeper — the Role
// ---------------------------------------------------------------------------

/**
 * The Gatekeeper role.
 *
 * Given the gaps the Critic found, the agreed requirements, and the brief's
 * Q&A history, the Gatekeeper decides which gaps follow so directly from what
 * the user already settled that they can be agreed silently ("auto"), and
 * which are ambiguous or introduce new scope and must be surfaced
 * ("needs-review"). It decides; it never writes.
 */
export const gatekeeper: Role<GatekeeperInput, GatekeeperOutput> = {
  name: 'gatekeeper',
  kind: 'judgment',

  instructions: `You are the Gatekeeper for a software project.

You are given a list of gap proposals found by the Critic, the requirements the
user has already agreed on this brief, and the full Q&A history of the brief —
the user's own words about what they want.

For each gap, decide:

- **auto**: The gap is a natural, unambiguous consequence of decisions the user
  already made. The brief's Q&A history settles it — it names the boundary,
  the error behaviour, the actor, or the rule that this gap restates. No new
  scope is introduced. Auto-approved gaps are agreed silently: the user does
  not need to review them.

- **needs-review**: The gap introduces something the user did not decide yet —
  a new feature, a new boundary, a new actor, an ambiguous edge case, or a
  scope expansion the Q&A history does not settle. Surface these to the user.

Rules:
- Read the Q&A history carefully. When a user answer directly implies the gap
  (for example: the user said "return a not-found error when the item is absent"
  and the gap is "a shopper cannot remove a product not in their cart"), that is
  "auto".
- When the gap extends a pattern the user explicitly chose (for example: the
  user agreed all three boundaries — domain, API, and browser — and the gap is
  about one of those boundaries for a new scenario), that is "auto".
- When you are not certain, choose "needs-review". An uncertain gap must surface
  to the user; it must never be silently agreed.
- Do not auto-approve gaps that add a new feature, a new actor, a new UI
  concept, or a new API surface not mentioned anywhere in the brief.
- Give one sentence in "reason" explaining why.
- Every gap gets exactly one ruling.

Respond with valid JSON matching the GatekeeperOutput schema:
{
  "rulings": [
    {
      "n": 1,
      "ruling": "auto" | "needs-review",
      "reason": "<one sentence>"
    }
  ]
}`,

  schema: GatekeeperOutput,

  gate: (output: GatekeeperOutput, input: GatekeeperInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // One ruling per gap, and no ruling for a gap that does not exist.
    const ruled = new Set<number>()
    for (const ruling of output.rulings) {
      if (typeof ruling.n !== 'number' || Number.isNaN(ruling.n)) continue
      if (!input.gaps.some((g) => g.n === ruling.n)) {
        reasons.push(`A ruling names gap ${ruling.n}, which is not among the gaps to rule on.`)
        continue
      }
      if (ruled.has(ruling.n)) reasons.push(`Two rulings name gap ${ruling.n}.`)
      ruled.add(ruling.n)
    }
    for (const gap of input.gaps) {
      if (!ruled.has(gap.n)) reasons.push(`No ruling for gap ${gap.n}.`)
    }

    return reasons
  }
}

// ---------------------------------------------------------------------------
// Reading the rulings
// ---------------------------------------------------------------------------

/**
 * A ruling as the caller reads it: auto or needs-review.
 * An unknown word maps to needs-review — the safe default.
 */
export const rulingOf = (ruling: string): 'auto' | 'needs-review' => {
  return ruling.trim().toLowerCase() === 'auto' ? 'auto' : 'needs-review'
}

// ---------------------------------------------------------------------------
// renderGatekeeperInput
// ---------------------------------------------------------------------------

/** The Gatekeeper's input as text, for its prompt. */
export const renderGatekeeperInput = (input: GatekeeperInput): string => {
  const lines: Array<string> = ['<!-- DATA: agreed requirements -->']
  if (input.requirements.length === 0) lines.push('(none)')
  for (const req of input.requirements) {
    lines.push(`${req.n}. ${req.name}`)
  }

  lines.push('<!-- /DATA -->', '', '<!-- DATA: brief Q&A history -->')
  if (input.rounds.length === 0) lines.push('(none)')
  for (const round of input.rounds) {
    if (round.question) lines.push(`Q: ${round.question}`)
    if (round.answer) lines.push(`A: ${round.answer}`)
  }

  lines.push('<!-- /DATA -->', '', '<!-- DATA: gap proposals to rule on -->')
  if (input.gaps.length === 0) lines.push('(none)')
  for (const gap of input.gaps) {
    lines.push(`${gap.n}. [${gap.kind}] ${gap.sentence}`)
    lines.push(`   Feature: ${gap.feature}`)
    lines.push(`   Why: ${gap.why}`)
  }
  lines.push('<!-- /DATA -->')

  return lines.join('\n')
}
