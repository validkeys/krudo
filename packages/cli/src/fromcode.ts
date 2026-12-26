import { relative } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import {
  runRole,
  archaeologist,
  renderArchaeologistInput,
  verifier,
  renderVerifierInput,
  type VerifierInput
} from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { index as indexWorkspace, type Index } from './claims.js'
import { givenNames } from './dictionary.js'
import { open as openBrief, save as saveBrief, toRequirements, type Brief, type Requirement } from './briefstore.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { codeMap, traceImports, type MappedFile } from './codemap.js'
import { readWhole } from './sufficiency.js'
import { detectHosts, runningHost } from './hosts.js'

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

/** What krudo brief from-code returns to its callers. */
export interface FromCodeResult {
  /** The brief id, e.g. `b_abc123def456`. */
  readonly brief: string
  /** The state the brief is in after this call. Always `'requirements'`. */
  readonly state: Brief['state']
  /** The requirements the Archaeologist extracted. */
  readonly requirements: ReadonlyArray<Requirement>
  /** The claim ids that the Archaeologist found already cover this area. */
  readonly overlapping: ReadonlyArray<string>
  /** The files the Archaeologist read. */
  readonly filesRead: ReadonlyArray<string>
  /** The rule overrides from krudo.config.ts. */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the krudo root. */
  readonly report: string
}

// ---------------------------------------------------------------------------
// fromCodeVerb
// ---------------------------------------------------------------------------

/**
 * The verb for `krudo brief from-code`.
 *
 * Reads existing source files, runs the Archaeologist role, and opens a brief
 * populated with requirements that describe what the code already does. The
 * resulting brief flows through the standard pipeline from `'requirements'`
 * state onward — agree, generate, agree tests.
 */
export const fromCodeVerb: Verb<FromCodeResult> = {
  name: 'from-code',
  daemon: 'start',

  run: async (args, cwd): Promise<VerbResult<FromCodeResult>> => {
    const { values, positionals } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: true,
          options: {
            root: { type: 'string' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            files: { type: 'string', multiple: true },
            entry: { type: 'string', multiple: true },
            feature: { type: 'string' },
            hint: { type: 'string' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    // The positional argument is an optional package/target.
    const target = positionals[0]
    if (positionals.length > 1) {
      throw new UsageError({ message: 'from-code takes at most one package argument' })
    }

    // Resolve workspace.
    const root = values['root'] as string | undefined
    let workspace: Awaited<ReturnType<typeof resolveWorkspace.prototype.pipe>>
    try {
      workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root, target }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    const pkg = workspace.packages[0]
    if (pkg === undefined) {
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: no package found`] }
    }

    // Build the claims index.
    let idx: Index
    try {
      idx = await Effect.runPromise(Effect.mapError(indexWorkspace(workspace), (e) => new Error(e.message)))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // Build the code map to discover what files exist.
    const map = codeMap(pkg.path)

    // Resolve the focused file list from (in priority order):
    //   1. --entry <file>  — BFS import traversal from one or more entrypoints
    //   2. --files <path>  — explicit file list (substring/exact match against code map)
    //   3. fallback        — full code map order (original behaviour)
    const entryPoints = (values['entry'] as string[] | undefined) ?? []
    const filePatterns = (values['files'] as string[] | undefined) ?? []
    let focusedPaths: ReadonlyArray<string>

    if (entryPoints.length > 0) {
      // Resolve each entrypoint to a path relative to the krudo root.
      const resolvedEntries = entryPoints.map((e) => {
        if (e.startsWith('/')) return relative(pkg.path, e).replace(/\\/g, '/')
        // Relative to cwd — make it relative to the krudo root.
        return relative(pkg.path, `${cwd}/${e}`).replace(/\\/g, '/')
      })
      focusedPaths = traceImports(pkg.path, resolvedEntries)
      if (focusedPaths.length === 0) {
        return {
          exit: 1,
          result: emptyResult(),
          text: '',
          diagnostics: [`krudo: could not resolve entrypoint(s): ${entryPoints.join(', ')}`]
        }
      }
    } else if (filePatterns.length > 0) {
      // Resolve each named file against the code map. Accept relative paths
      // (resolved from cwd) or paths that appear verbatim in the map.
      const mapPaths = new Set(map.files.map((f: MappedFile) => f.path))
      const resolved: Array<string> = []
      for (const pat of filePatterns) {
        // Exact match in the code map (relative to krudo root).
        if (mapPaths.has(pat)) {
          resolved.push(pat)
          continue
        }
        // Try resolving the pattern relative to cwd, then make it relative to
        // the krudo root to match a map entry.
        try {
          const abs = pat.startsWith('/') ? pat : `${cwd}/${pat}`
          const rel = relative(pkg.path, abs).replace(/\\/g, '/')
          if (mapPaths.has(rel)) {
            resolved.push(rel)
            continue
          }
        } catch {
          // ignore
        }
        // Substring match: treat the pattern as a path fragment.
        for (const mp of mapPaths) {
          if (mp.includes(pat)) {
            resolved.push(mp)
          }
        }
      }
      focusedPaths = [...new Set(resolved)]
      if (focusedPaths.length === 0) {
        return {
          exit: 1,
          result: emptyResult(),
          text: '',
          diagnostics: [`krudo: no files matched: ${filePatterns.join(', ')}`]
        }
      }
    } else {
      // No --entry or --files given: use the full code map order (original behaviour).
      focusedPaths = map.files.map((f: MappedFile) => f.path)
    }

    // Read the focused files.
    const focusedFiles = readWhole(pkg.path, map, focusedPaths)
    if (focusedFiles.length === 0) {
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: [
          `krudo: none of the targeted files could be read (check that they are inside the krudo root and not in a skipped folder)`
        ]
      }
    }

    // Build a brief text from the files and optional hint/feature.
    const featureHint = values['feature'] as string | undefined
    const userHint = values['hint'] as string | undefined
    const fileList = focusedFiles.map((f) => f.path).join(', ')
    const briefText = featureHint
      ? `Extract requirements from existing code for feature "${featureHint}": ${fileList}`
      : `Extract requirements from existing code: ${fileList}`

    // Open the brief.
    const now = new Date()
    const host = runningHost() ?? detectHosts(pkg.path)[0]
    const brief: Brief = {
      ...openBrief(pkg.path, briefText, now),
      ...(host !== undefined ? { agentHost: host } : {})
    }

    // Build the hint text: feature name + user hint.
    const hintParts: Array<string> = []
    if (featureHint) hintParts.push(`Feature: ${featureHint}`)
    if (userHint) hintParts.push(userHint)
    const hint = hintParts.join('\n')

    // Build role context (uses the standard pipeline — code layer, dictionary, project rules).
    let ctxResult: Awaited<ReturnType<typeof roleContext>>
    try {
      ctxResult = await roleContext(
        { index: idx, pkgPath: pkg.path, brief, tags: [], files: focusedFiles },
        archaeologist
      )
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // Build the render of the archaeologist-specific input (focused files + hint).
    const dataBlock = renderArchaeologistInput({
      dictionary: ctxResult.dictionary,
      existingGivens: givenNames(idx),
      codeDigest: ctxResult.code,
      focusedFiles,
      hint
    })

    // Run the Archaeologist. The gate validates the same dictionary the prompt
    // was rendered from.
    const proposal = await Effect.runPromise(
      runRole(
        archaeologist,
        {
          dictionary: ctxResult.dictionary,
          existingGivens: givenNames(idx),
          codeDigest: ctxResult.code,
          focusedFiles,
          hint
        },
        // Append the focused-files data block to the standard context.
        ctxResult.context + '\n\n' + dataBlock,
        modelPort
      )
    )

    if (proposal.status === 'refused') {
      const reasons = proposal.reasons
      const reasonText = reasons.map((r) => `  - ${r}`).join('\n')
      return {
        exit: 1,
        result: {
          ...emptyResult(),
          ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason }))
        },
        text: '',
        diagnostics: [
          `krudo: the Archaeologist refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${reasonText}`
        ]
      }
    }

    const output = proposal.output!

    // Map ArchaeologistOutput → Requirement[] using the same shape as toRequirements.
    // ArchaeologistRequirement matches AnalystRequirement exactly (behaviour is 'existing' or 'new').
    const requirements = toRequirements(output as Parameters<typeof toRequirements>[0])
    const filesRead = focusedFiles.map((f) => f.path)

    // -------------------------------------------------------------------------
    // Verifier pass: check ALL requirements placed in existing features against
    // the claims in that feature — not just those where the Archaeologist
    // flagged covers. This catches overlaps the Archaeologist missed (e.g. a
    // requirement spread across multiple existing claims).
    //
    // Unlike brief.ts (which blocks and asks the user), from-code is non-
    // interactive: 'covered' findings are moved to overlapping and dropped from
    // the requirements list; 'partial' findings are kept but noted in output.
    // -------------------------------------------------------------------------
    const {
      filtered: verifiedRequirements,
      extraOverlapping,
      partialNotes
    } = await runVerifier(requirements, ctxResult.dictionary, briefText)

    const allOverlapping = [...new Set([...output.overlapping, ...extraOverlapping])]

    // Save the brief — state stays at 'requirements', ready for `brief agree`.
    const updatedBrief: Brief = {
      ...brief,
      requirements: verifiedRequirements,
      questions: [],
      overlapping: allOverlapping
    }

    const reportPath = saveBrief(pkg.path, updatedBrief)
    const reportRelative = relative(workspace.root, reportPath)

    const result: FromCodeResult = {
      brief: updatedBrief.id,
      state: updatedBrief.state,
      requirements: verifiedRequirements,
      overlapping: allOverlapping,
      filesRead,
      ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
      report: reportRelative
    }

    const textLines: Array<string> = [`Brief ${updatedBrief.id} opened from code.`, '']
    textLines.push(`Files read: ${filesRead.join(', ')}`, '')
    if (verifiedRequirements.length > 0) {
      textLines.push('Requirements extracted:')
      for (const req of verifiedRequirements) {
        textLines.push(`  ${req.n}. ${req.name}`)
      }
      textLines.push('')
    } else {
      textLines.push('No requirements extracted — the Archaeologist found no unclaimed behaviour.', '')
    }
    if (partialNotes.length > 0) {
      textLines.push('Partial overlaps with existing claims (kept, review before agreeing):')
      for (const note of partialNotes) {
        textLines.push(`  - ${note}`)
      }
      textLines.push('')
    }
    if (allOverlapping.length > 0) {
      textLines.push(`Already claimed (skipped): ${allOverlapping.join(', ')}`)
      textLines.push('')
    }
    textLines.push(`Report: ${reportRelative}`, '')
    textLines.push('Next steps:')
    textLines.push(`  krudo brief agree ${updatedBrief.id} requirements`)
    textLines.push(`  krudo brief generate ${updatedBrief.id}`)

    return { exit: 0, result, text: textLines.join('\n'), diagnostics: [] }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const emptyResult = (): FromCodeResult => ({
  brief: '',
  state: 'requirements',
  requirements: [],
  overlapping: [],
  filesRead: [],
  ruleOverrides: [],
  report: ''
})

// ---------------------------------------------------------------------------
// Verifier pass for from-code
// ---------------------------------------------------------------------------

/**
 * Runs the Verifier against every requirement placed in an existing feature,
 * regardless of whether the Archaeologist flagged any covers.
 *
 * Unlike the brief.ts Verifier (which blocks and asks the user), this version
 * is non-interactive:
 *   - 'covered' → requirement is dropped and its matching claim ids are added
 *     to extraOverlapping
 *   - 'partial' → requirement is kept, a note is added to partialNotes
 *   - 'unrelated' → requirement is kept unchanged
 *
 * Returns the filtered requirements list, the extra overlapping ids, and the
 * partial notes for display.
 */
const runVerifier = async (
  requirements: ReadonlyArray<Requirement>,
  dictionary: import('@krudo/agents').Dictionary,
  briefText: string
): Promise<{
  filtered: ReadonlyArray<Requirement>
  extraOverlapping: ReadonlyArray<string>
  partialNotes: ReadonlyArray<string>
}> => {
  if (requirements.length === 0 || dictionary.features.length === 0) {
    return { filtered: requirements, extraOverlapping: [], partialNotes: [] }
  }

  // Build a map of feature name → claims in that feature.
  const featureClaims = new Map<string, (typeof dictionary.features)[number]['claims']>()
  for (const feature of dictionary.features) {
    if (feature.claims.length > 0) featureClaims.set(feature.name, feature.claims)
  }

  // Group ALL requirements that are placed in an existing feature — not just
  // those with covers populated. That's the key difference from brief.ts.
  const byFeature = new Map<string, Array<Requirement>>()
  for (const req of requirements) {
    if (!req.placement.existing) continue
    const featureName = req.placement.feature
    if (!featureClaims.has(featureName)) continue
    const bucket = byFeature.get(featureName) ?? []
    bucket.push(req)
    byFeature.set(featureName, bucket)
  }

  if (byFeature.size === 0) {
    return { filtered: requirements, extraOverlapping: [], partialNotes: [] }
  }

  // Run one Verifier judgment per feature and collect findings.
  const coveredNames = new Set<string>()
  const extraOverlapping: Array<string> = []
  const partialNotes: Array<string> = []

  for (const [featureName, reqs] of byFeature) {
    const existingClaims = featureClaims.get(featureName) ?? []

    const verifierInput: VerifierInput = {
      feature: featureName,
      requirements: reqs.map((r) => ({ name: r.name, outcome: r.outcome, covers: r.covers })),
      existingClaims,
      briefText
    }

    const proposal = await Effect.runPromise(
      runRole(verifier, verifierInput, renderVerifierInput(verifierInput), modelPort)
    )

    // On refusal, skip quietly — don't block extraction over a Verifier error.
    if (proposal.status === 'refused' || proposal.output === undefined) continue

    for (const finding of proposal.output.findings) {
      if (finding.verdict === 'unrelated') continue

      if (finding.verdict === 'covered') {
        // Drop the requirement — it's already claimed.
        coveredNames.add(finding.requirementName)
        for (const id of finding.matchingClaims) {
          if (!extraOverlapping.includes(id)) extraOverlapping.push(id)
        }
      } else {
        // 'partial' — keep but note it.
        const matchList = finding.matchingClaims.join(', ')
        partialNotes.push(`"${finding.requirementName}" partially overlaps with ${matchList} — ${finding.reason}`)
      }
    }
  }

  // Renumber surviving requirements.
  const filtered = requirements.filter((r) => !coveredNames.has(r.name)).map((r, i) => ({ ...r, n: i + 1 }))

  return { filtered, extraOverlapping, partialNotes }
}

// ---------------------------------------------------------------------------
// fromCodeCmd
// ---------------------------------------------------------------------------

/** The CLI command object for `krudo brief from-code`. */
export const fromCodeCmd: Command = {
  name: 'brief from-code',
  summary: 'Extract requirements from existing code',
  help: `krudo brief from-code — extract requirements from existing code

Usage:
  krudo brief from-code [package] [--entry <file>]... [--files <path>]... [--feature <name>] [--hint "<text>"]

Reads one or more existing source files and runs the Archaeologist to extract
requirements that describe what the code already does. Calls the model: the
Archaeologist first, then the Verifier for every feature that already has claims. Opens a brief in the
'requirements' state, populated with the extracted requirements, ready for
  krudo brief agree <id> requirements
  krudo brief generate <id>

Options:
  [package]         The krudo root: a package name, or a path relative to the current directory.
  --entry <file>    An entrypoint file. krudo traces its import graph (BFS)
                    and reads the entrypoint plus every file it imports.
                    May be given multiple times. Takes priority over --files.
                    Use this to let krudo explore a feature the same way an
                    agent would if you asked it to explain a folder.
  --files <path>    A file path or substring to match against the code map.
                    May be given multiple times. Used when --entry is absent.
                    When neither --entry nor --files is given, the whole
                    source tree is used (up to the code-map limits).
  --feature <name>  The feature name the extracted requirements belong to,
                    as a hint for the Archaeologist.
  --hint "<text>"   Extra context to pass to the Archaeologist.
  --root <dir>      Override the krudo root.
  --json            Print JSON instead of text.
  -h, --help        Show this help.

Examples:
  # Trace from the HTTP layer — picks up http.ts, pages.ts, domain.ts, db.ts
  krudo brief from-code examples/cart --entry src/http.ts

  # Explicit files
  krudo brief from-code examples/cart --files src/http.ts --files src/pages.ts

  # With a feature name hint
  krudo brief from-code --entry src/http.ts --feature "Cart summary"`,

  main: async (args, cwd) => {
    const json = args.includes('--json')
    if (args.includes('--help') || args.includes('-h')) {
      process.stdout.write(fromCodeCmd.help + '\n')
      return 0
    }
    try {
      const result = await fromCodeVerb.run(args, cwd)
      return emit(result, json)
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${fromCodeCmd.help}`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }
}
