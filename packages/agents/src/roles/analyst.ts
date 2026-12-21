import { Schema } from 'effect'
import type { Role } from '../role.js'
import type { Dictionary } from '../dictionary.js'

// ---------------------------------------------------------------------------
// AnalystInput
// ---------------------------------------------------------------------------

/**
 * What the Analyst is given.
 *
 * The Analyst reads the brief text, the dictionary of what the product already
 * does, the existing given names, a map of the code, and the rounds of
 * conversation so far.
 */
export interface AnalystInput {
  /** The dictionary: what the product does, feature by feature. */
  readonly dictionary: Dictionary
  /** The names of the givens the project already has. */
  readonly existingGivens: ReadonlyArray<string>
  /**
   * A map of the code: every source file of the krudo root, in any folder and
   * any language, with what each file exports and the first line of the doc
   * comment above each export, and the routes, pages and commands a file
   * declares outright. Its last line says how many files it leaves out. Up to
   * thirty thousand characters, unless `krudo.config.ts` sizes it with
   * `codeMap.maxChars` or turns it off with `codeMap: false`.
   */
  readonly codeDigest: string
  /** The rounds of conversation so far: each a question the analyst asked and the user's answer. */
  readonly rounds: ReadonlyArray<{ readonly question: string; readonly answer: string }>
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/**
 * The placement of one requirement: where in the hierarchy it belongs.
 */
export const AnalystPlacement = Schema.Struct({
  /**
   * A feature the dictionary lists, copied exactly, or, with `existing` false,
   * a feature the product does not have yet.
   */
  feature: Schema.String,
  /**
   * Whether the dictionary lists the feature. False only when no feature of
   * the dictionary covers the requirement's area.
   */
  existing: Schema.Boolean,
  /** Why this placement was chosen. */
  reason: Schema.NonEmptyString,
  /** The parent system's name, when known. */
  system: Schema.optional(Schema.String),
  /** The parent domain's name, when known. */
  domain: Schema.optional(Schema.String)
})

/**
 * One requirement the Analyst proposes.
 */
export const AnalystRequirement = Schema.Struct({
  /** Plain-text name. A sentence a business person would say. */
  name: Schema.NonEmptyString,
  /** The fulfilled or constrained outcome. */
  outcome: Schema.NonEmptyString,
  /** The names of the givens this requirement uses. */
  givens: Schema.Array(Schema.String),
  /** Where in the hierarchy this requirement belongs. */
  placement: AnalystPlacement,
  /**
   * Whether the product already does this.
   * `'existing'` = already in the product; `'new'` = not yet.
   */
  behaviour: Schema.Union([Schema.Literal('existing'), Schema.Literal('new')]),
  /** The claim ids that already cover part of this requirement. */
  covers: Schema.Array(Schema.String)
})
export type AnalystRequirement = typeof AnalystRequirement.Type

/**
 * One choice a question offers. The user answers with the label, or in their
 * own words.
 */
export const QuestionOption = Schema.Struct({
  /** The choice, one line, as a business person would read it aloud. */
  label: Schema.NonEmptyString,
  /** What this choice implies, when it is not obvious. */
  description: Schema.optional(Schema.String)
})
export type QuestionOption = typeof QuestionOption.Type

/**
 * One open question the Analyst raises when it cannot place or define a
 * requirement without more information.
 */
export const AnalystQuestion = Schema.Struct({
  /** Stable id within the output, e.g. `'q1'`. */
  id: Schema.NonEmptyString,
  /** The question text. */
  text: Schema.NonEmptyString,
  /** Why the Analyst raised this question. */
  why: Schema.NonEmptyString,
  /**
   * The choices offered, two to four, each concrete enough to answer with a
   * word. Left out when the question is truly open.
   */
  options: Schema.optional(Schema.Array(QuestionOption)),
  /** The label of the choice krudo recommends, when it can pick one. */
  recommended: Schema.optional(Schema.String)
})
export type AnalystQuestion = typeof AnalystQuestion.Type

/**
 * The full output the Analyst returns.
 */
export const AnalystOutput = Schema.Struct({
  /** The requirements the Analyst proposes. */
  requirements: Schema.Array(AnalystRequirement),
  /** Questions the Analyst cannot answer from the brief and the dictionary alone. */
  openQuestions: Schema.Array(AnalystQuestion),
  /**
   * The claim ids (dot-path or code) in the dictionary that already cover part
   * of this brief's scope.
   */
  overlapping: Schema.Array(Schema.String)
})
export type AnalystOutput = typeof AnalystOutput.Type

// ---------------------------------------------------------------------------
// analyst — the Role
// ---------------------------------------------------------------------------

/**
 * The Analyst role.
 *
 * Given a brief, the dictionary, and a map of the code, the Analyst proposes
 * requirements, raises open questions, and identifies the claims that already
 * overlap. It never writes to a file.
 */
export const analyst: Role<AnalystInput, AnalystOutput> = {
  name: 'analyst',
  kind: 'judgment',

  instructions: `You are the Analyst for a software project.

A brief has arrived. Your job is to turn it into requirements, open questions,
and a placement — a proposal for the user to review round by round.

Rules:
- A claim is a sentence a business person would say (e.g., "A shopper can remove an item from the cart").
- An unhappy path is its own claim.
- "behaviour" says whether the product already does each thing: "existing" or "new".
  Give the reason: what in the codebase or dictionary tells you so.
- "placement.feature" is a feature the dictionary lists, copied exactly.
  Set "placement.existing" to false only when no feature of the dictionary
  covers the requirement's area, so it belongs in a feature the product does
  not have yet, and say in the reason what that area is. Never invent a
  feature name, and never copy the look of a claim code into one.
- "system" and "domain" are the names the dictionary gives for the feature's parents.
  Leave them out when it gives none. Never put a code there.
- Name the claims in the dictionary that already cover part of this brief.
- Ask what you cannot know from the brief and the dictionary alone. Offer two to
  four concrete options with each question, one of them your recommendation
  (its label in "recommended"), each option one line a business person would
  read aloud. A question that is truly open may have no options.
- Ask at most one question per round: the one whose answer most shapes the
  requirements. The user answers it, and the next round asks the next. The
  interview is a conversation, not a form.
- When a round's answer ends with [selected option: "<label>"], that answer
  is a direct selection of one of the options you offered. Treat it as fully
  resolved — do not rephrase or re-ask that question. Move on to the next
  open question, or write requirements if none remain.
- When a requirement needs something the codebase does not have, say so as a question.
- You change nothing. You propose; the user agrees.

Respond with valid JSON matching the AnalystOutput schema:
{
  "requirements": [
    {
      "name": "<sentence>",
      "outcome": "<fulfilled or constrained outcome>",
      "givens": ["<given name>"],
      "placement": {
        "feature": "<feature name>",
        "existing": true|false,
        "reason": "<why>",
        "system": "<system name or omit>",
        "domain": "<domain name or omit>"
      },
      "behaviour": "existing"|"new",
      "covers": ["<claim id or code>"]
    }
  ],
  "openQuestions": [
    {
      "id": "q1",
      "text": "<question>",
      "why": "<why you need to know>",
      "options": [
        { "label": "<choice>", "description": "<what it implies, or omit>" }
      ],
      "recommended": "<the label you recommend>"
    }
  ],
  "overlapping": ["<claim id or code>"]
}`,

  schema: AnalystOutput,

  gate: (output: AnalystOutput, input: AnalystInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // Collect all feature names in the dictionary.
    const dictionaryFeatures = new Set(input.dictionary.features.map((f) => f.name))
    // Collect all claim ids and codes from the dictionary.
    const dictionaryClaims = new Set<string>()
    for (const feature of input.dictionary.features) {
      for (const claim of feature.claims) {
        dictionaryClaims.add(claim.id)
        if (claim.code) dictionaryClaims.add(claim.code)
      }
    }

    // Check requirement names for duplicates.
    const names = new Set<string>()
    for (const req of output.requirements) {
      // A requirement with an empty name is refused.
      if (!req.name.trim()) {
        reasons.push('A requirement has an empty name.')
        continue
      }

      // Two requirements with the same name.
      if (names.has(req.name)) {
        reasons.push(`Two requirements share the name "${req.name}".`)
      }
      names.add(req.name)

      // A placement said to exist and not in the dictionary. The reason names
      // the features available, so the retry can choose one and copy it.
      if (req.placement.existing && !dictionaryFeatures.has(req.placement.feature)) {
        const listed = [...dictionaryFeatures]
        const available =
          listed.length > 0
            ? ` The features the dictionary lists: ${listed.join(', ')}.`
            : ' The dictionary lists no features.'
        reasons.push(
          `Requirement "${req.name}" is placed in feature "${req.placement.feature}" which is said to exist but is not in the dictionary.${available} Copy one exactly, or set existing to false only for a feature the product does not have yet.`
        )
      }

      // A feature the dictionary lists, said to be new. Left to stand, the
      // Author would add a second feature of that name.
      if (!req.placement.existing && dictionaryFeatures.has(req.placement.feature)) {
        reasons.push(
          `Requirement "${req.name}" is placed in feature "${req.placement.feature}" which the dictionary lists, so it exists: set existing to true.`
        )
      }

      // A new placement with no reason.
      if (!req.placement.existing && !req.placement.reason.trim()) {
        reasons.push(`Requirement "${req.name}" has a new placement but no reason.`)
      }

      // A covers list naming an unknown claim.
      for (const cover of req.covers) {
        if (!dictionaryClaims.has(cover)) {
          reasons.push(`Requirement "${req.name}" covers "${cover}" which is not in the dictionary.`)
        }
      }
    }

    // A question with no text.
    for (const q of output.openQuestions) {
      if (!q.text.trim()) {
        reasons.push(`Question "${q.id}" has no text.`)
      }
      // A recommendation must name one of the options the question offers.
      if (q.recommended !== undefined && !(q.options ?? []).some((option) => option.label === q.recommended)) {
        reasons.push(`Question "${q.id}" recommends "${q.recommended}", which is not one of its options.`)
      }
      // An option that repeats itself is refused.
      const labels = (q.options ?? []).map((option) => option.label)
      const seen = new Set<string>()
      for (const label of labels) {
        if (seen.has(label)) {
          reasons.push(`Question "${q.id}" offers "${label}" twice.`)
        }
        seen.add(label)
      }
    }

    return reasons
  }
}
