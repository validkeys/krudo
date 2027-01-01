import { Schema } from 'effect'
import { parseSync } from 'oxc-parser'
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
  /** The rendered compiler-strictness text (the CLI owns the wording), undefined when the package sets no tracked strictness flag. */
  readonly compilerOptions: string | undefined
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
  /**
   * Paths this generate call has already placed. The gate uses it to tell a
   * this-run path apart from a pre-existing one or one a previous refused
   * call left behind (see previousFiles): each provenance gets its own
   * refusal, and every wording is satisfiable by leaving the file out
   * (issue #142).
   */
  readonly runWrittenFiles?: ReadonlyArray<string> | undefined
  /**
   * Requirement file path → the 1-based requirement number that owns it.
   * Requirement files only: the gate refuses one batch's requirement file at
   * a path another requirement owns, so the owning batch can write it there.
   */
  readonly pathOwner?: ReadonlyMap<string, number> | undefined
  /**
   * The previous attempt's output, when a refused run left it behind. The
   * Author revises it: every file not named by the refusal stays as it was.
   */
  readonly previousFiles?: ReadonlyArray<{ readonly path: string; readonly source: string }> | undefined
  /**
   * OXC-extracted export shapes from each .feature.ts file in existingClaimFiles.
   * Key: relative path (same string as in existingClaimFiles).
   * Value: exports found in that file, each marked isClass=true for a Context.Tag
   * class declaration, false for a const (feature(...) or other).
   * Empty map when no .feature.ts files are in scope.
   */
  readonly featureFileExports: ReadonlyMap<string, ReadonlyArray<{ readonly name: string; readonly isClass: boolean }>>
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
- Inside Effect.gen(function* (...)) use yield*, never await. Drive a promise
  with yield* Effect.promise(() => ...), exactly as the example claim does.
- An executor for new behaviour must fail before the feature exists, and it
  must fail for the right reason: the observe checks the intended end state,
  so it cannot pass through some accident of the product today. Today a
  missing endpoint answers 404 and an unauthenticated page redirects, so an
  observe that accepts any error or any redirect passes by accident. Assert
  the specific outcome the design calls for: the new rejection reason, the
  new status code, the new UI text — the thing that does not exist yet.
- Act attempts the designed interaction even when the control it needs does
  not exist yet: at the browser, click the button the design calls for. Its
  absence fails the test — that failure is the goalpost, and the runner
  records it. What act must never do is wait forever or observe nothing: an
  observe that inspects a page the act never acted on passes by accident.
  Never set per-action timeouts (no \`{ timeout: ... }\` on clicks or other
  actions) — the framework's own timeout is the only one you need.
- An executor for existing behaviour must pass now and must not be vacuous.
- Follow the project's own handle, factory and claim conventions exactly.
- Write only what the requirements ask. Do not add extra requirements.
- A Given is a Context.Key — yield it directly with \`yield* myGiven\`, never
  cast it to Effect or any other type. \`yield* (myGiven as Effect<...>)\` is
  always wrong. The correct form is always \`const data = yield* myGiven\`.
- The second argument to \`requirement()\` must always be the return value of \`feature(...)\`.
  Never pass a \`Context.Tag\` class. A class import from a \`.feature.ts\` file is always
  wrong in this position: the class is the Effect service tag, not the Feature object.
  If the file exports both \`MyFeature\` (class) and \`MyFeatureFeature\` (const), always
  use \`MyFeatureFeature\`.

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
      // A requirement file must name its requirement: without the number the
      // batch check below cannot bind the file to this batch, and an
      // over-producing model slips other batches' claims into this one.
      if (file.what === 'requirement' && file.requirementNumber === undefined) {
        reasons.push(`Requirement file "${file.path}" does not name its requirementNumber.`)
        continue
      }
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

      // The source must parse. A file that does not parse loads for nobody:
      // the runner refuses it, every claim reports as never run, and a whole
      // test run is wasted. Caught here, the parse error goes back to the
      // model on the next attempt.
      const parsed = parseSync(file.path, file.source, { lang: 'ts' })
      if (parsed.errors.length > 0) {
        const first = parsed.errors[0]!
        const message =
          typeof first === 'object' && first !== null && 'message' in first
            ? String((first as { message: unknown }).message)
            : String(first)
        reasons.push(`File "${file.path}" does not parse: ${message}`)
      }

      // Check that requirement() is not passed a Context.Tag class as its second argument.
      if (file.what === 'requirement' && input.featureFileExports.size > 0 && parsed.errors.length === 0) {
        // Build a map of imported identifier → source file path from import declarations.
        const importedFrom = new Map<string, string>()
        for (const node of parsed.program.body as unknown as Array<Record<string, unknown>>) {
          if (node['type'] === 'ImportDeclaration') {
            const specifiers = node['specifiers'] as Array<Record<string, unknown>>
            const sourceVal = (node['source'] as Record<string, unknown>)?.['value'] as string | undefined
            if (sourceVal === undefined) continue
            for (const specifier of specifiers) {
              if (specifier['type'] === 'ImportSpecifier') {
                const local = (specifier['local'] as Record<string, unknown>)?.['name'] as string | undefined
                if (local !== undefined) importedFrom.set(local, sourceVal)
              }
            }
          }
        }

        // Walk the AST for requirement() calls and check the second argument.
        const visitNode = (node: unknown): void => {
          if (node === null || typeof node !== 'object') return
          const n = node as Record<string, unknown>
          if (
            n['type'] === 'CallExpression' &&
            typeof n['callee'] === 'object' &&
            n['callee'] !== null &&
            (n['callee'] as Record<string, unknown>)['type'] === 'Identifier' &&
            (n['callee'] as Record<string, unknown>)['name'] === 'requirement'
          ) {
            const args = n['arguments'] as Array<unknown> | undefined
            if (args && args.length >= 2) {
              const secondArg = args[1] as Record<string, unknown>
              if (secondArg['type'] === 'Identifier') {
                const identName = secondArg['name'] as string
                const importPath = importedFrom.get(identName)
                if (importPath !== undefined) {
                  // Normalise: strip leading ./, swap .js for .ts to match existingClaimFiles keys.
                  const normalised = importPath.replace(/^\.\//, '').replace(/\.js$/, '.ts')
                  for (const [featurePath, exports] of input.featureFileExports) {
                    if (featurePath.endsWith(normalised)) {
                      const entry = exports.find((e) => e.name === identName)
                      if (entry?.isClass === true) {
                        reasons.push(
                          `requirement() in "${file.path}" passes \`${identName}\` which is a class (Context.Tag), not a Feature object — ` +
                            `import the Feature const from the same file instead (e.g. \`${identName}Feature\` or another const export from ${featurePath}).`
                        )
                      }
                    }
                  }
                }
              }
            }
          }
          // Recurse into all child nodes.
          for (const key of Object.keys(n)) {
            const child = n[key]
            if (Array.isArray(child)) child.forEach(visitNode)
            else if (typeof child === 'object' && child !== null) visitNode(child)
          }
        }
        visitNode(parsed.program)
      }

      // A requirement file at a path another requirement owns would be
      // overwritten by that requirement's own batch. Refused here, the
      // earlier batch drops the file instead of livelocking the owner's
      // batch; re-emitting the owning number's own path is fine.
      if (file.what === 'requirement' && file.requirementNumber !== undefined) {
        const owner = input.pathOwner?.get(file.path)
        if (owner !== undefined && owner !== file.requirementNumber) {
          reasons.push(`Path "${file.path}" belongs to requirement ${owner} — leave it out; its own batch writes it.`)
        }
      }

      // An existing claim file (not in rewriteFiles) must not be proposed.
      // The refusal names the provenance, and every wording is satisfiable by
      // leaving the file out: pre-existing on disk is the Author's to leave
      // alone; a path this run wrote belongs to the batch that wrote it; a
      // path a previous refused call left behind belongs to that attempt's
      // owner. "Yours to rewrite" would re-trigger the same refusal inside a
      // frozen-input retry — the livelock this gate exists to prevent
      // (issue #142).
      const isPrevious = input.previousFiles?.some((f) => f.path === file.path) ?? false
      if (input.existingClaimFiles.includes(file.path) && !input.rewriteFiles.includes(file.path)) {
        if (input.runWrittenFiles?.includes(file.path)) {
          reasons.push(
            `File "${file.path}" was written by an earlier attempt of this run and was not given to this batch to rewrite — leave it out; the batch that wrote it revises it.`
          )
        } else if (isPrevious) {
          reasons.push(
            `File "${file.path}" is a previous attempt's output for this brief and was not given to this batch to rewrite — leave it out; its own requirement's batch rewrites it.`
          )
        } else {
          reasons.push(
            `File "${file.path}" already exists as a claim file. The Author may not create it unless it was given to rewrite.`
          )
        }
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
 *
 * @param exportAnnotations - Map of relative file path to human-readable
 *   export annotation string (e.g. "Foo (class — Context.Tag), FooFeature (const — Feature)").
 *   For .feature.ts paths in existingClaimFiles and rewriteFiles, an exports: line is
 *   rendered below the path so the Author can distinguish classes from Feature objects.
 *   Pass an empty map when no annotations are available.
 */
export const renderAuthorInput = (input: AuthorInput, exportAnnotations: ReadonlyMap<string, string>): string => {
  const lines: Array<string> = ['## Requirements', '']

  const pushFileEntry = (f: string): void => {
    lines.push(`  ${f}`)
    const annotation = exportAnnotations.get(f)
    if (annotation !== undefined) lines.push(`    exports: ${annotation}`)
  }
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
    lines.push('Files you may rewrite (replacing the named export):')
    for (const f of input.rewriteFiles) pushFileEntry(f)
  }
  if (input.existingClaimFiles.length > 0) {
    lines.push('')
    lines.push('Files that already exist in the package. Import from them; never write them again:')
    for (const f of input.existingClaimFiles) pushFileEntry(f)
  }

  // The previous attempt, when a refused run left one behind: revise it, do
  // not start over. Claims the refusal does not name were already right.
  if (input.previousFiles !== undefined && input.previousFiles.length > 0) {
    lines.push('')
    lines.push(
      '## Your previous attempt (refused — revise it, keep every file the refusal does not name exactly as it is)'
    )
    for (const f of input.previousFiles) {
      lines.push('')
      lines.push(`### ${f.path}`)
      lines.push('')
      lines.push(f.source)
    }
  }

  // The patterns: the project's own code the Author must follow. Without them
  // the Author has never seen a worked claim, so it invents shapes that do not
  // run — the gate then refuses every file for having no executor.
  const patterns: Array<[string, string | undefined]> = [
    ['Handles (the executors a claim may pipe)', input.patterns.handles],
    ['Factories (krudo/env.ts)', input.patterns.factories],
    ['Example claim (follow this shape exactly)', input.patterns.exampleClaim],
    ['Runner config (which executors each runner runs)', input.patterns.config],
    ["Compiler strictness (from the package's tsconfig)", input.patterns.compilerOptions]
  ]
  for (const [label, text] of patterns) {
    if (text === undefined) continue
    lines.push('')
    lines.push(`## ${label}`)
    lines.push('')
    lines.push(`This is the project's own code — follow it, do not change it.`)
    lines.push('')
    lines.push(text)
  }
  return lines.join('\n')
}
