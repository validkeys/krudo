import { Schema } from 'effect'
import type { Role } from '../role.js'
import type { DictionaryClaim } from '../dictionary.js'

// ---------------------------------------------------------------------------
// VerifierInput
// ---------------------------------------------------------------------------

/**
 * One proposed requirement to check against existing claims.
 */
export interface VerifierRequirement {
  /** The requirement's plain-text name. */
  readonly name: string
  /** The fulfilled or constrained outcome. */
  readonly outcome: string
  /** The claim ids (dot-path or code) the Analyst said cover part of this. */
  readonly covers: ReadonlyArray<string>
}

/**
 * What the Verifier is given for one feature's worth of work.
 *
 * The Verifier receives all proposed requirements that overlap with claims in
 * one feature, plus the existing claims in that feature. It runs once per
 * feature so the model has the full picture of what the feature already does.
 */
export interface VerifierInput {
  /** The feature name, as the dictionary gives it. */
  readonly feature: string
  /** The proposed requirements to check. */
  readonly requirements: ReadonlyArray<VerifierRequirement>
  /** The existing claims in this feature, from the dictionary. */
  readonly existingClaims: ReadonlyArray<DictionaryClaim>
  /** The brief text, for context. */
  readonly briefText: string
}

// ---------------------------------------------------------------------------
// VerifierOutput schema
// ---------------------------------------------------------------------------

/**
 * The Verifier's verdict on one proposed requirement.
 *
 * - `covered`: an existing claim already fully satisfies this requirement.
 *   Ask the user whether that is enough.
 * - `partial`: existing claims cover part of it but not all. Ask what the gap is.
 * - `unrelated`: the overlap is coincidental; the requirement is genuinely new.
 *   Let it through without asking.
 */
export const VerifierVerdict = Schema.Union([
  Schema.Literal('covered'),
  Schema.Literal('partial'),
  Schema.Literal('unrelated')
])
export type VerifierVerdict = typeof VerifierVerdict.Type

/**
 * The Verifier's finding for one proposed requirement.
 */
export const VerifierFinding = Schema.Struct({
  /** The requirement name, copied exactly from the input. */
  requirementName: Schema.NonEmptyString,
  /** The verdict. */
  verdict: VerifierVerdict,
  /**
   * The existing claim ids (dot-path or code) that cover or partially cover
   * this requirement. Required when verdict is 'covered' or 'partial'.
   * Empty for 'unrelated'.
   */
  matchingClaims: Schema.Array(Schema.String),
  /**
   * One sentence explaining the verdict: why this claim covers it, what part
   * is missing, or why the overlap is coincidental.
   */
  reason: Schema.NonEmptyString
})
export type VerifierFinding = typeof VerifierFinding.Type

/**
 * The full output: one finding per proposed requirement.
 */
export const VerifierOutput = Schema.Struct({
  findings: Schema.Array(VerifierFinding)
})
export type VerifierOutput = typeof VerifierOutput.Type

// ---------------------------------------------------------------------------
// renderVerifierInput
// ---------------------------------------------------------------------------

/**
 * Renders the Verifier's input as text for the prompt.
 */
export const renderVerifierInput = (input: VerifierInput): string => {
  const lines: Array<string> = [
    '<!-- DATA: brief -->',
    input.briefText,
    '<!-- /DATA -->',
    '',
    `<!-- DATA: feature under review: ${input.feature} -->`,
    'Existing claims in this feature:',
    ...input.existingClaims.map((c) => {
      const id = c.code ?? c.id
      const boundaries = c.boundaries.length > 0 ? ` [${c.boundaries.join(', ')}]` : ''
      const outcome = c.outcome ? ` — ${c.outcome}` : ''
      return `  ${id}: ${c.name}${outcome}${boundaries}`
    }),
    '<!-- /DATA -->',
    '',
    '<!-- DATA: proposed requirements to check -->',
    ...input.requirements.map((r, i) => {
      const covers = r.covers.length > 0 ? ` (Analyst flagged overlap with: ${r.covers.join(', ')})` : ''
      return `  ${i + 1}. ${r.name} — ${r.outcome}${covers}`
    }),
    '<!-- /DATA -->'
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// verifier — the Role
// ---------------------------------------------------------------------------

/**
 * The Verifier role.
 *
 * Given a set of proposed requirements and the existing claims in the same
 * feature, the Verifier judges whether each proposed requirement is already
 * covered, partially covered, or genuinely new. It runs once per feature,
 * batching all overlapping requirements for that feature into one judgment.
 */
export const verifier: Role<VerifierInput, VerifierOutput> = {
  name: 'verifier',
  kind: 'judgment',

  instructions: `You are the Verifier for a software project using krudo.

A brief arrived. The Analyst proposed some requirements. Some of them overlap
with claims the product already has in the same feature. Your job is to judge
each proposed requirement against the existing claims and say whether it is
already covered, partially covered, or genuinely new.

You are given:
1. The brief text — what the user asked for
2. The existing claims in the feature — what the product already does
3. The proposed requirements — what the Analyst wants to add

For each proposed requirement, give one of three verdicts:

**covered** — An existing claim already fully satisfies this requirement.
The existing claim checks the same business outcome, at the same or broader
scope, with the same constraints. The user should be asked whether the
existing claim is enough for them.

**partial** — Existing claims cover some of this, but not all. There is a
real gap: the existing claims do not cover a constraint, a boundary, an edge
case, or a scope the proposed requirement adds. The user should be asked what
the specific gap is.

**unrelated** — The overlap is coincidental. The proposed requirement is about
a genuinely different situation. Let it through without asking the user.

Rules:
- Judge the business intent, not the wording. Two differently-worded claims
  about the same business outcome are covered. A claim that sounds similar but
  tests a different boundary or outcome is unrelated.
- When in doubt between covered and partial, prefer partial — it is safer to
  ask the user what is missing than to silently drop a requirement.
- When in doubt between partial and unrelated, prefer unrelated — do not burden
  the user with questions about genuinely new work.
- matchingClaims must list the specific existing claim ids that cover or
  partially cover the requirement. Leave it empty for unrelated.
- reason must be one sentence explaining the verdict concretely.

Respond with valid JSON:
{
  "findings": [
    {
      "requirementName": "<copied exactly from input>",
      "verdict": "covered" | "partial" | "unrelated",
      "matchingClaims": ["<claim id or code>"],
      "reason": "<one sentence>"
    }
  ]
}`,

  schema: VerifierOutput,

  gate: (output: VerifierOutput, input: VerifierInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // Every proposed requirement must have a finding.
    const foundNames = new Set(output.findings.map((f) => f.requirementName))
    for (const req of input.requirements) {
      if (!foundNames.has(req.name)) {
        reasons.push(`No finding for requirement "${req.name}".`)
      }
    }

    // Collect valid existing claim ids for cross-checking.
    const validIds = new Set<string>()
    for (const c of input.existingClaims) {
      validIds.add(c.id)
      if (c.code) validIds.add(c.code)
    }

    for (const finding of output.findings) {
      // covered and partial must name at least one matching claim.
      if ((finding.verdict === 'covered' || finding.verdict === 'partial') && finding.matchingClaims.length === 0) {
        reasons.push(
          `Finding for "${finding.requirementName}" has verdict "${finding.verdict}" but names no matching claims.`
        )
      }

      // unrelated must have no matching claims.
      if (finding.verdict === 'unrelated' && finding.matchingClaims.length > 0) {
        reasons.push(
          `Finding for "${finding.requirementName}" has verdict "unrelated" but names matching claims — use "partial" or "covered" instead.`
        )
      }

      // Matching claims must exist in the input.
      for (const id of finding.matchingClaims) {
        if (!validIds.has(id)) {
          reasons.push(
            `Finding for "${finding.requirementName}" names matching claim "${id}" which is not in the existing claims for feature "${input.feature}".`
          )
        }
      }
    }

    return reasons
  }
}
