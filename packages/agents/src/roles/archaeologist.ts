import { Schema } from 'effect'
import type { Role } from '../role.js'
import type { Dictionary } from '../dictionary.js'

// ---------------------------------------------------------------------------
// ArchaeologistInput
// ---------------------------------------------------------------------------

/**
 * What the Archaeologist is given.
 *
 * The Archaeologist reads the focused source files directly — it starts from
 * code, not from a brief. It also receives the dictionary (what is already
 * claimed) and the existing given names, so it does not duplicate them.
 */
export interface ArchaeologistInput {
  /** The dictionary: what the product already claims, feature by feature. */
  readonly dictionary: Dictionary
  /** The names of the givens the project already has. */
  readonly existingGivens: ReadonlyArray<string>
  /**
   * A map of the whole source tree: file paths, exports, and routes.
   * Up to 30,000 characters unless the config sizes or disables it.
   */
  readonly codeDigest: string
  /**
   * The full text of the specific files being analysed, each with its path.
   * These are the files the user nominated (via --files) or that were chosen
   * automatically. The Archaeologist draws its requirements from these.
   */
  readonly focusedFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>
  /**
   * Optional hint text: extra context the user supplied at the command line,
   * such as the feature name or a description of the area.
   */
  readonly hint: string
}

// ---------------------------------------------------------------------------
// Output schemas (re-use the Analyst's shape exactly)
// ---------------------------------------------------------------------------

/** The placement of one requirement. */
export const ArchaeologistPlacement = Schema.Struct({
  /**
   * A feature the dictionary lists, copied exactly, or, with `existing` false,
   * a feature the product does not have yet.
   */
  feature: Schema.String,
  /** Whether the dictionary lists the feature. */
  existing: Schema.Boolean,
  /** Why this placement was chosen. */
  reason: Schema.NonEmptyString,
  /** The parent system's name, when known. */
  system: Schema.optional(Schema.String),
  /** The parent domain's name, when known. */
  domain: Schema.optional(Schema.String)
})

/** One requirement extracted from the existing code. */
export const ArchaeologistRequirement = Schema.Struct({
  /** Plain-text name. A sentence a business person would say. */
  name: Schema.NonEmptyString,
  /** The fulfilled or constrained outcome. */
  outcome: Schema.NonEmptyString,
  /** The names of the givens this requirement uses. */
  givens: Schema.Array(Schema.String),
  /** Where in the hierarchy this requirement belongs. */
  placement: ArchaeologistPlacement,
  /**
   * Whether the behaviour already exists end-to-end (`'existing'`) or the code
   * declares a seam that is not yet wired to a working endpoint or UI
   * (`'new'`). Use `'new'` when the source file contains a stub, an
   * unimplemented route, or a missing UI control — code that is present but
   * not reachable by a real user today.
   */
  behaviour: Schema.Union([Schema.Literal('existing'), Schema.Literal('new')]),
  /** The claim ids that already cover part of this requirement. */
  covers: Schema.Array(Schema.String)
})
export type ArchaeologistRequirement = typeof ArchaeologistRequirement.Type

/** The full output the Archaeologist returns. */
export const ArchaeologistOutput = Schema.Struct({
  /** The requirements extracted from the focused files. */
  requirements: Schema.Array(ArchaeologistRequirement),
  /**
   * The claim ids (dot-path or code) in the dictionary that already fully
   * cover part of this code's scope and should not be re-claimed.
   */
  overlapping: Schema.Array(Schema.String)
})
export type ArchaeologistOutput = typeof ArchaeologistOutput.Type

// ---------------------------------------------------------------------------
// renderArchaeologistInput
// ---------------------------------------------------------------------------

/**
 * Renders the focused files as a data block for the prompt.
 * The code digest is passed via the standard context layers; this renders
 * only the focused file content that the Archaeologist reads directly.
 */
export const renderArchaeologistInput = (input: ArchaeologistInput): string => {
  const lines: Array<string> = []

  if (input.hint.trim()) {
    lines.push('<!-- DATA: hint from the user -->', input.hint.trim(), '<!-- /DATA -->', '')
  }

  for (const file of input.focusedFiles) {
    lines.push(`<!-- DATA: source file ${file.path} -->`, file.text, '<!-- /DATA -->', '')
  }

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// archaeologist — the Role
// ---------------------------------------------------------------------------

/**
 * The Archaeologist role.
 *
 * Given source files, the Archaeologist extracts requirements that describe
 * what the code does in business terms. It sets `behaviour: 'existing'` for
 * features that are fully wired end-to-end, and `behaviour: 'new'` for seams
 * that are declared in code but not yet reachable by a real user (stubs,
 * missing routes, absent UI controls).
 * It never writes to a file; it only proposes.
 */
export const archaeologist: Role<ArchaeologistInput, ArchaeologistOutput> = {
  name: 'archaeologist',
  kind: 'judgment',

  instructions: `You are the Archaeologist for a software project using krudo.

Existing source files have arrived. The user wants to retroactively capture
what this code does as requirements, so that krudo can write tests for it.

Your job is to work the way a senior engineer would if asked to explain what a
piece of code does: read the files, understand the system, then translate what
you find into business requirements a non-technical person would recognise.

## How to approach the files

Work through the files in this order:

1. **Orient yourself.** Read the entrypoint or the most central file first.
   Ask: what problem does this code solve? What is the user-facing surface?

2. **Trace the dependencies.** Follow imports outward. For each file, ask:
   what does this export, and what does the entrypoint use it for?

3. **Map the behaviour.** For each exported function, route, or service,
   identify the user-visible outcome it produces. Ignore internal helpers
   that are not observable from outside.

4. **Find the edges.** Look for validation, error handling, and rejection
   paths. Each distinct failure mode is its own requirement.

5. **Write requirements.** Only after understanding the full picture, translate
   what you found into the requirement list.

## Rules for requirements

- A claim is a sentence a business person would say:
  "A shopper sees a subtotal before paying" — not "withTotal() computes tax".
- Describe the visible outcome, not the implementation.
- One claim per distinct business outcome. Do not merge two different outcomes.
- Every unhappy path is its own requirement.
- Set behaviour to "existing" when the feature is fully wired end-to-end:
  the route exists, the handler runs, and a real user can reach it today.
- Set behaviour to "new" when the code declares a seam that is not yet
  reachable: a stub method that throws, a route that answers 404, a UI
  control that is absent from every page. Code that is present but not
  usable counts as "new".
- Do not propose a requirement for behaviour already in the dictionary.
  Put those claim ids in "overlapping" instead.
- "placement.feature" is a feature the dictionary lists, copied exactly.
  Set "placement.existing" to false only when no dictionary feature covers
  this area and the code belongs in a genuinely new feature. Give the reason.
- "system" and "domain" come from the dictionary's parent names. Never put
  a code there. Leave them out when the dictionary gives none.
- "covers" lists claim ids that partially cover this requirement. Leave it
  empty when there is no overlap.
- "givens" names the test setup preconditions. Use names already in the
  project when they fit; otherwise name what is needed in plain English.

Respond with valid JSON:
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
      "behaviour": "existing|new",
      "covers": ["<claim id or code>"]
    }
  ],
  "overlapping": ["<claim id or code>"]
}`,

  schema: ArchaeologistOutput,

  gate: (output: ArchaeologistOutput, input: ArchaeologistInput): ReadonlyArray<string> => {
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

    // Check for duplicate requirement names.
    const names = new Set<string>()
    for (const req of output.requirements) {
      if (!req.name.trim()) {
        reasons.push('A requirement has an empty name.')
        continue
      }
      if (names.has(req.name)) {
        reasons.push(`Two requirements share the name "${req.name}".`)
      }
      names.add(req.name)

      // All behaviour must be 'existing' or 'new'.
      if (req.behaviour !== 'existing' && req.behaviour !== 'new') {
        reasons.push(
          `Requirement "${req.name}" has behaviour "${req.behaviour}". Use "existing" for fully-wired features and "new" for declared-but-unbuilt seams.`
        )
      }

      // A placement said to exist and not in the dictionary.
      if (req.placement.existing && !dictionaryFeatures.has(req.placement.feature)) {
        const listed = [...dictionaryFeatures]
        const available =
          listed.length > 0
            ? ` The features the dictionary lists: ${listed.join(', ')}.`
            : ' The dictionary lists no features.'
        reasons.push(
          `Requirement "${req.name}" is placed in feature "${req.placement.feature}" which is said to exist but is not in the dictionary.${available} Copy one exactly, or set existing to false for a genuinely new feature.`
        )
      }

      // A feature the dictionary lists, said to be new.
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

    // overlapping must only reference known claims.
    for (const id of output.overlapping) {
      if (!dictionaryClaims.has(id)) {
        reasons.push(`overlapping references "${id}" which is not in the dictionary.`)
      }
    }

    return reasons
  }
}
