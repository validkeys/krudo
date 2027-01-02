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
  read as readBrief,
  save as saveBrief,
  archivedNote,
  toRequirements,
  toQuestions,
  type Brief,
  type Requirement,
  type Round
} from './briefstore.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { askedOnly, askingAnalyst, askingText, weighBrief, type Sufficiency } from './sufficiency.js'
import { undoFiles, type AppliedEntry } from './apply.js'
import { answerRules } from './ai.js'
import type { BriefResult } from './brief.js'

// ---------------------------------------------------------------------------
// answerVerb
// ---------------------------------------------------------------------------

/**
 * The verb for `krudo answer`.
 *
 * Reads the brief, appends a user round, re-runs the Analyst with all rounds
 * so far, and saves the updated requirements and questions.
 *
 * On a gap-check brief (an Author refusal landed there) the words are kept as
 * a correction for the Author: the Analyst is not run, and the next generate
 * carries them.
 *
 * Not registered until m7-009; until then tests call `answerCmd.main` directly.
 */
export const answerVerb: Verb<BriefResult> = {
  name: 'answer',
  daemon: 'start',

  run: async (args, cwd, context?: import('./verb.js').VerbContext): Promise<VerbResult<BriefResult>> => {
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

    const briefId = positionals[0]
    if (!briefId) {
      throw new UsageError({ message: 'answer requires a brief id' })
    }

    // Read the answer text: positional, --file, or stdin.
    let answerText: string
    const fileArg = values['file'] as string | undefined
    const textPositional = positionals[1]

    if (fileArg !== undefined) {
      try {
        answerText = readFileSync(fileArg, 'utf8').trim()
      } catch (e) {
        const exit = 1 as const
        const msg = `could not read ${fileArg}: ${e instanceof Error ? e.message : String(e)}`
        return { exit, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
      }
    } else if (textPositional === '-') {
      answerText = await readStdin()
    } else if (textPositional !== undefined) {
      answerText = textPositional
    } else {
      throw new UsageError({
        message: 'answer text is required: pass it as a second argument, --file=<path>, or - for stdin'
      })
    }

    if (!answerText.trim()) {
      throw new UsageError({ message: 'answer text must not be empty' })
    }

    // Resolve workspace.
    const root = values['root'] as string | undefined
    let workspace: Awaited<ReturnType<typeof resolveWorkspace.prototype.pipe>>
    try {
      workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root }))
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

    // Read the brief.
    const brief = readBrief(pkg.path, briefId)
    if (brief === undefined) {
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: [`krudo: no brief ${briefId} here\n\nTo start a new brief: krudo brief "<text>"`]
      }
    }

    // An archived brief is kept for the record, but krudo never acts on it.
    const archived = archivedNote(brief)
    if (archived !== undefined) {
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${archived}`] }
    }

    // A refactor brief takes no answers: there are no questions and no
    // Analyst to clarify, whatever state the brief is in. The gate is the
    // suite staying green, and the only step is generate.
    if (brief.kind === 'refactor') {
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: [`krudo: a refactor brief takes no answers\n  Run: krudo brief generate ${briefId}`]
      }
    }

    // A gap-check brief holds the Author's refusal. Running the Analyst here
    // would wipe the agreed requirements and restart the interview (the
    // guard's reason below), so the words are only kept as a round: the next
    // generate carries the correction to the Author.
    if (brief.state === 'gap-check') {
      const lastQuestionAt =
        brief.questions.length > 0
          ? new Date(brief.questions[brief.questions.length - 1]!.askedAt).getTime()
          : new Date(brief.openedAt).getTime()
      const now = new Date()
      const afterMs = Math.max(0, now.getTime() - lastQuestionAt)
      // A round sent with channel 'agent' is the main agent relaying the
      // user's words: it is recorded as by 'user' with relayedBy 'agent'.
      const userRound: Round = {
        at: now.toISOString(),
        by: 'user',
        text: answerText,
        afterMs,
        ...(context?.channel === 'agent' ? { relayedBy: 'agent' } : {})
      }
      const correctedBrief: Brief = { ...brief, rounds: [...brief.rounds, userRound] }
      const briefFilePath = saveBrief(pkg.path, correctedBrief)
      const briefFileRelative = relative(workspace.root, briefFilePath)

      return {
        exit: 0,
        result: {
          ...emptyResult(),
          brief: briefId,
          state: 'gap-check',
          report: briefFileRelative
        } as unknown as BriefResult,
        text: [
          `Brief ${briefId}: your correction was kept.`,
          ``,
          `Run \`krudo brief generate ${briefId}\` — the Author follows it.`
        ].join('\n'),
        diagnostics: []
      }
    }

    // Guard: answer is only meaningful in the requirements stage.
    // Other states have their own next commands; running the Analyst on them
    // would wipe agreed requirements and restart the interview.
    if (brief.state !== 'requirements' && brief.state !== 'proposed' && brief.state !== 'frozen') {
      const nextHint: Record<string, string> = {
        agreed: `krudo brief generate ${briefId}`,
        generating: `krudo brief generate ${briefId}`,
        closed: `krudo brief list`
      }
      const next = nextHint[brief.state] ?? `krudo brief list`
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: [
          `krudo: this brief is in "${brief.state}" state — answer is only for the requirements stage.\n  Next: ${next}`
        ]
      }
    }

    // A rules brief is answered by the rulesmith, not the Analyst: the words
    // join the interview, and it either asks the next questions or writes the
    // testing-rules page.
    if (brief.kind === 'rules') {
      return (await answerRules(
        pkg.path,
        workspace.root,
        brief,
        answerText,
        {},
        context
      )) as unknown as VerbResult<BriefResult>
    }

    // A brief in state `proposed` means the user is declining tests.
    // The words become a round for the Author's next run.
    // Applied files are undone, applied is emptied, state goes back to agreed.
    if (brief.state === 'proposed') {
      const now = new Date()
      const declineRound: Round = {
        at: now.toISOString(),
        by: 'user',
        text: answerText,
        afterMs: 0
      }

      // Undo the applied files.
      const appliedPaths = brief.applied as ReadonlyArray<string>
      if (appliedPaths.length > 0) {
        // Reconstruct AppliedEntry records from the stored paths for undoFiles.
        // We need barrel lines too; we can read the barrel and find them.
        // Simpler: use the barrel text to find the line for each path.
        const { readFileSync: readFs, existsSync } = await import('node:fs')
        const { join } = await import('node:path')
        const barrelPath = join(pkg.path, 'krudo', 'index.ts')
        const barrelText = existsSync(barrelPath) ? readFs(barrelPath, 'utf8') : ''

        const appliedEntries: ReadonlyArray<AppliedEntry> = appliedPaths.map((p) => {
          // Find the barrel line for this path.
          const jsPath = p.replace(/^krudo\//, './').replace(/\.ts$/, '.js')
          const lineMatch = barrelText.split('\n').find((l) => l.includes(jsPath))
          return {
            path: p,
            action: 'create' as const,
            exportName: '',
            barrelLine: lineMatch ?? ''
          }
        })

        undoFiles(pkg.path, appliedEntries)
      }

      const declinedBrief: Brief = {
        ...brief,
        state: 'agreed',
        rounds: [...brief.rounds, declineRound],
        applied: []
      }
      const briefFilePath = saveBrief(pkg.path, declinedBrief)
      const briefFileRelative = relative(workspace.root, briefFilePath)

      return {
        exit: 0,
        result: {
          ...emptyResult(),
          brief: briefId,
          state: 'agreed',
          report: briefFileRelative
        } as unknown as BriefResult,
        text: [
          `Brief ${briefId}: tests declined.`,
          ``,
          `Your words have been kept. Run \`krudo brief generate ${briefId}\` to try again.`
        ].join('\n'),
        diagnostics: []
      }
    }

    // Record the time the last question was asked.
    const lastQuestionAt =
      brief.questions.length > 0
        ? new Date(brief.questions[brief.questions.length - 1]!.askedAt).getTime()
        : new Date(brief.openedAt).getTime()
    const now = new Date()
    const afterMs = Math.max(0, now.getTime() - lastQuestionAt)

    // Append a user round.
    // A round sent with channel 'agent' is the main agent relaying the user's
    // words: it is recorded as by 'user' with relayedBy 'agent', not as the
    // agent answering for the user.
    const userRound: Round = {
      at: now.toISOString(),
      by: 'user',
      text: answerText,
      afterMs,
      ...(context?.channel === 'agent' ? { relayedBy: 'agent' } : {})
    }
    const updatedRounds = [...brief.rounds, userRound]

    // Map rounds back to Q&A pairs for the Analyst.
    // When the user's answer exactly matches one of the options offered for
    // that question (ignoring case and trailing "(Recommended)"), annotate
    // it so the Analyst knows this was a direct option selection and treats
    // it as fully resolved rather than rephrasing the question.
    const qaRounds: Array<{ question: string; answer: string }> = []
    for (let i = 0; i < updatedRounds.length - 1; i++) {
      const round = updatedRounds[i]!
      const next = updatedRounds[i + 1]
      if (round.by === 'agent' && next?.by === 'user') {
        const rawAnswer = next.text
        // Find the matching question by text to get its options.
        const matchedQuestion = brief.questions.find((q) => q.text === round.text)
        let answer = rawAnswer
        if (matchedQuestion?.options !== undefined && matchedQuestion.options.length > 0) {
          const normalise = (s: string) =>
            s
              .replace(/\s*\(Recommended\)\s*$/i, '')
              .trim()
              .toLowerCase()
          const normAnswer = normalise(rawAnswer)
          const matched = matchedQuestion.options.find((o) => normalise(o.label) === normAnswer)
          if (matched !== undefined) {
            // Annotate so the Analyst treats this as a resolved option selection.
            answer = `${rawAnswer} [selected option: "${matched.label}"]`
          }
        }
        qaRounds.push({ question: round.text, answer })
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

    // Weigh the brief with the new round: is there enough information to write
    // requirements? When there is not, the Analyst is asked for questions only.
    const briefWithRounds: Brief = { ...brief, rounds: updatedRounds }
    let weighed: Sufficiency
    try {
      weighed = await weighBrief({ index: idx, pkgPath: pkg.path, brief: briefWithRounds })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }
    const role = weighed.verdict === 'ask' ? askingAnalyst(weighed.missing) : analyst
    const filesRead = weighed.files.map((file) => file.path)

    // Build the role context, with what was read for the brief.
    let ctxResult: Awaited<ReturnType<typeof roleContext>>
    try {
      ctxResult = await roleContext(
        { index: idx, pkgPath: pkg.path, brief: briefWithRounds, tags: [], files: weighed.files },
        role
      )
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { exit: 1, result: emptyResult(), text: '', diagnostics: [`krudo: ${msg}`] }
    }

    // Re-run the Analyst with all rounds.
    const proposal = await Effect.runPromise(
      runRole(
        role,
        {
          dictionary: ctxResult.dictionary,
          existingGivens: givenNames(idx),
          codeDigest: ctxResult.code,
          rounds: qaRounds
        },
        ctxResult.context,
        modelPort
      )
    )

    // A frozen brief that is answered is being amended: a new requirement the
    // user asks for mid-build. The requirements already agreed stay, and the
    // Analyst's proposals join them as amendments the user has not agreed
    // yet, so the brief goes back to requirements for the user to agree them.
    // When krudo still needs answers first, the brief stays frozen and keeps
    // its requirements.
    if (brief.state === 'frozen') {
      if (proposal.status === 'refused') {
        const reasons = proposal.reasons
        const reasonText = reasons.map((r) => `  - ${r}`).join('\n')
        return {
          exit: 1,
          result: emptyResult(),
          text: '',
          diagnostics: [
            `krudo: the Analyst refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${reasonText}`
          ]
        }
      }

      const output = proposal.output!

      if (weighed.verdict === 'ask') {
        const { questions: askedQuestions, overlapping, unanswered } = askedOnly(proposal, weighed.missing, now)
        const agentRoundText = askedQuestions.length > 0 ? askedQuestions.map((q) => q.text).join('\n') : ''
        const allRounds = agentRoundText
          ? [...updatedRounds, { at: now.toISOString(), by: 'agent' as const, text: agentRoundText, afterMs: 0 }]
          : updatedRounds
        const stillFrozenBrief: Brief = {
          ...briefWithRounds,
          amendment: true,
          rounds: allRounds,
          questions: askedQuestions
        }
        const reportRelative = relative(workspace.root, saveBrief(pkg.path, stillFrozenBrief))
        return {
          exit: 0,
          result: {
            brief: stillFrozenBrief.id,
            state: stillFrozenBrief.state,
            requirements: [],
            openQuestions: askedQuestions,
            overlapping,
            filesRead,
            ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
            report: reportRelative
          },
          text: askingText({
            brief: stillFrozenBrief.id,
            questions: askedQuestions,
            filesRead,
            report: reportRelative,
            happened: `Brief ${stillFrozenBrief.id} is frozen; your words were kept and krudo needs more before it can propose the amendment.`
          }),
          diagnostics: unanswered === undefined ? [] : [`krudo: ${unanswered}`]
        }
      }

      // Keep every requirement agreed before the freeze; drop proposals that
      // repeat one by name, and number the rest after them.
      const kept = brief.requirements
      const keptNames = new Set(kept.map((r) => r.name))
      const maxN = kept.length > 0 ? Math.max(...kept.map((r) => r.n)) : 0
      const amendmentReqs = toRequirements(output)
        .filter((r) => !keptNames.has(r.name))
        .map((r, i): Requirement => ({ ...r, n: maxN + i + 1, amendment: true }))

      const questions = toQuestions(output, now)
      const agentRoundText = questions.length > 0 ? questions.map((q) => q.text).join('\n') : ''
      const allRounds = agentRoundText
        ? [...updatedRounds, { at: now.toISOString(), by: 'agent' as const, text: agentRoundText, afterMs: 0 }]
        : updatedRounds

      const amendedBrief: Brief = {
        ...briefWithRounds,
        amendment: true,
        // Only reset to requirements when the Analyst produced genuinely new
        // requirements. If amendmentReqs is empty the answer was a correction
        // to the Author's approach (e.g. "use this feature file, not a new
        // one") — the requirements list hasn't changed, so the brief stays
        // frozen and the correction is kept as context for the next generate.
        state: amendmentReqs.length > 0 ? 'requirements' : briefWithRounds.state,
        rounds: allRounds,
        requirements: [...kept, ...amendmentReqs],
        questions
      }

      const reportRelative = relative(workspace.root, saveBrief(pkg.path, amendedBrief))

      const textLines: Array<string> = [
        amendmentReqs.length > 0
          ? `Brief ${amendedBrief.id} is frozen; your words open an amendment.`
          : `Brief ${amendedBrief.id}: correction recorded — no new requirements. Run generate to apply it.`,
        ''
      ]
      if (filesRead.length > 0) {
        textLines.push(`Read for this brief: ${filesRead.join(', ')}`, '')
      }
      if (amendmentReqs.length > 0) {
        textLines.push('New requirements, not agreed yet:')
        for (const req of amendmentReqs) {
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
      textLines.push(`Report: ${reportRelative}`)
      textLines.push('')
      textLines.push(`Next steps:`)
      if (amendmentReqs.length > 0) {
        textLines.push(`  krudo brief agree ${amendedBrief.id} requirements`)
      } else {
        textLines.push(`  krudo brief generate ${amendedBrief.id}`)
      }

      return {
        exit: 0,
        result: {
          brief: amendedBrief.id,
          state: amendedBrief.state,
          requirements: amendmentReqs,
          openQuestions: questions,
          overlapping: output.overlapping,
          filesRead,
          ruleOverrides: ctxResult.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
          report: reportRelative
        },
        text: textLines.join('\n'),
        diagnostics: []
      }
    }

    // An `ask` verdict keeps no requirement, whatever the Analyst returned, and
    // saves the brief with the questions; the user's next answer goes on from there.
    if (weighed.verdict === 'ask') {
      const { questions, overlapping, unanswered } = askedOnly(proposal, weighed.missing, now)
      const agentRoundText = questions.length > 0 ? questions.map((q) => q.text).join('\n') : ''
      const allRounds = agentRoundText
        ? [...updatedRounds, { at: now.toISOString(), by: 'agent' as const, text: agentRoundText, afterMs: 0 }]
        : updatedRounds
      const updatedBrief: Brief = { ...briefWithRounds, rounds: allRounds, requirements: [], questions }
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
          happened: `Brief ${updatedBrief.id} updated.`
        }),
        diagnostics: unanswered === undefined ? [] : [`krudo: ${unanswered}`]
      }
    }

    if (proposal.status === 'refused') {
      const reasons = proposal.reasons
      const reasonText = reasons.map((r) => `  - ${r}`).join('\n')
      return {
        exit: 1,
        result: emptyResult(),
        text: '',
        diagnostics: [
          `krudo: the Analyst refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${reasonText}`
        ]
      }
    }

    const output = proposal.output!
    const requirements = toRequirements(output)
    const questions = toQuestions(output, now)

    // The Analyst's fresh list replaces the one on the brief. At this point
    // brief.state is always 'requirements' (all other states are guarded above),
    // so backToRequirements is always false and no proposals need passing over.
    const backToRequirements = false
    const proposalsPast = backToRequirements
      ? (briefWithRounds.proposals as ReadonlyArray<{ status: string }>).map((p) =>
          p.status === 'pending'
            ? {
                ...p,
                status: 'passed-over' as const,
                passedOverAt: now.toISOString(),
                passedOverReason: 'The requirements were redrawn by a later answer.'
              }
            : p
        )
      : briefWithRounds.proposals

    // Append the agent's round with the new questions.
    const agentRoundText = questions.length > 0 ? questions.map((q) => q.text).join('\n') : ''
    const allRounds = agentRoundText
      ? [...updatedRounds, { at: now.toISOString(), by: 'agent' as const, text: agentRoundText, afterMs: 0 }]
      : updatedRounds

    // Save the updated brief.
    const updatedBrief: Brief = {
      ...briefWithRounds,
      state: backToRequirements ? 'requirements' : briefWithRounds.state,
      rounds: allRounds,
      requirements,
      questions,
      proposals: proposalsPast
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

    const textLines: Array<string> = [`Brief ${updatedBrief.id} updated.`, '']
    if (backToRequirements) {
      textLines.push('The requirements were redrawn: the goalposts go back to the start.', '')
    }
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

/** `krudo answer`: add a user round to a brief and re-run the Analyst. */
export const answerCmd: Command = {
  name: 'answer',
  summary: "Answer the Analyst's questions and get updated requirements",

  help: `krudo brief answer: add your answer to a brief and re-run the Analyst

The Analyst asks what it cannot determine from the brief alone. You answer
round by round. The main agent relays the words as written; it never answers
for you. Calls the model: to weigh whether the brief now knows enough, then
for the Analyst.

Before the Analyst runs again, krudo decides whether it now knows enough to
write requirements. If the code would supply what is missing, krudo reads the
files it needs (whole, within limits) and decides again. If only you can
supply what is missing, it asks for that instead of inventing requirements,
and your next answer goes on from there.

A brief in the state "proposed" means you are deciding about the generated
tests (m8): use krudo brief agree to accept or krudo brief answer to revise.

A brief in the state "gap-check" (an Author refusal landed there) takes your
words as a correction: they are kept for the next krudo brief generate, and
no requirements change.

The brief is read at the krudo root: the repository is one unit, and krudo
keeps one folder, krudo/, at its root. --root names it, as a path
relative to the current directory.

Usage:
  krudo brief answer <brief> "<text>"
  krudo brief answer <brief> --file=<path>
  krudo brief answer <brief> -

Options:
  <brief>            The brief id (e.g. b_a1b2c3d4e5f6)
  "<text>"           Your answer, as a positional argument
  --file=<path>      Read the answer from a file
  -                  Read the answer from stdin
  --root <dir>       The krudo root. Default: found upward from the current directory
  --json             Print JSON instead of text
  -h, --help         Show what this command does

Exit codes:
  0  The brief was updated: with requirements, or with the questions krudo needs answered first
  1  Brief not found, Analyst refused, the brief could not be weighed, or no model is configured
  2  Usage error (brief id missing, answer missing)

Example:
  $ krudo brief answer b_a1b2c3d4e5f6 "No, only signed-in shoppers" --json
  {
    "brief": "b_a1b2c3d4e5f6",
    "state": "requirements",
    "requirements": [ ... ],
    "openQuestions": [ ... ],
    "filesRead": [ ... ]
  }`,

  main: async (args, cwd) => {
    const json = args.includes('--json')
    if (args.includes('--help') || args.includes('-h')) {
      process.stdout.write(answerCmd.help + '\n')
      return 0
    }
    try {
      const result = await answerVerb.run(args, cwd)
      return emit(result, json)
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${answerCmd.help}`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }
}
