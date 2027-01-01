import { readFileSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { runRole } from '@krudo/agents'
import { analyst } from '@krudo/agents'
import { verifier, renderVerifierInput, type VerifierInput, type VerifierFinding } from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { index as indexWorkspace, type Index } from './claims.js'
import { givenNames } from './dictionary.js'
import {
  open as openBrief,
  save as saveBrief,
  read as readBrief,
  briefsDir,
  proposalsDir,
  toRequirements,
  toQuestions,
  type Brief,
  type Requirement,
  type Round,
  type Question
} from './briefstore.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { askedOnly, askingAnalyst, askingText, weighBrief, type Sufficiency } from './sufficiency.js'
import { detectHosts, runningHost } from './hosts.js'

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
  /** The files krudo read for this brief before the Analyst ran. */
  readonly filesRead: ReadonlyArray<string>
  /** The rule overrides from krudo.config.ts. */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the krudo root. */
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
            file: { type: 'string' },
            force: { type: 'boolean' },
            kind: { type: 'string' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    // The kind is checked before any workspace work, so a mis-kinded brief is
    // never opened, let alone weighed: no file is written for a bad kind.
    const kind = values['kind'] as string | undefined
    if (kind === 'rules') {
      // Rules briefs carry the testing-rules interview, which only the
      // rulesmith through setup-rules can start.
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: ['krudo: rules briefs come only from krudo setup ai setup-rules']
      }
    }
    if (kind !== undefined && kind !== 'refactor') {
      throw new UsageError({ message: `unknown --kind "${kind}": use refactor, or omit it` })
    }

    // The lifecycle forms: `krudo brief <id> archive | unarchive | delete`.
    // A brief id is never brief text, so the shape is unambiguous.
    const first = positionals[0]
    const second = positionals[1]
    if (
      first !== undefined &&
      /^b_[0-9a-f]{12}$/.test(first) &&
      second !== undefined &&
      ['archive', 'unarchive', 'delete'].includes(second)
    ) {
      return runBriefLife(
        first,
        second as 'archive' | 'unarchive' | 'delete',
        values['force'] === true,
        values['root'] as string | undefined,
        cwd
      )
    }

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

    // Open a new brief, naming the host it was opened from: the one this
    // command runs inside when there is one, else the first host the project's
    // own files name — what init wrote. The report cards read it.
    const now = new Date()
    const host = runningHost() ?? detectHosts(pkg.path)[0]
    const brief: Brief = {
      ...openBrief(pkg.path, briefText, now),
      ...(host !== undefined ? { agentHost: host } : {})
    }

    // A refactor brief changes no behaviour, so there is nothing to weigh and
    // nothing for the Analyst or the Verifier to propose: the gate is the
    // existing suite staying green plus typecheck and lint. Everything below
    // this branch calls the model, and a refactor brief must never do that,
    // so it is saved agreed here and returned at once.
    if (kind === 'refactor') {
      const refactorBrief: Brief = {
        ...brief,
        kind: 'refactor' as const,
        state: 'agreed' as const,
        requirements: [],
        questions: [],
        overlapping: []
      }
      const reportRelative = relative(workspace.root, saveBrief(pkg.path, refactorBrief))
      const result: BriefResult = {
        brief: refactorBrief.id,
        state: refactorBrief.state,
        requirements: [],
        openQuestions: [],
        overlapping: [],
        filesRead: [],
        ruleOverrides: [],
        report: reportRelative
      }
      const textLines: Array<string> = [
        `Brief ${refactorBrief.id} opened as a refactor brief.`,
        '',
        'A refactor brief changes no behaviour, so no requirements and no claims are written for it.',
        'Its gate is the existing suite staying green plus typecheck and lint.',
        '',
        'Next steps:',
        `  krudo brief generate ${refactorBrief.id}`
      ]
      return { exit: 0, result, text: textLines.join('\n'), diagnostics: [] }
    }

    // Weigh it first: is there enough information to write requirements?
    // When there is not, the Analyst is asked for questions only.
    let weighed: Sufficiency
    try {
      weighed = await weighBrief({ index: idx, pkgPath: pkg.path, brief })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }
    const role = weighed.verdict === 'ask' ? askingAnalyst(weighed.missing) : analyst
    const filesRead = weighed.files.map((file) => file.path)

    // Build the role context, with what was read for the brief.
    let ctxResult: Awaited<ReturnType<typeof roleContext>>
    try {
      ctxResult = await roleContext({ index: idx, pkgPath: pkg.path, brief, tags: [], files: weighed.files }, role)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // Run the Analyst. The gate reads the same dictionary the prompt was
    // rendered from, so an answer that names a real feature is accepted.
    const proposal = await Effect.runPromise(
      runRole(
        role,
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

    // An `ask` verdict keeps no requirement, whatever the Analyst returned, and
    // saves the brief with the questions; the user's answer goes on from there.
    if (weighed.verdict === 'ask') {
      const { questions, overlapping, unanswered } = askedOnly(proposal, weighed.missing, now)
      const rounds: Array<Round> =
        questions.length > 0
          ? [{ at: now.toISOString(), by: 'agent', text: questions.map((q) => q.text).join('\n'), afterMs: 0 }]
          : []
      const updatedBrief: Brief = { ...brief, requirements: [], questions, rounds, overlapping }
      const reportRelative = relative(workspace.root, saveBrief(pkg.path, updatedBrief))
      const result: BriefResult = {
        brief: updatedBrief.id,
        state: updatedBrief.state,
        requirements: [],
        openQuestions: questions,
        overlapping,
        filesRead,
        ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
        report: reportRelative
      }
      return {
        exit: 0,
        result,
        text: askingText({
          brief: updatedBrief.id,
          questions,
          filesRead,
          report: reportRelative,
          happened: `Brief ${updatedBrief.id} opened.`
        }),
        diagnostics: unanswered === undefined ? [] : [`krudo: ${unanswered}`]
      }
    }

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
    const analystQuestions = toQuestions(output, now)

    // -------------------------------------------------------------------------
    // Verifier: check proposed requirements against existing claims in the same
    // feature. Run one judgment call per feature that has overlapping claims.
    // If any covered/partial findings arise, surface them as blocking questions
    // before saving requirements — the user answers first.
    // -------------------------------------------------------------------------
    const verifierQuestions = await runVerifier(requirements, ctxResult.dictionary, brief.text, now)

    // When the Verifier raised questions, hold back the requirements and return
    // only the questions. The user answers them; answer.ts re-runs the Analyst
    // with the full round history, which now includes the clarification.
    if (verifierQuestions.length > 0) {
      const agentText = verifierQuestions.map((q) => q.text).join('\n')
      const verifierRounds: Array<Round> = [
        {
          at: now.toISOString(),
          by: 'agent',
          text: agentText,
          afterMs: 0
        }
      ]
      const holdingBrief: Brief = {
        ...brief,
        requirements: [],
        questions: verifierQuestions,
        rounds: verifierRounds,
        overlapping: output.overlapping
      }
      const reportRelative = relative(workspace.root, saveBrief(pkg.path, holdingBrief))
      const result: BriefResult = {
        brief: holdingBrief.id,
        state: holdingBrief.state,
        requirements: [],
        openQuestions: verifierQuestions,
        overlapping: output.overlapping,
        filesRead,
        ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
        report: reportRelative
      }
      return {
        exit: 0,
        result,
        text: askingText({
          brief: holdingBrief.id,
          questions: verifierQuestions,
          filesRead,
          report: reportRelative,
          happened: `Brief ${holdingBrief.id} opened.`
        }),
        diagnostics: []
      }
    }

    // No verifier questions — proceed normally.
    const questions = analystQuestions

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
      filesRead,
      ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
      report: reportRelative
    }

    const textLines: Array<string> = [`Brief ${updatedBrief.id} opened.`, '']
    if (filesRead.length > 0) {
      textLines.push(`Read for this brief: ${filesRead.join(', ')}`, '')
    }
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
    textLines.push(`  krudo brief answer ${updatedBrief.id} "<your words>"`)
    textLines.push(`  krudo brief agree ${updatedBrief.id} requirements`)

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
  filesRead: [],
  ruleOverrides: [],
  report: ''
})

/**
 * Runs the Verifier on proposed requirements that overlap with existing claims.
 *
 * Groups requirements by feature, runs one Verifier judgment call per feature
 * that has any overlapping claims, and returns blocking Question objects for
 * every `covered` or `partial` finding. Returns an empty array when nothing
 * needs asking.
 */
const runVerifier = async (
  requirements: ReadonlyArray<Requirement>,
  dictionary: import('@krudo/agents').Dictionary,
  briefText: string,
  now: Date
): Promise<ReadonlyArray<Question>> => {
  // Build a map of feature name → claims in that feature.
  const featureClaims = new Map<string, (typeof dictionary.features)[number]['claims']>()
  for (const feature of dictionary.features) {
    featureClaims.set(feature.name, feature.claims)
  }

  // Build a map of claim id/code → feature name for fast lookup.
  const claimToFeature = new Map<string, string>()
  for (const feature of dictionary.features) {
    for (const claim of feature.claims) {
      claimToFeature.set(claim.id, feature.name)
      if (claim.code) claimToFeature.set(claim.code, feature.name)
    }
  }

  // Group requirements by the features their covers reference.
  // A requirement with no covers is not checked.
  const byFeature = new Map<string, Array<Requirement>>()
  for (const req of requirements) {
    if (req.covers.length === 0) continue
    // Find the feature for the first cover (all covers should be in the same
    // feature for a well-placed requirement, but we use the first to group).
    const featureName = claimToFeature.get(req.covers[0]!) ?? req.placement.feature
    const bucket = byFeature.get(featureName) ?? []
    bucket.push(req)
    byFeature.set(featureName, bucket)
  }

  if (byFeature.size === 0) return []

  // Findings are gathered across every feature first: the Verifier runs once
  // per feature, but the same verdict and reason said of several requirements
  // is one concern, and the user answers a concern once, not once per
  // requirement.
  const findings: Array<{ finding: VerifierFinding; featureName: string }> = []
  for (const [featureName, reqs] of byFeature) {
    const existingClaims = featureClaims.get(featureName) ?? []
    if (existingClaims.length === 0) continue

    const verifierInput: VerifierInput = {
      feature: featureName,
      requirements: reqs.map((r) => ({ name: r.name, outcome: r.outcome, covers: r.covers })),
      existingClaims,
      briefText
    }

    const proposal = await Effect.runPromise(
      runRole(verifier, verifierInput, renderVerifierInput(verifierInput), modelPort)
    )

    // On refusal, skip quietly — don't block the brief over a Verifier error.
    if (proposal.status === 'refused' || proposal.output === undefined) continue

    for (const finding of proposal.output.findings) {
      if (finding.verdict === 'unrelated') continue
      findings.push({ finding, featureName })
    }
  }

  // Group the findings by the pair (verdict, reason): two findings that give
  // the same verdict for the same reason are the Verifier saying one thing
  // about two requirements, so one question asks it and the why names every
  // requirement the concern covers.
  const groups = new Map<string, Array<{ finding: VerifierFinding; featureName: string }>>()
  for (const entry of findings) {
    const key = `${entry.finding.verdict}\n${entry.finding.reason}`
    const bucket = groups.get(key) ?? []
    bucket.push(entry)
    groups.set(key, bucket)
  }

  const questions: Array<Question> = []
  let questionCounter = 0

  for (const group of groups.values()) {
    const first = group[0]!
    questionCounter++
    const qId = `v${questionCounter}`
    const matchList = first.finding.matchingClaims.join(', ')
    const names = group.map((entry) => `"${entry.finding.requirementName}"`).join(', ')
    // A group normally sits in one feature; when a reason repeats across
    // features, the features are named the same way, joined with ', '.
    const features = [...new Set(group.map((entry) => `"${entry.featureName}"`))].join(', ')

    const questionText =
      first.finding.verdict === 'covered'
        ? `This may already exist: ${matchList} — "${first.finding.reason}" Does that meet your needs, or is there something different you want?`
        : `Part of this may already exist: ${matchList} — "${first.finding.reason}" What specifically is missing or different from what already exists?`

    questions.push({
      id: qId,
      text: questionText,
      why: `Verifier found ${first.finding.verdict} overlap between ${names} and existing claim(s) in feature ${features}.`,
      askedAt: now.toISOString(),
      ...(first.finding.verdict === 'covered'
        ? {
            options: [
              { label: 'Yes, that covers it', description: 'Drop this requirement — the existing claim is enough.' },
              {
                label: 'No, I need something different',
                description: 'Keep the requirement — explain what is missing.'
              }
            ],
            recommended: 'Yes, that covers it'
          }
        : {})
    })
  }

  return questions
}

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
// Lifecycle forms — archive, unarchive, delete
// ---------------------------------------------------------------------------

/**
 * Handles `krudo brief <id> archive`, `unarchive` and `delete [--force]`.
 *
 * Archive keeps the brief for the record but krudo never uses or lists it.
 * Delete removes the brief file and its proposals directory; a frozen or
 * closed brief has claims placed and agreed in the repository, so its record
 * is refused without --force.
 */
const runBriefLife = async (
  briefId: string,
  word: 'archive' | 'unarchive' | 'delete',
  force: boolean,
  root: string | undefined,
  cwd: string
): Promise<VerbResult<BriefResult>> => {
  let pkgPath: string | undefined
  try {
    const ws = await Effect.runPromise(resolveWorkspace({ start: cwd, root }))
    pkgPath = ws.packages[0]?.path
  } catch (e) {
    return {
      exit: 1,
      result: emptyResult(),
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }
  if (pkgPath === undefined) {
    return { exit: 1, result: emptyResult(), text: '', diagnostics: ['krudo: no package found'] }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: emptyResult(),
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here\n\nTo start a new brief: krudo brief "<text>"`]
    }
  }

  const lifeResult = (text: string): VerbResult<BriefResult> => ({
    exit: 0,
    result: {
      brief: briefId,
      state: brief.state,
      requirements: [],
      openQuestions: [],
      overlapping: [],
      filesRead: [],
      ruleOverrides: [],
      report: `krudo/briefs/${briefId}.json`
    },
    text,
    diagnostics: []
  })

  if (word === 'archive') {
    if (brief.archived === true) {
      return lifeResult(`Brief ${briefId} is already archived.`)
    }
    saveBrief(pkgPath, { ...brief, archived: true })
    return lifeResult(
      `Brief ${briefId} archived.\n\nkrudo will not use it, list it, or answer for it.\nBring it back: krudo brief ${briefId} unarchive`
    )
  }

  if (word === 'unarchive') {
    if (brief.archived !== true) {
      return lifeResult(`Brief ${briefId} is not archived.`)
    }
    saveBrief(pkgPath, { ...brief, archived: false })
    return lifeResult(`Brief ${briefId} unarchived. It is on the books again: krudo brief list`)
  }

  // delete
  if ((brief.state === 'frozen' || brief.state === 'closed') && !force) {
    return {
      exit: 1,
      result: emptyResult(),
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is ${brief.state}; its claims are placed and agreed in the repository, and this record is why they exist\n\nDelete it anyway with: krudo brief ${briefId} delete --force`
      ]
    }
  }
  rmSync(join(briefsDir(pkgPath), `${briefId}.json`), { force: true })
  rmSync(proposalsDir(pkgPath, briefId), { recursive: true, force: true })
  return lifeResult(`Brief ${briefId} deleted.`)
}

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
The Analyst is a model, so krudo brief calls the model.

Before the Analyst runs, krudo decides whether it knows enough to write
requirements. If the code would supply what is missing, krudo reads the files
it needs (whole, within limits) and decides again. If only you can supply what
is missing, it asks for that instead of inventing requirements, and your
krudo brief answer goes on from there.

The brief is typed into the harness and handed over whole. krudo never prompts
for it. A brief lives in krudo/briefs/ at the krudo root and is never committed
to git.

Usage:
  krudo brief "<text>" [package]
  krudo brief --file=<path> [package]
  krudo brief - [package]
  krudo brief <brief-id> archive | unarchive
  krudo brief <brief-id> delete [--force]

Options:
  "<text>"           The brief text, as a positional argument
  package            The krudo root: a package name, or a path relative to the current directory.
                     It must use krudo, or be the repository root
  --file=<path>      Read the brief from a file
  -                  Read the brief from stdin
  --kind=<kind>      The kind of brief. refactor: move-only work that changes no
                     behaviour — no requirements or claims are written, and the
                     gate is the suite staying green plus typecheck and lint.
                     Omit it for the default requirements brief
  --root <dir>       The krudo root. Default: found upward from the current directory
  --json             Print JSON instead of text
  -h, --help         Show what this command does

The lifecycle forms:
  archive            Keep the brief for the record; krudo never uses or lists it again
  unarchive          Bring an archived brief back
  delete             Remove the brief file and its proposals. A frozen or closed
                     brief is refused without --force: its claims live in the repository

Exit codes:
  0  The brief was opened: with requirements, or with the questions krudo needs answered first
  1  The Analyst refused, the brief could not be weighed, or no model is configured
  2  Usage error (brief text missing)

Example:
  $ krudo brief "Let a shopper remove an item from the cart" --json
  {
    "brief": "b_a1b2c3d4e5f6",
    "state": "requirements",
    "requirements": [ ... ],
    "openQuestions": [ ... ],
    "filesRead": [ ... ],
    "report": "krudo/briefs/b_a1b2c3d4e5f6.json"
  }

  Next steps:
    krudo brief answer <brief> "<your words>"
    krudo brief agree <brief> requirements`,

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
