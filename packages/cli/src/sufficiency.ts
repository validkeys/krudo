import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { Effect, Schema } from 'effect'
import { decide, ModelError, type DecisionLabel } from '@krudo/ai'
import { analyst, type AnalystInput, type AnalystOutput, type Proposal, type Role } from '@krudo/agents'
import type { Index } from './claims.js'
import type { CodeMap, MappedFile } from './codemap.js'
import { roleContext } from './rolecontext.js'
import type { Brief, Question } from './briefstore.js'

// ---------------------------------------------------------------------------
// What is read, and how much
// ---------------------------------------------------------------------------

/** The most files one brief has read for it. */
const MAX_FILES = 5

/** The most one file contributes to a brief's context, in characters. */
const FILE_MAX = 8_000

/** The most every file of a brief contributes together, in characters. */
const TOTAL_MAX = 24_000

/** One file read whole for a brief: its path, and as much of its text as the limits allowed. */
export interface ReadFile {
  /** The file's path relative to the krudo root, with forward slashes. */
  readonly path: string
  /** The file's text, cut at a limit with a last line that says so. */
  readonly text: string
}

// ---------------------------------------------------------------------------
// The decider
// ---------------------------------------------------------------------------

/**
 * What krudo concluded about a brief before any requirement is written. `files`
 * holds what was read for it, each with its text, so the Analyst's context can
 * carry what the decider read.
 */
export type Sufficiency =
  | { readonly verdict: 'enough'; readonly files: ReadonlyArray<ReadFile> }
  | { readonly verdict: 'ask'; readonly files: ReadonlyArray<ReadFile>; readonly missing: ReadonlyArray<string> }

/** The decider's instructions. */
const DECIDER_INSTRUCTIONS = `You decide whether krudo knows enough to write requirements for a brief.

What you know is below: the product's claims, a map of the code (its files, exports and routes), and the brief with the conversation so far.

Answer with one word:
- "enough": requirements can be written from this.
- "read": the code would supply what is missing. Name the files to read, whole: files that are in the map and whose text would supply what is missing. At most ${MAX_FILES}.
- "ask": only the user can supply what is missing: an unclear brief, a business rule, a preference.

Never invent a requirement.`

/**
 * The role the decider is asked under, so that it gets every layer the Analyst
 * gets. It borrows the Analyst's name: a role has one of the five names, and
 * the code map is built for every role but the Author. Its schema and gate are
 * dummies: nothing is generated, `decide` asks the question.
 */
const decider: Role<unknown, unknown> = {
  name: 'analyst',
  kind: 'judgment',
  instructions: DECIDER_INSTRUCTIONS,
  schema: Schema.Unknown,
  gate: () => []
}

/** The verdicts the decider chooses among, in the order krudo prefers them. */
const LABELS: ReadonlyArray<DecisionLabel> = [
  { label: 'enough', description: 'Requirements can be written from what krudo knows.' },
  { label: 'read', description: 'The code would supply what is missing. Name the files to read.' },
  { label: 'ask', description: 'Only the user can supply what is missing.' }
]

/** A file of the map in a few words: the routes it declares, then what it exports. */
const describe = (file: MappedFile): string => {
  const words: Array<string> = []
  if (file.endpoints.length > 0)
    words.push(file.endpoints.slice(0, 4).join(', ') + (file.endpoints.length > 4 ? ' …' : ''))
  const names = file.exports.map((entry) => entry.name)
  if (names.length > 0) words.push('exports ' + names.slice(0, 8).join(', ') + (names.length > 8 ? ' …' : ''))
  return words.length > 0 ? words.join('; ') : 'a source file krudo did not parse'
}

// ---------------------------------------------------------------------------
// readWhole — the files a verdict named, read whole
// ---------------------------------------------------------------------------

/** The real path of a file, or undefined when there is none. */
const realOf = (path: string): string | undefined => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * The first `allowed` characters of a file, and a last line that says so when
 * the file was cut. `kept` counts the file's characters alone, so the line
 * that says a file was cut is not charged to the limits. Undefined when the
 * file cannot be read. Only as many bytes are read as those characters can
 * take, so a large file is never loaded whole.
 */
const readStart = (absolute: string, allowed: number): { readonly text: string; readonly kept: number } | undefined => {
  let fd: number
  try {
    fd = openSync(absolute, 'r')
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    // A character takes at most four bytes in UTF-8, so this many bytes hold `allowed` characters.
    const bytes = Buffer.allocUnsafe(Math.min(size, allowed * 4))
    let read = 0
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, read)
      if (count === 0) break
      read += count
    }
    // A cut can split a character: the decoder holds an unfinished one back rather than inventing one.
    const whole = new TextDecoder('utf-8').decode(bytes.subarray(0, read), { stream: read < size })
    const cut = read < size || whole.length > allowed
    const text = whole.length > allowed ? whole.slice(0, allowed) : whole
    return { text: cut ? `${text}\n… (cut at ${allowed.toLocaleString('en-US')} characters)` : text, kept: text.length }
  } finally {
    closeSync(fd)
  }
}

/**
 * Reads the files a `read` verdict named, whole, within limits that keep one
 * brief's context small.
 *
 * Only a file the map shows is read, which leaves out every folder the map
 * skips. The path is resolved under the krudo root and must stay inside it, by
 * real path, so neither `..` nor a symlink can lead elsewhere. At most five
 * files are read, at most 8,000 characters of one and 24,000 of all together; a
 * file that is cut says so on its last line. A file that cannot be read is left
 * out.
 */
export const readWhole = (root: string, map: CodeMap, paths: ReadonlyArray<string>): ReadonlyArray<ReadFile> => {
  const shown = new Set(map.files.map((file) => file.path))
  const realRoot = realOf(root)
  if (realRoot === undefined) return []

  const files: Array<ReadFile> = []
  const read = new Set<string>()
  let used = 0
  for (const path of paths) {
    if (files.length >= MAX_FILES || used >= TOTAL_MAX) break
    if (!shown.has(path) || read.has(path)) continue
    read.add(path)
    const absolute = realOf(join(root, path))
    if (absolute === undefined || !absolute.startsWith(realRoot + sep)) continue
    const file = readStart(absolute, Math.min(FILE_MAX, TOTAL_MAX - used))
    if (file === undefined) continue
    files.push({ path, text: file.text })
    used += file.kept
  }
  return files
}

// ---------------------------------------------------------------------------
// weighBrief — the decision before any requirement is written
// ---------------------------------------------------------------------------

/**
 * Weighs a brief before any requirement is written: is there enough
 * information to write requirements?
 *
 * The decider is asked with every layer the Analyst gets. When it says `read`,
 * the files it names are read whole and it is asked once more, with them. A
 * second `read` counts as `ask`: one brief gets one read round, never more.
 * When it says `ask`, `missing` says what only the user can supply.
 *
 * Test-only shortcut: when KRUDO_MODEL_REPLAY is set and KRUDO_DECISION_REPLAY
 * is not, the brief is `enough` without asking, so the many tests that replay
 * only the Analyst keep their meaning. It applies under VITEST alone.
 */
export const weighBrief = async (source: { index: Index; pkgPath: string; brief: Brief }): Promise<Sufficiency> => {
  if (
    process.env.VITEST !== undefined &&
    process.env.KRUDO_MODEL_REPLAY !== undefined &&
    process.env.KRUDO_DECISION_REPLAY === undefined
  ) {
    return { verdict: 'enough', files: [] }
  }

  const weigh = async (files: ReadonlyArray<ReadFile> | undefined) => {
    const { context, map } = await roleContext({ ...source, tags: [], files }, decider)
    const offered = (map?.files ?? []).map((file) => ({ path: file.path, description: describe(file) }))
    const decision = await Effect.runPromise(
      decide({ prompt: context, verdict: LABELS, files: offered, maxFiles: MAX_FILES }).pipe(
        Effect.mapError((error: ModelError) => new Error(error.message))
      )
    )
    return { decision, map }
  }

  const first = await weigh(undefined)
  if (first.decision.verdict !== 'read') {
    return first.decision.verdict === 'ask'
      ? { verdict: 'ask', files: [], missing: first.decision.missing }
      : { verdict: 'enough', files: [] }
  }

  const files = first.map === undefined ? [] : readWhole(source.pkgPath, first.map, first.decision.files)
  const second = await weigh(files.length > 0 ? files : undefined)
  if (second.decision.verdict === 'enough') return { verdict: 'enough', files }
  return { verdict: 'ask', files, missing: second.decision.verdict === 'ask' ? second.decision.missing : [] }
}

// ---------------------------------------------------------------------------
// An `ask` verdict — the Analyst is asked for questions only
// ---------------------------------------------------------------------------

/** The why of every question krudo itself puts on a brief. */
const WHY = 'krudo needs this before it can write requirements'

/** The one question asked when neither the Analyst nor the decider said what is missing. */
export const FALLBACK_QUESTION = 'What would you like this work to achieve?'

/**
 * One question rendered for the user: the text, then its options with the
 * recommendation marked, then the reminder that their own words are always an
 * answer.
 */
export const renderQuestion = (question: {
  readonly id: string
  readonly text: string
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly recommended?: string
}): ReadonlyArray<string> => {
  const lines: Array<string> = [`  ${question.id}: ${question.text}`]
  if (question.options !== undefined && question.options.length > 0) {
    for (const option of question.options) {
      const isRecommended = option.label === question.recommended
      lines.push(
        `    - ${option.label}${isRecommended ? '  (Recommended)' : ''}${option.description !== undefined ? ` — ${option.description}` : ''}`
      )
    }
  }
  return lines
}

/**
 * The text of a brief krudo could not write requirements for. It opens with
 * what krudo needs to know and the questions, then says what became of the
 * brief. The next step is the user's answer: there is nothing to agree.
 */
export const askingText = (what: {
  readonly brief: string
  readonly questions: ReadonlyArray<{
    readonly id: string
    readonly text: string
    readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
    readonly recommended?: string
  }>
  readonly filesRead: ReadonlyArray<string>
  readonly report: string
  /** What happened to the brief: `Brief b_… opened.` or `Brief b_… updated.` */
  readonly happened: string
}): string =>
  [
    'krudo cannot write requirements yet. It needs to know:',
    ...what.questions.flatMap(renderQuestion),
    '',
    ...(what.questions.some((q) => (q.options?.length ?? 0) > 0)
      ? ['Answer with an option or in your own words:', `  krudo brief answer ${what.brief} "<your words>"`]
      : [`  krudo brief answer ${what.brief} "<your words>"`]),
    '',
    what.happened,
    ...(what.filesRead.length > 0 ? [`Read for this brief: ${what.filesRead.join(', ')}`] : []),
    `Report: ${what.report}`
  ].join('\n')

/**
 * The Analyst as it is asked after an `ask` verdict: for questions only. Its
 * instructions say there is not enough information to write requirements, and
 * name what the decider said was missing.
 */
export const askingAnalyst = (missing: ReadonlyArray<string>): Role<AnalystInput, AnalystOutput> => ({
  ...analyst,
  instructions: [
    analyst.instructions,
    '',
    'krudo has weighed this brief: there is not enough information to write requirements yet.',
    'Return no requirements: "requirements" is an empty list.',
    'Ask, as your open questions, for exactly what is missing.',
    'Each question offers two to four concrete options, one of them your recommendation,',
    'so the user can answer with a word. Keep the list short: ask only what blocks requirements.',
    ...(missing.length > 0 ? ['What is missing:', ...missing.map((item) => `- ${item}`)] : [])
  ].join('\n')
})

/**
 * What an `ask` verdict leaves on the brief. No requirement is kept, whatever
 * the Analyst returned. The questions are the Analyst's when it asked any, else
 * what the decider said was missing, else the one question that always applies.
 * `unanswered` says why when the Analyst gave no answer at all.
 */
export const askedOnly = (
  proposal: Proposal<AnalystOutput>,
  missing: ReadonlyArray<string>,
  now: Date
): {
  readonly questions: ReadonlyArray<Question>
  readonly overlapping: ReadonlyArray<string>
  readonly unanswered: string | undefined
} => {
  const askedAt = now.toISOString()
  const asked = proposal.output?.openQuestions ?? []
  const questions: ReadonlyArray<Question> =
    asked.length > 0
      ? asked.map((q): Question => ({
          id: q.id,
          text: q.text,
          why: q.why,
          askedAt,
          ...(q.options !== undefined && q.options.length > 0
            ? {
                options: q.options.map((option) => ({
                  label: option.label,
                  ...(option.description !== undefined ? { description: option.description } : {})
                }))
              }
            : {}),
          ...(q.recommended !== undefined ? { recommended: q.recommended } : {})
        }))
      : (missing.length > 0 ? missing : [FALLBACK_QUESTION]).map((text, i): Question => ({
          id: `q${i + 1}`,
          text,
          why: WHY,
          askedAt
        }))
  const unanswered =
    proposal.output === undefined
      ? `the Analyst did not answer (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}): ${proposal.reasons.join('; ')}`
      : undefined
  return { questions, overlapping: proposal.output?.overlapping ?? [], unanswered }
}
