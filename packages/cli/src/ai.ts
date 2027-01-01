import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { runRole, rules, renderRulesInput, type ModelPort, type RulesInput, type RulesOutput } from '@krudo/agents'
import { type Command, err, runEffect, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace, type Workspace } from './workspace.js'
import { list as listBriefs, open as openBrief, save as saveBrief, type Brief } from './briefstore.js'
import { patternsOf, strictnessOf } from './patterns.js'
import { PROJECT_RULES_SECTIONS } from './projectrules.js'
import { modelPort as realModelPort } from './roleport.js'
import type { VerbContext } from './verb.js'

// ---------------------------------------------------------------------------
// The rules page: what is there, and what is missing
// ---------------------------------------------------------------------------

/** The status of one section of the testing-rules page. */
export type RulesSectionStatus = 'ok' | 'empty' | 'missing'

/** One section of the testing-rules page, next to its status. */
export interface AssessedSection {
  /** The heading text (without the `## ` prefix). */
  readonly title: string
  /** `missing` when the page has no such heading; `empty` when only the scaffold guidance sits under it; `ok` otherwise. */
  readonly status: RulesSectionStatus
}

/**
 * Splits a page's text into its `## ` sections, in order.
 * Pure: returns heading and body pairs, no filesystem.
 */
const splitSections = (text: string): ReadonlyArray<{ readonly title: string; readonly body: string }> => {
  const lines = text.split('\n')
  const sections: Array<{ title: string; body: string }> = []
  let current: { title: string; body: string } | undefined
  for (const line of lines) {
    const match = /^## (.+)$/.exec(line)
    if (match !== null) {
      if (current !== undefined) sections.push(current)
      current = { title: match[1]!.trim(), body: '' }
    } else if (current !== undefined) {
      current.body += `${line}\n`
    }
  }
  if (current !== undefined) sections.push(current)
  return sections
}

/**
 * Assesses the testing-rules page against krudo's canonical sections.
 * A page that does not exist makes every section missing. A section whose
 * body holds nothing but the scaffold's guidance line is empty. Pure.
 */
export const assessRulesPage = (pageText: string | undefined): ReadonlyArray<AssessedSection> => {
  const found =
    pageText === undefined ? new Map<string, string>() : new Map(splitSections(pageText).map((s) => [s.title, s.body]))
  return PROJECT_RULES_SECTIONS.map((s) => {
    const body = found.get(s.title)
    if (body === undefined) return { title: s.title, status: 'missing' as const }
    // The scaffold writes the guidance line, and nothing else, under the heading.
    const remainder = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== s.guidance)
      .join('\n')
    return { title: s.title, status: remainder.length === 0 ? ('empty' as const) : ('ok' as const) }
  })
}

/**
 * Fills section bodies into a page's text: a section the page already has
 * keeps its heading and the text around it, only its body is replaced; a
 * section the page lacks is appended at the end. Pure.
 */
export const fillSections = (pageText: string, bodies: ReadonlyArray<{ name: string; body: string }>): string => {
  let out = pageText
  const appended: Array<string> = []
  for (const { name, body } of bodies) {
    const start = out.indexOf(`## ${name}`)
    if (start === -1) {
      appended.push(`## ${name}\n\n${body.trim()}\n`)
      continue
    }
    const headingEnd = start + `## ${name}`.length
    const next = out.indexOf('\n## ', headingEnd)
    const before = out.slice(0, headingEnd)
    const after = next === -1 ? '' : out.slice(next)
    out = `${before}\n\n${body.trim()}\n\n${after.startsWith('\n') ? after.slice(1) : after}`
  }
  if (appended.length > 0) {
    out = out.trimEnd() + '\n\n' + appended.join('\n')
  }
  return out
}

// ---------------------------------------------------------------------------
// RulesResult — what the verbs return
// ---------------------------------------------------------------------------

/** The JSON result of the ai verbs. */
export interface RulesResult {
  /** The path of the rules page, relative to the krudo root. */
  readonly page: string
  /** One row per canonical section, with its status. */
  readonly sections: ReadonlyArray<AssessedSection>
  /** How many sections still need writing. */
  readonly gaps: number
  /** The rules brief driving the interview, when one is open. */
  readonly brief?: string | undefined
  /** The brief's state, when a brief is open. */
  readonly state?: Brief['state'] | undefined
  /** The questions waiting for the user, when the rulesmith asked. */
  readonly questions?: ReadonlyArray<{ readonly section: string; readonly text: string }> | undefined
  /** The section titles written, when the rulesmith wrote. */
  readonly written?: ReadonlyArray<string> | undefined
  /** What to do next. */
  readonly next: string
  /** The path of the brief file, relative to the krudo root. */
  readonly report: string
}

// ---------------------------------------------------------------------------
// makeAi — the seam tests inject into
// ---------------------------------------------------------------------------

/** The external dependencies the ai verbs need. Tests pass a scripted port. */
export interface AiDeps {
  /** The seam to the model. Default: the real one. */
  readonly modelPort?: ModelPort | undefined
}

const emptyResult = (): RulesResult => ({
  page: '',
  sections: [],
  gaps: 0,
  next: '',
  report: ''
})

const errResult = (exit: 1 | 2, message: string): VerbResult<RulesResult> => ({
  exit,
  result: emptyResult(),
  text: '',
  diagnostics: [message]
})

/** Builds Q&A pairs from a brief's rounds, as the Analyst's loop does. */
const qaRounds = (rounds: Brief['rounds']): ReadonlyArray<{ question: string; answer: string }> => {
  const pairs: Array<{ question: string; answer: string }> = []
  for (let i = 0; i < rounds.length - 1; i++) {
    const round = rounds[i]!
    const next = rounds[i + 1]
    if (round.by === 'agent' && next?.by === 'user') pairs.push({ question: round.text, answer: next.text })
  }
  return pairs
}

/** The workspace shape the verbs need, resolved once. */
interface Resolved {
  readonly root: string
  readonly pkgPath: string
  readonly pagePath: string
  readonly pageRelative: string
  readonly pageText: string | undefined
}

const resolveRoot = async (cwd: string, root?: string): Promise<Resolved | VerbResult<RulesResult>> => {
  let workspace: Workspace
  try {
    workspace = await runEffect(resolveWorkspace({ start: cwd, root }))
  } catch (e) {
    return errResult(1, `krudo: ${e instanceof Error ? e.message : String(e)}`)
  }
  const pkgPath = workspace.packages[0]?.path ?? workspace.root
  const pagePath = join(workspace.root, 'krudo', 'AGENTS.md')
  const pageText = existsSync(pagePath) ? readFileSync(pagePath, 'utf8') : undefined
  return {
    root: workspace.root,
    pkgPath,
    pagePath,
    pageRelative: relative(workspace.root, pagePath),
    pageText
  }
}

/** Runs the rulesmith for one turn with the given input. */
const runRulesmith = async (
  deps: AiDeps,
  input: RulesInput
): Promise<{
  status: 'proposed' | 'refused'
  output: RulesOutput | undefined
  reasons: ReadonlyArray<string>
  attempts: number
}> => {
  const proposal = await runEffect(
    runRole(rules, input, `${rules.instructions}\n\n${renderRulesInput(input)}`, deps.modelPort ?? realModelPort)
  )
  return {
    status: proposal.status,
    output: proposal.output,
    reasons: proposal.reasons,
    attempts: proposal.attempts
  }
}

/** Writes section bodies into the rules page on disk. */
const writePage = (pagePath: string, pageText: string | undefined, output: RulesOutput): void => {
  const base =
    pageText ??
    `# How this project tests\n\nThis page is how the project tests. Every agent reads it before writing or judging a claim.\n`
  writeFileSync(
    pagePath,
    fillSections(
      base,
      output.sections.map((s) => ({ name: s.name, body: s.body }))
    )
  )
}

/** Saves an agent round asking the given questions. */
const askRound = (
  brief: Brief,
  pkgPath: string,
  questions: ReadonlyArray<{ section: string; text: string }>,
  now: Date
): Brief => {
  const saved: Brief = {
    ...brief,
    rounds: [
      ...brief.rounds,
      {
        at: now.toISOString(),
        by: 'agent' as const,
        text: questions.map((q) => q.text).join('\n'),
        afterMs: 0
      }
    ]
  }
  saveBrief(pkgPath, saved)
  return saved
}

// ---------------------------------------------------------------------------
// The verbs
// ---------------------------------------------------------------------------

/** Parses the shared options both verbs take. */
const parseArgs_ = (args: ReadonlyArray<string>): { values: Record<string, unknown>; positionals: Array<string> } => {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { root: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    }) as { values: Record<string, unknown>; positionals: Array<string> }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

/** `krudo setup ai check`: what the testing-rules page is missing. */
export const makeAiCheckVerb = (deps: AiDeps = {}): Verb<RulesResult> => ({
  name: 'ai_check',
  run: async (args, cwd): Promise<VerbResult<RulesResult>> => {
    void deps
    void parseArgs_(args)
    const resolved = await resolveRoot(cwd)
    if ('diagnostics' in resolved) return resolved
    const sections = assessRulesPage(resolved.pageText)
    const gaps = sections.filter((s) => s.status !== 'ok')
    // The Author reads the House rules too: when the package's tsconfig turns
    // on the strictness flag that most often bites generated claims, point at
    // the section where the project's indexing pattern belongs. Text only —
    // the RulesResult shape stays as it is.
    const strictness = strictnessOf(resolved.pkgPath)
    const indexingHint =
      strictness !== undefined && strictness.includes('noUncheckedIndexedAccess')
        ? `Your tsconfig sets noUncheckedIndexedAccess: record the project's indexing pattern (length assertion, then a non-null assertion like parsed.errors[0]!) in the House rules section of ${resolved.pageRelative} so the Author follows it.`
        : undefined
    if (gaps.length === 0) {
      return {
        exit: 0,
        result: {
          page: resolved.pageRelative,
          sections,
          gaps: 0,
          next: 'Nothing to do: every section of the rules page holds content.',
          report: ''
        },
        text:
          `krudo setup ai check: the rules page is complete — all ${sections.length} sections hold content.` +
          (indexingHint === undefined ? '' : `\n\n${indexingHint}`),
        diagnostics: []
      }
    }
    const list = gaps.map((s) => `  ${s.title} — ${s.status}`).join('\n')
    return {
      exit: 1,
      result: {
        page: resolved.pageRelative,
        sections,
        gaps: gaps.length,
        next: `Run krudo setup ai setup-rules to fill them through a guided interview.`,
        report: ''
      },
      text: [
        `krudo setup ai check: ${gaps.length} section${gaps.length === 1 ? '' : 's'} of the rules page need${gaps.length === 1 ? 's' : ''} writing.`,
        '',
        list,
        '',
        `The Author reads this page before writing claims; empty sections are why it guesses. Run krudo setup ai setup-rules to fill them through a guided interview.`,
        ...(indexingHint === undefined ? [] : ['', indexingHint])
      ].join('\n'),
      diagnostics: []
    }
  }
})

/** `krudo setup ai setup-rules`: interview the user, then write the missing sections. */
export const makeAiSetupRulesVerb = (deps: AiDeps = {}): Verb<RulesResult> => ({
  name: 'ai_setup_rules',
  run: async (args, cwd): Promise<VerbResult<RulesResult>> => {
    const { positionals } = parseArgs_(args)
    if (positionals.length > 0) {
      return errResult(2, `krudo setup ai setup-rules takes no positional arguments`)
    }
    const resolved = await resolveRoot(cwd)
    if ('diagnostics' in resolved) return resolved
    const sections = assessRulesPage(resolved.pageText)
    const gaps = sections.filter((s) => s.status !== 'ok')
    if (gaps.length === 0) {
      return {
        exit: 0,
        result: {
          page: resolved.pageRelative,
          sections,
          gaps: 0,
          next: 'Nothing to do: the rules page is complete.',
          report: ''
        },
        text: `krudo setup ai setup-rules: the rules page is already complete — nothing to interview about.`,
        diagnostics: []
      }
    }

    // Resume the open rules brief, or open one. No Analyst runs on it: the
    // rulesmith owns this brief's rounds.
    const openRules = listBriefs(resolved.pkgPath).find((b) => b.kind === 'rules' && b.state !== 'closed')
    const now = new Date()
    const opened = openRules ?? {
      ...openBrief(resolved.pkgPath, 'The testing rules page', now),
      kind: 'rules' as const
    }
    const brief: Brief = opened
    saveBrief(resolved.pkgPath, brief)
    const briefRelative = relative(resolved.root, join(resolved.pkgPath, 'krudo', 'briefs', `${brief.id}.json`))

    const patterns = await patternsOf(resolved.pkgPath)
    const input: RulesInput = {
      sections: gaps.map((g) => {
        const canonical = PROJECT_RULES_SECTIONS.find((s) => s.title === g.title)
        return {
          title: g.title,
          guidance: canonical?.guidance ?? '',
          expects: canonical?.expects
        }
      }),
      patterns,
      rounds: qaRounds(brief.rounds)
    }

    const proposal = await runRulesmith(deps, input)
    if (proposal.status === 'refused' || proposal.output === undefined) {
      return errResult(
        1,
        `krudo: the rulesmith refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`
      )
    }

    return finishRulesTurn(resolved, brief, pkgPathOf(resolved), proposal.output, briefRelative)
  }
})

const pkgPathOf = (resolved: Resolved): string => resolved.pkgPath

/** Settles one rulesmith turn: ask (save the round) or write (fill the page, close the brief). */
const finishRulesTurn = (
  resolved: Resolved,
  brief: Brief,
  pkgPath: string,
  output: RulesOutput,
  briefRelative: string
): VerbResult<RulesResult> => {
  const now = new Date()
  if (output.questions.length > 0) {
    const asked = askRound(brief, pkgPath, output.questions, now)
    const list = output.questions.map((q) => `  [${q.section}] ${q.text}`).join('\n')
    return {
      exit: 0,
      result: {
        page: resolved.pageRelative,
        sections: assessRulesPage(resolved.pageText),
        gaps: assessRulesPage(resolved.pageText).filter((s) => s.status !== 'ok').length,
        brief: asked.id,
        state: asked.state,
        questions: output.questions,
        next: `krudo brief answer ${asked.id} "<your words>"`,
        report: briefRelative
      },
      text: [
        `Brief ${asked.id}: ${output.questions.length} question${output.questions.length === 1 ? '' : 's'} about the rules page.`,
        '',
        list,
        '',
        `Relay them to the user, then run krudo brief answer ${asked.id} "<the user's words>".`
      ].join('\n'),
      diagnostics: []
    }
  }

  // Write mode: fill the page, close the rules brief.
  writePage(resolved.pagePath, resolved.pageText, output)
  const closed: Brief = { ...brief, state: 'closed' as const }
  saveBrief(pkgPath, closed)
  const written = output.sections.map((s) => s.name)
  const after = assessRulesPage(readFileSync(resolved.pagePath, 'utf8'))
  const gapsLeft = after.filter((s) => s.status !== 'ok').length
  return {
    exit: gapsLeft > 0 ? 1 : 0,
    result: {
      page: resolved.pageRelative,
      sections: after,
      gaps: gapsLeft,
      brief: closed.id,
      state: closed.state,
      written,
      next:
        gapsLeft > 0
          ? `Run krudo setup ai setup-rules again: ${gapsLeft} section(s) still need writing.`
          : `krudo setup ai check to confirm.`,
      report: briefRelative
    },
    text: [
      `Brief ${closed.id}: the rules page is written.`,
      '',
      ...written.map((w) => `  ${w}`),
      '',
      gapsLeft > 0
        ? `${gapsLeft} section(s) still need writing: run krudo setup ai setup-rules again.`
        : `Run krudo setup ai check any time to see whether the page still holds everything.`
    ].join('\n'),
    diagnostics: []
  }
}

/**
 * One turn of the rules interview, reached through `krudo answer` on a rules
 * brief: the user's words join the rounds, and the rulesmith either asks the
 * next questions or writes the page.
 */
export const answerRules = async (
  pkgPath: string,
  root: string,
  brief: Brief,
  answerText: string,
  deps: AiDeps = {},
  context?: VerbContext
): Promise<VerbResult<RulesResult>> => {
  const pagePath = join(root, 'krudo', 'AGENTS.md')
  const pageText = existsSync(pagePath) ? readFileSync(pagePath, 'utf8') : undefined
  const pageRelative = relative(root, pagePath)
  const now = new Date()
  const afterMs =
    brief.rounds.length > 0
      ? Math.max(0, now.getTime() - new Date(brief.rounds[brief.rounds.length - 1]!.at).getTime())
      : 0
  const userRound = {
    at: now.toISOString(),
    by: 'user' as const,
    text: answerText,
    afterMs,
    ...(context?.channel === 'agent' ? { relayedBy: 'agent' as const } : {})
  }
  const withRound: Brief = { ...brief, rounds: [...brief.rounds, userRound] }

  const sections = assessRulesPage(pageText)
  const gaps = sections.filter((s) => s.status !== 'ok')
  const patterns = await patternsOf(pkgPath)
  const input: RulesInput = {
    sections: gaps.map((g) => {
      const canonical = PROJECT_RULES_SECTIONS.find((s) => s.title === g.title)
      return {
        title: g.title,
        guidance: canonical?.guidance ?? '',
        expects: canonical?.expects
      }
    }),
    patterns,
    rounds: qaRounds(withRound.rounds)
  }

  const proposal = await runRulesmith(deps, input)
  if (proposal.status === 'refused' || proposal.output === undefined) {
    // The user's words are kept as a round either way.
    saveBrief(pkgPath, withRound)
    return errResult(
      1,
      `krudo: the rulesmith refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`
    )
  }

  return finishRulesTurn(
    { root, pkgPath, pagePath, pageRelative, pageText },
    withRound,
    pkgPath,
    proposal.output,
    relative(root, join(pkgPath, 'krudo', 'briefs', `${brief.id}.json`))
  )
}

// ---------------------------------------------------------------------------
// makeAi — the command and the two verbs
// ---------------------------------------------------------------------------

/** Creates the `krudo ai` command with its two verbs. */
export const makeAi = (
  deps: AiDeps = {}
): { cmd: Command; checkVerb: Verb<RulesResult>; setupRulesVerb: Verb<RulesResult> } => {
  const checkVerb = makeAiCheckVerb(deps)
  const setupRulesVerb = makeAiSetupRulesVerb(deps)

  const cmd: Command = {
    name: 'ai',
    summary: 'Check the testing-rules page, or fill it through a guided interview',

    help: `krudo setup ai: the project's testing rules, checked and written

The Author reads krudo/AGENTS.md before it writes any claim. A section that
is missing or still holds only the scaffold's guidance line is why the Author
guesses — about which executors exist, what is never stubbed, how to drive
the app. krudo setup ai finds those gaps and fills them through a guided interview
whose questions reach you through the brief/answer loop you already use. The
check calls no model; the interview calls the model.

Usage:
  krudo setup ai check          what the rules page is missing or empty
  krudo setup ai setup-rules    interview, then write the missing sections

Options:
  --root <dir>   The krudo root; a package path is relative to the current
                 directory. Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show this help

Exit codes: 0 when nothing needs writing, 1 when sections are missing or a
  turn was refused, 2 for a usage error.

Example:
  $ krudo setup ai check
  krudo setup ai check: 4 sections of the rules page need writing.
  ...
  $ krudo setup ai setup-rules
  Brief b_a1b2c3d4e5f6: 4 questions about the rules page.
  ...
  $ krudo brief answer b_a1b2c3d4e5f6 "the executors are domain, api and browser; ..."`,

    main: async (args, cwd) => {
      const [sub, ...rest] = args
      if (sub === 'check') return emitCheck(checkVerb, rest, cwd)
      if (sub === 'setup-rules') return emitCheck(setupRulesVerb, rest, cwd)
      err(
        `krudo setup ai: expected "check" or "setup-rules"${sub === undefined ? '' : `, got "${sub}"`}\n\n${cmd.help}`
      )
      return 2
    }
  }

  return { cmd, checkVerb, setupRulesVerb }
}

/** Runs one verb in this process and emits its result. */
const emitCheck = async (verb: Verb<RulesResult>, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  const result = await verb.run(args, cwd)
  return emit(result, args.includes('--json'))
}
