import { Schema } from 'effect'
import type { Role } from '../role.js'
import type { Dictionary } from '../dictionary.js'
import { testRules, renderRules } from '../rules.js'

// ---------------------------------------------------------------------------
// CriticInput
// ---------------------------------------------------------------------------

/** One requirement as the Critic sees it: its sequence number, name, and placement. */
export interface CriticRequirement {
  /**
   * The number of the requirement in scope, 1-based: its number in a brief,
   * or its order among the claims of a feature or of the product.
   */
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
 * The Critic reads the requirements in scope (the claims of a feature or of
 * the whole product, or a brief's requirements), the dictionary of the
 * product, and the project's boundaries. It is never given the implementation.
 */
export interface CriticInput {
  /** The requirements in scope, agreed or not, with their placement. */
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
 * The kind of a gap as krudo names it. A word outside the eight reads as
 * "other": an invented category must not cost the gaps themselves.
 */
export const kindOf = (kind: string): GapKind => (GAP_KINDS.includes(kind as GapKind) ? (kind as GapKind) : 'other')

/**
 * One missing business situation the Critic proposes.
 */
export const CriticGap = Schema.Struct({
  /** One sentence: a business person would say this. */
  sentence: Schema.String,
  /**
   * The kind of business situation this is: one of the eight a kindOf accepts,
   * or any other word the model wrote. Read it through kindOf, which files an
   * invented category under "other" rather than costing the gaps themselves.
   */
  kind: Schema.String,
  /**
   * The feature this gap belongs to: one of the dictionary, one the
   * requirements placed, or, with `newFeature`, one the product does not have yet.
   */
  feature: Schema.String,
  /** Why this gap matters to the business. */
  why: Schema.String,
  /**
   * True when no feature of the dictionary covers this gap's area, so it
   * belongs in a feature the product does not have yet. `why` then says what
   * that area is.
   */
  newFeature: Schema.optional(Schema.Boolean)
})
export type CriticGap = typeof CriticGap.Type

/**
 * A requirement that is really a unit test in disguise.
 */
export const DisguisedUnitTest = Schema.Struct({
  /**
   * The 1-based number of the requirement in scope. A model sometimes writes
   * the number as a string, which reads the same, so both are accepted.
   */
  requirementNumber: Schema.Union([Schema.Number, Schema.NumberFromString]),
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

/**
 * The disguised unit tests whose requirement is in scope.
 *
 * A model sometimes fills this list with an entry that names no requirement.
 * Such an entry says nothing, so it is dropped here rather than refusing an
 * answer whose gaps are good.
 */
/**
 * The Critic's input as text, for its prompt. A role must see what its gate
 * checks: without the numbered requirements in scope, a model names numbers
 * it cannot know.
 *
 * The dictionary is not repeated here; the context already carries it.
 */
export const renderCriticInput = (input: CriticInput): string => {
  const lines: Array<string> = [
    '<!-- DATA: requirements in scope -->',
    ...input.requirements.map(
      (r) =>
        `${r.n}. ${r.name} (feature: ${r.placement.feature}, ${r.placement.existing ? 'a feature the product has' : 'a new feature'})`
    )
  ]
  if (input.requirements.length === 0) lines.push('(none)')
  lines.push(
    '<!-- /DATA -->',
    '',
    '<!-- DATA: boundaries -->',
    input.boundaries.join(', ') || '(none)',
    '<!-- /DATA -->'
  )
  return lines.join('\n')
}

export const disguisedTestsInScope = (output: CriticOutput, input: CriticInput): ReadonlyArray<DisguisedUnitTest> =>
  output.unitTestsInDisguise.filter((unit) => input.requirements.some((r) => r.n === unit.requirementNumber))

// ---------------------------------------------------------------------------
// critic — the Role
// ---------------------------------------------------------------------------

/**
 * The Critic role.
 *
 * Given the requirements in scope and the dictionary, the Critic names the
 * business situations not yet claimed — missing happy paths, unhappy paths,
 * and edge cases. It also flags requirements that are really unit tests and
 * boundaries that were stubbed. It never writes anything.
 */
export const critic: Role<CriticInput, CriticOutput> = {
  name: 'critic',
  kind: 'judgment',

  instructions: `You are the Critic for a software project.

You are given the requirements in scope, agreed or not: the requirements of a
brief, the claims of one feature, or every claim of the product. With them come
the dictionary and the boundaries. Your job is to find the business situations
that are not yet claimed — the gaps in the goalposts.

Specifically, propose:
1. **Missing claims**: business situations not covered by the requirements in scope.
    Each is one sentence a business person would say. Each has a kind (choose
    the one that fits): invalid-input, not-allowed, rule-refused, two-users-at-once,
    failure-halfway, empty-state, limit-reached, or other.
    Name the feature it belongs to: one of the dictionary, or one the requirements
    placed. Set newFeature to true only when no feature covers its area, so the
    gap belongs in a feature the product does not have yet, and say in why what
    that area is. Say why it matters to the business.

2. **Unit tests in disguise**: requirements in scope that test internal
    mechanics, not a business outcome. Name the requirement by its sequence number
    and say why it is a unit test.
    Give an empty list when there is none: never name a requirement that is not in scope.

3. **Stubbed boundaries**: boundaries that are described as driven end-to-end but
   are actually stubbed. Name the boundary and say why stubbing weakens the claim.

Rules:
- Each missing claim is one sentence only.
- Each sentence is unique.
- Every feature you name is in the dictionary, was placed by the requirements, or is a new feature (newFeature: true).
- You change nothing. You propose; the user agrees.

${renderRules(testRules)}

Respond with valid JSON matching the CriticOutput schema:
{
  "missingClaims": [
    {
      "sentence": "<one sentence>",
      "kind": "<kind>",
      "feature": "<feature name>",
      "why": "<why it matters>",
      "newFeature": <true only when no feature covers its area>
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

    // Collect all feature names from the placements.
    const placementFeatures = new Set(input.requirements.map((r) => r.placement.feature))

    // All known features: union of dictionary and placements.
    const knownFeatures = new Set([...dictionaryFeatures, ...placementFeatures])

    // Check missing claims.
    const sentences = new Set<string>()
    for (const gap of output.missingClaims) {
      // An empty sentence is refused.
      if (!gap.sentence.trim()) {
        reasons.push('A missing claim has an empty sentence.')
        continue
      }

      // A kind outside the list is not refused: kindOf files it under "other".

      // A feature not in the dictionary and not among the placements is refused,
      // unless the gap says the product has no such feature yet.
      if (!knownFeatures.has(gap.feature) && gap.newFeature !== true) {
        reasons.push(
          `Missing claim "${gap.sentence}" names feature "${gap.feature}" which is not in the dictionary or among the placements. Set newFeature to true when the product has no feature that covers it.`
        )
      }

      // A gap that calls a feature new, when the dictionary has it, contradicts itself.
      if (dictionaryFeatures.has(gap.feature) && gap.newFeature === true) {
        reasons.push(`Missing claim "${gap.sentence}" calls feature "${gap.feature}" new, but the dictionary has it.`)
      }

      // Two gaps with the same sentence are refused.
      if (sentences.has(gap.sentence)) {
        reasons.push(`Two missing claims share the same sentence: "${gap.sentence}".`)
      }
      sentences.add(gap.sentence)
    }

    // A disguised unit test that names no requirement in scope is not refused:
    // it says nothing, and refusing it would lose the gaps. Callers drop it,
    // with disguisedTestsInScope.

    return reasons
  }
}
