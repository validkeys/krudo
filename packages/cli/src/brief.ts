import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { runRole } from '@krudo/agents'
import { analyst } from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { index as indexWorkspace, type Index } from './claims.js'
import { givenNames } from './dictionary.js'
import {
  open as openBrief,
  save as saveBrief,
  toRequirements,
  toQuestions,
  type Brief,
  type Requirement,
  type Round
} from './briefstore.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

/** What krudo brief returns to its callers. */
export interface BriefResult {
  /** The brief id, e.g. `b_abc123def456`. */
  readonly brief: string
  /** The state the brief is in after this call. */
  readonly state: Brief['state']
  /** The requirements the Analyst proposed. */
  readonly requirements: ReadonlyArray<Requirement>
  /** The open questions. */
  readonly openQuestions: ReadonlyArray<{ id: string; text: string; why: string; askedAt: string }>
  /** The claim ids that overlap. */
  readonly overlapping: ReadonlyArray<string>
  /** The rule overrides from krudo.config.ts. */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the workspace root. */
  readonly report: string
}

// ---------------------------------------------------------------------------
// briefVerb
// ---------------------------------------------------------------------------

/**
 * The verb for `krudo brief`.
 *
 * Not registered until m7-009; until then tests call `briefCmd.main` directly.
 */
export const briefVerb: Verb<BriefResult> = {
  name: 'brief',
  daemon: 'start',

  run: async (args, cwd): Promise<VerbResult<BriefResult>> => {
    const { values, positionals } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: true,
          options: {
            root: { type: 'string' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            file: { type: 'string' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    // Read the brief text from: positional argument, --file, or stdin (-).
    let briefText: string
    let target: string | undefined
    const fileArg = values['file'] as string | undefined
    const positional = positionals[0]

    if (fileArg !== undefined) {
      // --file=<path> [package]
      if (positionals.length > 1) {
        throw new UsageError({ message: 'brief takes at most one package' })
      }
      target = positionals[0]
      try {
        briefText = readFileSync(fileArg, 'utf8').trim()
      } catch (e) {
        const exit = 1 as const
        const msg = `could not read ${fileArg}: ${e instanceof Error ? e.message : String(e)}`
        return { exit, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
      }
    } else if (positional === '-') {
      // stdin [package]
      if (positionals.length > 2) {
        throw new UsageError({ message: 'brief takes at most one package' })
      }
      target = positionals[1]
      briefText = await readStdin()
    } else if (positional !== undefined) {
      // positional text argument [package]
      if (positionals.length > 2) {
        throw new UsageError({ message: 'brief takes at most one package' })
      }
      target = positionals[1]
      briefText = positional
    } else {
      throw new UsageError({ message: 'brief text is required: pass it as an argument, --file=<path>, or - for stdin' })
    }

    if (!briefText.trim()) {
      throw new UsageError({ message: 'brief text must not be empty' })
    }

    // Resolve workspace: exactly one package is required for a brief.
    const root = values['root'] as string | undefined
    let workspace: Awaited<ReturnType<typeof resolveWorkspace.prototype.pipe>>

    try {
      workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root, target }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // A brief must be opened for exactly one package.
    if (workspace.packages.length > 1) {
      return {
        exit: 2,
        result: emptyResult(),
        text: '',
        diagnostics: [`krudo: a brief needs one package; run from inside a package or name one`]
      }
    }

    const pkg = workspace.packages[0]
    if (pkg === undefined) {
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: [`krudo: no package found`]
      }
    }

    // Build the claims index.
    let idx: Index
    try {
      idx = await Effect.runPromise(Effect.mapError(indexWorkspace(workspace), (e) => new Error(e.message)))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // Open a new brief.
    const now = new Date()
    const brief = openBrief(pkg.path, briefText, now)

    // Build the role context.
    let ctxResult: Awaited<ReturnType<typeof roleContext>>
    try {
      ctxResult = await roleContext({ index: idx, pkgPath: pkg.path, brief, tags: [] }, analyst)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // Run the Analyst. The gate reads the same dictionary the prompt was
    // rendered from, so an answer that names a real feature is accepted.
    const proposal = await Effect.runPromise(
      runRole(
        analyst,
        {
          dictionary: ctxResult.dictionary,
          existingGivens: givenNames(idx),
          codeDigest: ctxResult.code,
          rounds: []
        },
        ctxResult.context,
        modelPort
      )
    )

    if (proposal.status === 'refused') {
      const reasons = proposal.reasons
      const reasonText = reasons.map((r) => `  - ${r}`).join('\n')
      const result: BriefResult = {
        ...emptyResult(),
        ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason }))
      }
      return {
        exit: 1,
        result,
        text: '',
        diagnostics: [
          `krudo: the Analyst refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${reasonText}`
        ]
      }
    }

    const output = proposal.output!
    const requirements = toRequirements(output)
    const questions = toQuestions(output, now)

    // Append a round recording the Analyst's questions.
    const rounds: Array<Round> = []
    if (questions.length > 0) {
      rounds.push({
        at: now.toISOString(),
        by: 'agent',
        text: questions.map((q) => q.text).join('\n'),
        afterMs: 0
      })
    }

    // Update the brief with the proposal.
    const updatedBrief: Brief = {
      ...brief,
      requirements,
      questions,
      rounds,
      overlapping: output.overlapping
    }

    const reportPath = saveBrief(pkg.path, updatedBrief)
    const reportRelative = relative(workspace.root, reportPath)

    const result: BriefResult = {
      brief: updatedBrief.id,
      state: updatedBrief.state,
      requirements,
      openQuestions: questions,
      overlapping: output.overlapping,
      ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
      report: reportRelative
    }

    const textLines: Array<string> = [`Brief ${updatedBrief.id} opened.`, '']
    if (requirements.length > 0) {
      textLines.push('Requirements:')
      for (const req of requirements) {
        textLines.push(`  ${req.n}. ${req.name}`)
      }
      textLines.push('')
    }
    if (questions.length > 0) {
      textLines.push('Open questions:')
      for (const q of questions) {
        textLines.push(`  ${q.id}: ${q.text}`)
      }
      textLines.push('')
    }
    if (output.overlapping.length > 0) {
      textLines.push(`Overlapping claims: ${output.overlapping.join(', ')}`)
      textLines.push('')
    }
    textLines.push(`Report: ${reportRelative}`)
    textLines.push('')
    textLines.push(`Next steps:`)
    textLines.push(`  krudo answer ${updatedBrief.id} "<your words>"`)
    textLines.push(`  krudo agree ${updatedBrief.id} requirements`)

    return {
      exit: 0,
      result,
      text: textLines.join('\n'),
      diagnostics: []
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const emptyResult = (): BriefResult => ({
  brief: '',
  state: 'requirements',
  requirements: [],
  openQuestions: [],
  overlapping: [],
  ruleOverrides: [],
  report: ''
})

/** Reads all of stdin as UTF-8. */
const readStdin = (): Promise<string> =>
  new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      data += chunk
    })
    process.stdin.on('end', () => resolve(data.trim()))
  })

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/** `krudo brief`: open a brief and run the Analyst. */
export const briefCmd: Command = {
  name: 'brief',
  summary: 'Open a brief and run the Analyst to propose requirements',

  help: `krudo brief: open a brief and run the Analyst

A brief is what you bring to krudo when you have a piece of work to do. The
Analyst reads it, the dictionary and the codebase, and proposes requirements,
open questions, and placements. The user agrees the list; only the user agrees.

The brief is typed into the harness and handed over whole. krudo never prompts
for it. A brief lives in krudo/briefs/ and is never committed to git.

A package path is relative to the current directory.

Usage:
  krudo brief "<text>" [package]
  krudo brief --file=<path> [package]
  krudo brief - [package]

Options:
  "<text>"           The brief text, as a positional argument
  package            A package name, or a path relative to the current directory
  --file=<path>      Read the brief from a file
  -                  Read the brief from stdin
  --root <dir>       The workspace root. Default: found upward from the current directory
  --json             Print JSON instead of text
  -h, --help         Show what this command does

Exit codes:
  0  The Analyst proposed requirements
  1  The Analyst refused, or no model is configured
  2  Usage error (brief text missing, more than one package in scope)

Example:
  $ krudo brief "Let a shopper remove an item from the cart" --json
  {
    "brief": "b_a1b2c3d4e5f6",
    "state": "requirements",
    "requirements": [ ... ],
    "openQuestions": [ ... ],
    "report": "examples/shop/krudo/briefs/b_a1b2c3d4e5f6.json"
  }

  Next steps:
    krudo answer <brief> "<your words>"
    krudo agree <brief> requirements`,

  main: async (args, cwd) => {
    const json = args.includes('--json')
    if (args.includes('--help') || args.includes('-h')) {
      process.stdout.write(briefCmd.help + '\n')
      return 0
    }
    try {
      const result = await briefVerb.run(args, cwd)
      return emit(result, json)
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${briefCmd.help}`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }
}
