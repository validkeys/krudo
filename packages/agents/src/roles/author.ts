import { Schema } from 'effect'
import type { Role } from '../role.js'
import { testRules, renderRules } from '../rules.js'

// ---------------------------------------------------------------------------
// AuthorInput
// ---------------------------------------------------------------------------

/** One requirement as the Author sees it: its sequence number, name, outcome, behaviour and placement. */
export interface AuthorRequirement {
  /** Sequence number within the brief, 1-based. */
  readonly n: number
  /** Plain-text name of the requirement. */
  readonly name: string
  /** The fulfilled or constrained outcome. */
  readonly outcome: string
  /** Whether this is new behaviour or behaviour the product already has. */
  readonly behaviour: 'existing' | 'new'
  /** Where in the hierarchy this requirement belongs. */
  readonly placement: {
    readonly feature: string
    readonly existing: boolean
    readonly reason: string
  }
}

/** The patterns the Author is shown to follow. */
export interface AuthorPatterns {
  /** The text of the executor handle files (krudo/executors/*). */
  readonly handles: string | undefined
  /** The text of krudo/env.ts (factories). */
  readonly factories: string | undefined
  /** The text of one claim file, as an example. */
  readonly exampleClaim: string | undefined
  /** The text of krudo.config.ts. */
  readonly config: string | undefined
}

/**
 * What the Author is given.
 *
 * The Author reads the agreed requirements, the project's patterns, and the
 * list of boundaries. It is never given the implementation.
 */
export interface AuthorInput {
  /** The agreed requirements with their placement and behaviour. */
  readonly requirements: ReadonlyArray<AuthorRequirement>
  /**
   * The claim files the Author is allowed to rewrite (empty except after a
   * user-approved change, m9-005).
   */
  readonly rewriteFiles: ReadonlyArray<string>
  /**
   * The 1-based sequence numbers of the requirements the Author is to write.
   * All of them except during a rewrite, when only the changed one.
   */
  readonly requirementNumbers: ReadonlyArray<number>
  /** The executor boundary names the project has. */
  readonly boundaries: ReadonlyArray<string>
  /** The patterns: handles, factories, example claim, config. */
  readonly patterns: AuthorPatterns
  /** The claim files that already exist in the package. */
  readonly existingClaimFiles: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/**
 * One file the Author proposes to create.
 */
export const AuthorFile = Schema.Struct({
  /** Relative path from the package root (must be under krudo/ and end in .ts). */
  path: Schema.String,
  /** The name the constant is exported under. */
  exportName: Schema.String,
  /** Whether this is a feature file, requirement file, or other helper. */
  what: Schema.Union([Schema.Literal('feature'), Schema.Literal('requirement'), Schema.Literal('other')]),
  /**
   * The 1-based sequence number of the requirement this file belongs to.
   * Absent for feature or helper files.
   */
  requirementNumber: Schema.optional(Schema.Union([Schema.Number, Schema.Undefined])),
  /** The full source text of the file. */
  source: Schema.String
})
export type AuthorFile = typeof AuthorFile.Type

/**
 * The full output the Author returns.
 */
export const AuthorOutput = Schema.Struct({
  /** The files the Author proposes to create. */
  files: Schema.Array(AuthorFile),
  /** Notes for the user (observations, caveats, questions). */
  notes: Schema.Array(Schema.String)
})
export type AuthorOutput = typeof AuthorOutput.Type

// ---------------------------------------------------------------------------
// author — the Role
// ---------------------------------------------------------------------------

/**
 * The Author role.
 *
 * Given the agreed requirements and the project's patterns, the Author writes
 * the claims and their executors, following the project's own conventions.
 * It creates files only. It never edits a claim.
 */
export const author: Role<AuthorInput, AuthorOutput> = {
  name: 'author',
  kind: 'routine',

  instructions: `You are the Author for a software project.

The user has agreed the requirements. Your job is to write the claims and their
executors. You follow the project's own patterns exactly — the data model, the
handles, the factories. You never invent data models.

Rules:
- Write one file per requirement (and one for any new feature it needs).
- Every file goes under krudo/.
- Every requirement file must have at least one executor.
- An executor for new behaviour must fail before the feature exists. Its act
  does the real thing; its observe checks the real outcome.
- An executor for existing behaviour must pass now and must not be vacuous.
- Follow the project's own handle, factory and claim conventions exactly.
- Write only what the requirements ask. Do not add extra requirements.

${renderRules(testRules)}

For each file, provide:
- path: relative to the package root, under krudo/, ending in .ts
- exportName: the name exported by const
- what: "feature" for feature files, "requirement" for claim files
- requirementNumber: the 1-based number of the requirement (omit for feature files)
- source: the full text of the file

Respond with valid JSON matching the AuthorOutput schema:
{
  "files": [
    {
      "path": "krudo/SHOP-F.shopping-cart.feature.ts",
      "exportName": "ShoppingCart",
      "what": "feature",
      "source": "<full file source>"
    },
    {
      "path": "krudo/SHOP-R.add-item.ts",
      "exportName": "addItem",
      "what": "requirement",
      "requirementNumber": 1,
      "source": "<full file source>"
    }
  ],
  "notes": ["<any note for the user>"]
}`,

  schema: AuthorOutput,

  gate: (output: AuthorOutput, input: AuthorInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // Check that every required requirement number has a file.
    const filesByRequirement = new Map<number, AuthorFile>()
    for (const file of output.files) {
      if (file.what === 'requirement' && file.requirementNumber !== undefined) {
        filesByRequirement.set(file.requirementNumber, file)
      }
    }
    for (const n of input.requirementNumbers) {
      if (!filesByRequirement.has(n)) {
        reasons.push(`Requirement number ${n} was not given a file of its own.`)
      }
    }

    // A requirement file belongs to the requirements this call was asked to
    // write. A file numbered outside the list writes someone else's
    // requirement, which a batched run must never do.
    for (const file of output.files) {
      if (
        file.what === 'requirement' &&
        file.requirementNumber !== undefined &&
        !input.requirementNumbers.includes(file.requirementNumber)
      ) {
        reasons.push(
          `Requirement file "${file.path}" writes requirement ${file.requirementNumber}, which was not asked for.`
        )
      }
    }

    // Check each file.
    for (const file of output.files) {
      // Path must be under krudo/.
      if (!file.path.startsWith('krudo/')) {
        reasons.push(`File path "${file.path}" is not under krudo/.`)
        continue
      }

      // Path must not climb out.
      if (file.path.includes('..')) {
        reasons.push(`File path "${file.path}" climbs out of krudo/ with "..".`)
        continue
      }

      // Path must end in .ts.
      if (!file.path.endsWith('.ts')) {
        reasons.push(`File path "${file.path}" does not end in .ts.`)
        continue
      }

      // Source must declare the exportName.
      if (!file.source.includes(`export const ${file.exportName}`)) {
        reasons.push(`File "${file.path}" does not declare \`export const ${file.exportName}\`.`)
      }

      // A requirement file must have an executor.
      if (file.what === 'requirement') {
        if (!file.source.includes('executor(')) {
          reasons.push(`Requirement file "${file.path}" has no executor.`)
        }
      }

      // An existing claim file (not in rewriteFiles) must not be proposed.
      if (input.existingClaimFiles.includes(file.path) && !input.rewriteFiles.includes(file.path)) {
        reasons.push(
          `File "${file.path}" already exists as a claim file. The Author may not create it unless it was given to rewrite.`
        )
      }
    }

    return reasons
  }
}

// ---------------------------------------------------------------------------
// renderAuthorInput
// ---------------------------------------------------------------------------

/**
 * Renders the Author's input as prompt text. The Author's context carries the
 * project's rules and dictionary; this carries the work itself: the
 * requirements to write, which numbers this call owns, the boundaries, and
 * the files that already exist so the Author imports from them instead of
 * writing them again.
 */
export const renderAuthorInput = (input: AuthorInput): string => {
  const lines: Array<string> = ['## Requirements', '']
  for (const r of input.requirements) {
    lines.push(`${r.n}. ${r.name}`)
    lines.push(`   outcome: ${r.outcome}`)
    lines.push(`   behaviour: ${r.behaviour}`)
    lines.push(`   feature: ${r.placement.feature} (${r.placement.existing ? 'existing' : 'new'})`)
    lines.push(`   why here: ${r.placement.reason}`)
  }
  lines.push('')
  lines.push(`Write one file of your own for each requirement numbered: ${input.requirementNumbers.join(', ')}`)
  lines.push('')
  lines.push(`Boundaries the project has: ${input.boundaries.length > 0 ? input.boundaries.join(', ') : 'none'}`)
  if (input.rewriteFiles.length > 0) {
    lines.push('')
    lines.push(`Files you may rewrite (replacing the named export): ${input.rewriteFiles.join(', ')}`)
  }
  if (input.existingClaimFiles.length > 0) {
    lines.push('')
    lines.push('Files that already exist in the package. Import from them; never write them again:')
    for (const f of input.existingClaimFiles) lines.push(`  ${f}`)
  }
  return lines.join('\n')
}
