import { Schema } from 'effect'
import type { Role } from '../role.js'
import type { Dictionary } from '../dictionary.js'
import { testRules, renderRules } from '../rules.js'

// ---------------------------------------------------------------------------
// CriticInput
// ---------------------------------------------------------------------------

/** One requirement as the Critic sees it: its sequence number, name, and placement. */
export interface CriticRequirement {
  /** Sequence number within the brief, 1-based. */
  readonly n: number
  /** Plain-text name of the requirement. */
  readonly name: string
  /** Where in the hierarchy this requirement belongs. */
  readonly placement: {
    readonly feature: string
    readonly existing: boolean
    readonly reason: string
  }
}

/**
 * What the Critic is given.
 *
 * The Critic reads the agreed requirements, the dictionary of the area, and
 * the project's boundaries. It is never given the implementation.
 */
export interface CriticInput {
  /** The agreed requirements, with their placement. */
  readonly requirements: ReadonlyArray<CriticRequirement>
  /** The dictionary: what the product does, feature by feature. */
  readonly dictionary: Dictionary
  /** The executor boundary names the project has. */
  readonly boundaries: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/** The kinds of business situation the Critic names. */
export type GapKind =
  | 'invalid-input'
  | 'not-allowed'
  | 'rule-refused'
  | 'two-users-at-once'
  | 'failure-halfway'
  | 'empty-state'
  | 'limit-reached'
  | 'other'

const GAP_KINDS: ReadonlyArray<GapKind> = [
  'invalid-input',
  'not-allowed',
  'rule-refused',
  'two-users-at-once',
  'failure-halfway',
  'empty-state',
  'limit-reached',
  'other'
]

/**
 * One missing business situation the Critic proposes.
 */
export const CriticGap = Schema.Struct({
  /** One sentence: a business person would say this. */
  sentence: Schema.String,
  /** The kind of business situation this is. */
  kind: Schema.Union([
    Schema.Literal('invalid-input'),
    Schema.Literal('not-allowed'),
    Schema.Literal('rule-refused'),
    Schema.Literal('two-users-at-once'),
    Schema.Literal('failure-halfway'),
    Schema.Literal('empty-state'),
    Schema.Literal('limit-reached'),
    Schema.Literal('other')
  ]),
  /** The feature this gap belongs to (from the dictionary or the agreed placements). */
  feature: Schema.String,
  /** Why this gap matters to the business. */
  why: Schema.String
})
export type CriticGap = typeof CriticGap.Type

/**
 * A requirement that is really a unit test in disguise.
 */
export const DisguisedUnitTest = Schema.Struct({
  /** The 1-based number of the requirement in the brief. */
  requirementNumber: Schema.Number,
  /** Why this is a unit test, not a business claim. */
  why: Schema.String
})
export type DisguisedUnitTest = typeof DisguisedUnitTest.Type

/**
 * A boundary that was stubbed instead of driven end-to-end.
 */
export const StubbedBoundary = Schema.Struct({
  /** The boundary name (executor tag). */
  boundary: Schema.String,
  /** Why stubbing this boundary weakens the claim. */
  why: Schema.String
})
export type StubbedBoundary = typeof StubbedBoundary.Type

/**
 * The full output the Critic returns.
 */
export const CriticOutput = Schema.Struct({
  /** Business situations not yet claimed. */
  missingClaims: Schema.Array(CriticGap),
  /** Requirements that are really unit tests in disguise. */
  unitTestsInDisguise: Schema.Array(DisguisedUnitTest),
  /** Boundaries that got stubbed instead of driven. */
  stubbedBoundaries: Schema.Array(StubbedBoundary)
})
export type CriticOutput = typeof CriticOutput.Type

// ---------------------------------------------------------------------------
// critic — the Role
// ---------------------------------------------------------------------------

/**
 * The Critic role.
 *
 * Given the agreed requirements and the dictionary, the Critic names the
 * business situations not yet claimed — missing happy paths, unhappy paths,
 * and edge cases. It also flags requirements that are really unit tests and
 * boundaries that were stubbed. It never writes anything.
 */
export const critic: Role<CriticInput, CriticOutput> = {
  name: 'critic',
  kind: 'judgment',

  instructions: `You are the Critic for a software project.

The user has agreed a list of requirements. Your job is to find the business
situations that are not yet claimed — the gaps in the goalposts.

Specifically, propose:
1. **Missing claims**: business situations not covered by the agreed requirements.
   Each is one sentence a business person would say. Each has a kind (choose
   the one that fits): invalid-input, not-allowed, rule-refused, two-users-at-once,
   failure-halfway, empty-state, limit-reached, or other.
   Name the feature it belongs to (from the dictionary or the agreed placements).
   Say why it matters to the business.

2. **Unit tests in disguise**: requirements in the brief that test internal
   mechanics, not a business outcome. Name the requirement by its sequence number
   and say why it is a unit test.

3. **Stubbed boundaries**: boundaries that are described as driven end-to-end but
   are actually stubbed. Name the boundary and say why stubbing weakens the claim.

Rules:
- Each missing claim is one sentence only.
- Each sentence is unique.
- Every feature you name exists in the dictionary or was placed by the agreed requirements.
- You change nothing. You propose; the user agrees.

${renderRules(testRules)}

Respond with valid JSON matching the CriticOutput schema:
{
  "missingClaims": [
    {
      "sentence": "<one sentence>",
      "kind": "<kind>",
      "feature": "<feature name>",
      "why": "<why it matters>"
    }
  ],
  "unitTestsInDisguise": [
    { "requirementNumber": <n>, "why": "<why>" }
  ],
  "stubbedBoundaries": [
    { "boundary": "<name>", "why": "<why>" }
  ]
}`,

  schema: CriticOutput,

  gate: (output: CriticOutput, input: CriticInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // Collect all feature names from the dictionary.
    const dictionaryFeatures = new Set(input.dictionary.features.map((f) => f.name))

    // Collect all feature names from the agreed placements.
    const placementFeatures = new Set(input.requirements.map((r) => r.placement.feature))

    // All known features: union of dictionary and placements.
    const knownFeatures = new Set([...dictionaryFeatures, ...placementFeatures])

    // Collect all requirement numbers, for unit-test disguise validation.
    const requirementNumbers = new Set(input.requirements.map((r) => r.n))

    // Check missing claims.
    const sentences = new Set<string>()
    for (const gap of output.missingClaims) {
      // An empty sentence is refused.
      if (!gap.sentence.trim()) {
        reasons.push('A missing claim has an empty sentence.')
        continue
      }

      // A kind outside the allowed list is refused.
      if (!GAP_KINDS.includes(gap.kind as GapKind)) {
        reasons.push(
          `Missing claim "${gap.sentence}" has an invalid kind "${gap.kind}". Allowed: ${GAP_KINDS.join(', ')}.`
        )
      }

      // A feature not in the dictionary and not among the placements is refused.
      if (!knownFeatures.has(gap.feature)) {
        reasons.push(
          `Missing claim "${gap.sentence}" names feature "${gap.feature}" which is not in the dictionary or among the agreed placements.`
        )
      }

      // Two gaps with the same sentence are refused.
      if (sentences.has(gap.sentence)) {
        reasons.push(`Two missing claims share the same sentence: "${gap.sentence}".`)
      }
      sentences.add(gap.sentence)
    }

    // Check unit tests in disguise.
    for (const disguised of output.unitTestsInDisguise) {
      if (!requirementNumbers.has(disguised.requirementNumber)) {
        reasons.push(
          `A unit test in disguise names requirement number ${disguised.requirementNumber} which does not exist in the brief.`
        )
      }
    }

    return reasons
  }
}
