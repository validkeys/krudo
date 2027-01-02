/**
 * Small answers from verbs to MCP callers.
 *
 * Pure: takes what a verb returned, gives what the tool's outputSchema wants.
 * Imports nothing from any krudo package — this module states the shape it
 * needs and the CLI satisfies it at the door (decision p7).
 */

// ---------------------------------------------------------------------------
// VerbAnswer — the shape of what a verb gives
// ---------------------------------------------------------------------------

/**
 * The shape of what a verb returns. Stated here so this file needs no krudo
 * import. The CLI's VerbResult satisfies this shape structurally.
 */
export interface VerbAnswer {
  /** The process exit code: 0 for success, 1 for a non-fatal failure, 2 for a usage error. */
  readonly exit: 0 | 1 | 2
  /** The JSON-serialisable result. */
  readonly result: unknown
  /** The human-readable text the command printed. */
  readonly text: string
  /** Lines for stderr. Not carried to the tool caller. */
  readonly diagnostics: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// ToolError — an answer for when the verb would not run
// ---------------------------------------------------------------------------

/**
 * An answer for when the verb would not run. Its shape is { error, message, next }.
 * Always a signal to do something differently, not a crash.
 */
export interface ToolError {
  /** Always true; lets a caller distinguish a ToolError from a successful answer. */
  readonly error: true
  /** What went wrong, in business terms. */
  readonly message: string
  /** What to do next: a command or a sentence. */
  readonly next: string
  /**
   * When true, this is a user-gate: the action requires a human to run the
   * command in a terminal. The agent must not retry or work around it —
   * it must surface the `next` command to the user and wait.
   * Absent or false for all other error kinds.
   */
  readonly blocked?: true
}

/** No brief with that id is here. The message says so and names `krudo_brief_open`. */
export const unknownBrief = (briefId: string): ToolError => ({
  error: true,
  message: `No brief ${briefId} here. To start a new brief: krudo_brief_open`,
  next: 'krudo_brief_open'
})

/**
 * Only the user can do this. The message names the command to type in a terminal.
 * Not the main agent's call.
 */
export const needsTheUser = (command: string): ToolError => ({
  error: true,
  blocked: true,
  message: `Only the user can run this. Ask them to type this command in a terminal: ${command}`,
  next: command
})

/** No model is configured. The message names the command to run. */
export const notReady = (): ToolError => ({
  error: true,
  message: 'No model is configured. Run: krudo setup config ai:register <provider>',
  next: 'krudo setup config ai:register <provider>'
})

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Pull the first string from result that looks like a report path. */
const reportFrom = (result: unknown): string => {
  if (result !== null && typeof result === 'object') {
    const r = result as Record<string, unknown>
    if (typeof r['report'] === 'string') return r['report']
  }
  return ''
}

/** Pull a string from result, or empty. */
const stringFrom = (result: unknown, key: string): string => {
  if (result !== null && typeof result === 'object') {
    const r = (result as Record<string, unknown>)[key]
    if (typeof r === 'string') return r
  }
  return ''
}

/** The value at `key` of one record, or undefined. */
const fieldOf = (record: unknown, key: string): unknown =>
  record !== null && typeof record === 'object' ? (record as Record<string, unknown>)[key] : undefined

/**
 * A next the verb returned, rewritten so every command it names is a tool the
 * server serves. The verbs spell their nexts as terminal commands — they are
 * the same strings the CLI prints — so an answer that carries one through
 * unchanged would hand a host two names for one command. Each known form is
 * substituted with the tool and its arguments, backticks dropped, surrounding
 * prose kept. A string the table does not know passes through unchanged
 * (fail-open): the sweep in answers.test.ts pins every template the verbs
 * emit today, so a new one surfaces as a test failure, not silently.
 */
export const servedNext = (next: string): string =>
  next
    .replace(/\`?krudo brief generate (b_[0-9a-f]{12})\`?/g, 'krudo_brief_generate with brief "$1"')
    .replace(
      /\`?krudo brief agree (b_[0-9a-f]{12}) (requirements|tests|proposal [1-9]\d*|proposals [1-9]\d*(?:,[1-9]\d*)*|pass [1-9]\d*|change [1-9]\d*)\`?/g,
      'krudo_brief_agree with brief "$1" and what "$2"'
    )
    .replace(
      /\`?krudo brief answer (b_[0-9a-f]{12})(?: "[^"]*")?\`?/g,
      'krudo_brief_answer with brief "$1" and the user\'s words'
    )
    .replace(/\`?krudo brief "[^"]*"\`?/g, 'krudo_brief_open')
    .replace(/\`?krudo brief from-code\`?/g, 'krudo_brief_from_code')
    .replace(/\`?krudo claim heal (\S+) (\S+)\`?/g, 'krudo_heal with brief "$1" and claim "$2"')
    .replace(/\bkrudo done\b/g, 'krudo_done')

/** The string at `key` of one record, or empty. */
const stringField = (record: unknown, key: string): string => {
  const value = fieldOf(record, key)
  return typeof value === 'string' ? value : ''
}

/** The number at `key` of one record, or 0. */
const numberField = (record: unknown, key: string): number => {
  const value = fieldOf(record, key)
  return typeof value === 'number' ? value : 0
}

/**
 * The questions of a brief as `{id, text}`: all the tools declare. A question
 * also carries why it was asked and when, which the door leaves out, and the
 * options it offers with krudo's recommendation, which it carries.
 */
const questionsFrom = (
  result: unknown
): ReadonlyArray<{
  id: string
  text: string
  options?: ReadonlyArray<{ label: string; description?: string }>
  recommended?: string
}> =>
  arrayFrom(result, 'openQuestions').map((question) => {
    const options = arrayFrom(question, 'options')
      .map((option) => ({
        label: stringField(option, 'label'),
        ...(fieldOf(option, 'description') !== undefined ? { description: stringField(option, 'description') } : {})
      }))
      .filter((option) => option.label !== '')
    const recommended = fieldOf(question, 'recommended')
    return {
      id: stringField(question, 'id'),
      text: stringField(question, 'text'),
      ...(options.length > 0 ? { options } : {}),
      ...(typeof recommended === 'string' ? { recommended } : {})
    }
  })

/** Pull an array from result, or empty. */
const arrayFrom = (result: unknown, key: string): ReadonlyArray<unknown> => {
  if (result !== null && typeof result === 'object') {
    const r = (result as Record<string, unknown>)[key]
    if (Array.isArray(r)) return r as ReadonlyArray<unknown>
  }
  return []
}

/** Extract an error message from a failed VerbAnswer. */
const errorMessage = (answer: VerbAnswer, fallback: string): string =>
  answer.diagnostics.join('\n') || answer.text || fallback

/**
 * Turns a failed VerbAnswer into a ToolError: exit 2 (usage error), or exit 1
 * with diagnostics and no report (a failed command rather than a normal
 * non-passing answer such as `onCourse: false` or a Healer change request).
 * A failed command keeps the `next` the verb gave, when it gave one. A usage
 * error takes the given fallback: what the verb leaves in `next` there is an
 * explanation, not a step. Undefined when the answer is a normal one.
 */
export const failureOf = (answer: VerbAnswer, next: string): ToolError | undefined => {
  if (answer.exit === 2) {
    return { error: true, message: errorMessage(answer, 'usage error'), next }
  }
  if (answer.exit === 1 && answer.diagnostics.length > 0 && reportFrom(answer.result) === '') {
    return {
      error: true,
      message: errorMessage(answer, 'command failed'),
      next: stringFrom(answer.result, 'next') || next
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Answer types — one per tool
// ---------------------------------------------------------------------------

export interface ClaimsAnswer {
  next: string
  report: string
  claims?: ReadonlyArray<unknown>
}

export interface BriefAnswer {
  next: string
  report: string
  brief?: string
  state?: string
  requirements?: ReadonlyArray<unknown>
  openQuestions?: ReadonlyArray<unknown>
}

export interface AgreeAnswer {
  next: string
  report: string
  brief?: string
  state?: string
  /**
   * When true, this action requires a human to run the `next` command in a
   * terminal. The agent must surface the command to the user and wait.
   */
  blocked?: true
}

export interface DoneAnswer {
  next: string
  report: string
  done: boolean
  evidenceAt?: string
  notDone: ReadonlyArray<string>
  /** Active fouls blocking done (from the current brief, or all fouls when no brief is open). */
  fouls?: ReadonlyArray<string>
  /**
   * Pre-existing fouls not from the current brief. These do not block done but
   * need attention. The user must run `krudo claim agree` to clear them when
   * the goalposts were intentionally corrected.
   */
  preExistingFouls?: ReadonlyArray<string>
  /** Observe changes approved in writing (auto clears and user approvals), one line each. */
  approvedObserveChanges?: ReadonlyArray<string>
}

export interface ReviewAnswer {
  next: string
  report: string
  brief?: string
  onCourse?: boolean
  findings?: ReadonlyArray<string>
  /** When set, the Referee was not asked and this field says why. */
  refereeSkipped?: string
}

export interface GapsAnswer {
  next: string
  report: string
  brief?: string
  gaps?: ReadonlyArray<unknown>
}

export interface BriefsAnswer {
  next: string
  report: string
  briefs?: ReadonlyArray<unknown>
}

export interface GenerateAnswer {
  next: string
  report: string
  brief?: string
  state?: string
  /** The pending gaps, when the brief is in gap-check. */
  gaps?: ReadonlyArray<unknown>
}

export interface AiCheckAnswer {
  next: string
  report: string
  /**
   * How many sections of the testing-rules page still need writing. The verb
   * states it on every result, 0 included: a caller asking "is the page
   * complete?" needs to see 0, not an absent field.
   */
  gaps?: number
  /** One row per canonical section of the rules page, with its status. */
  sections?: ReadonlyArray<{ title: string; status: string }>
}

export interface AiSetupRulesAnswer {
  next: string
  report: string
  /** The rules brief driving the interview, when one is open. */
  brief?: string
  /** The rules brief state after this call. */
  state?: string
  /** The questions waiting for the user; relay them through krudo_brief_answer. */
  questions?: ReadonlyArray<{ section: string; text: string }>
  /** The section titles written this call, in write mode. */
  written?: ReadonlyArray<string>
  /** How many sections still need writing after this call. */
  gaps?: number
}

export interface ExamplesAnswer {
  next: string
  report: string
  /** The matching examples, in list mode. */
  examples?: ReadonlyArray<{ id: string; title: string; tags: string[]; description: string; source: string }>
  /** The full markdown body of one example, in get mode. */
  body?: string
}

export interface BriefFromCodeAnswer {
  next: string
  report: string
  /** The brief id opened from the code (e.g. b_a1b2c3d4e5f6). */
  brief?: string
  /** The brief state after extraction; always requirements. */
  state?: string
  /** The requirements the Archaeologist extracted, as {n, name} only. */
  requirements?: ReadonlyArray<{ n: number; name: string }>
  /**
   * Claim ids the Archaeologist found already cover this area. Tells the
   * builder which claims to read before writing a new one.
   */
  overlapping?: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// Answer functions — one per tool
// ---------------------------------------------------------------------------

/** `claimsAnswer`: the claims and their status. */
export const claimsAnswer = (answer: VerbAnswer): ClaimsAnswer | ToolError => {
  if (answer.exit === 2) return { error: true, message: errorMessage(answer, 'usage error'), next: 'krudo_claims' }
  // A claim file that cannot load exits 1 with one diagnostic naming each file
  // and no report: an error envelope, never `claims: []` as if the product
  // claimed nothing.
  const failed = failureOf(answer, 'Fix the claim file named in the message, then call krudo_claims again.')
  if (failed) return failed
  const claims = arrayFrom(answer.result, 'claims').map((claim) => ({
    id: stringField(claim, 'id'),
    feature: stringField(claim, 'feature'),
    name: stringField(claim, 'name'),
    proven: fieldOf(claim, 'proven') === true
  }))
  const hasUnproven = claims.some((c) => !c.proven)
  return {
    // When any claim is unproven, point directly to `krudo_claim_next` — it already
    // prioritises constrained > fulfilled and failing > never-run so the agent
    // does not need to interpret the list itself.
    next:
      answer.exit === 0 && hasUnproven
        ? 'Call krudo_claim_next to find what to implement next.'
        : answer.exit === 0
          ? 'krudo_done'
          : 'krudo_claims',
    report: reportFrom(answer.result),
    claims
  }
}

/** `briefAnswer`: the brief id, state, and first round. */
export const briefAnswer = (answer: VerbAnswer): BriefAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_open')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const openQuestions = questionsFrom(answer.result)
  const result: BriefAnswer = {
    // Questions open: the user's words answer them. None: the user agrees the requirements.
    next: briefId
      ? openQuestions.length > 0
        ? 'krudo_brief_answer'
        : 'krudo_brief_agree'
      : 'krudo_brief_open',
    report: reportFrom(answer.result)
  }
  if (briefId) result.brief = briefId
  const state = stringFrom(answer.result, 'state')
  if (state) result.state = state
  // Flatten requirements to {n, name} only — simpler for the builder to consume.
  const rawReqs = arrayFrom(answer.result, 'requirements')
  result.requirements = rawReqs.map((r) => {
    const req = r as Record<string, unknown>
    return { n: (req['n'] as number) ?? 0, name: (req['name'] as string) ?? '' }
  })
  result.openQuestions = openQuestions
  return result
}

/** `answerAnswer`: the brief id, state, and updated round. */
export const answerAnswer = (answer: VerbAnswer): BriefAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_answer')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const openQuestions = arrayFrom(answer.result, 'openQuestions')
  const nextStep = openQuestions.length > 0 ? 'krudo_brief_answer' : 'krudo_brief_agree'
  const result: BriefAnswer = {
    next: nextStep,
    report: reportFrom(answer.result)
  }
  if (briefId) result.brief = briefId
  const state = stringFrom(answer.result, 'state')
  if (state) result.state = state
  // Flatten requirements to {n, name} only.
  const rawReqs = arrayFrom(answer.result, 'requirements')
  result.requirements = rawReqs.map((r) => {
    const req = r as Record<string, unknown>
    return { n: (req['n'] as number) ?? 0, name: (req['name'] as string) ?? '' }
  })
  result.openQuestions = questionsFrom(answer.result)
  return result
}

/** `agreeAnswer`: the brief id and new state after agreement. */
export const agreeAnswer = (answer: VerbAnswer): AgreeAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_agree')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const nextStep = servedNext(stringFrom(answer.result, 'next')) || (briefId ? 'krudo_generate' : 'krudo_done')
  const result: AgreeAnswer = {
    next: nextStep,
    report: reportFrom(answer.result)
  }
  if (briefId) result.brief = briefId
  const state = stringFrom(answer.result, 'state')
  if (state) result.state = state
  return result
}

/**
 * `generateAnswer`: the brief id and state.
 *
 * When the gap check found gaps (state gap-check), the pending gaps are
 * surfaced with a next that points at agreeing them: hiding them sent the
 * builder back to `krudo claim gaps`, which ran the Critic all over again.
 */
export const generateAnswer = (answer: VerbAnswer): GenerateAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_generate')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const state = stringFrom(answer.result, 'state')
  const result: GenerateAnswer = {
    next: briefId ? 'krudo_brief_agree' : 'krudo_done',
    report: reportFrom(answer.result)
  }
  if (briefId) result.brief = briefId
  if (state) result.state = state
  if (state === 'gap-check') {
    // The verb calls them proposals; the tool declares n, sentence and feature.
    const gaps = arrayFrom(answer.result, 'proposals').map((proposal) => ({
      n: numberField(proposal, 'n'),
      sentence: stringField(proposal, 'sentence'),
      feature: stringField(proposal, 'feature')
    }))
    result.gaps = gaps
    result.next =
      gaps.length > 0 && briefId
        ? `krudo_brief_agree with brief "${briefId}" and what "proposals ${gaps.map((g) => g.n).join(',')}"`
        : briefId
          ? 'krudo_brief_generate'
          : 'krudo_done'
  } else if (state !== 'proposed') {
    // Not waiting on the user: keep the verb's own next, rewritten so the
    // commands it names are served tools.
    const fromVerb = stringFrom(answer.result, 'next')
    if (fromVerb) result.next = servedNext(fromVerb)
  }
  return result
}

/** `healAnswer`: the brief id and state. */
export const healAnswer = (answer: VerbAnswer): AgreeAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_heal with brief "<brief>" and claim "<the failing claim>"')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const result: AgreeAnswer = {
    next: 'krudo_done',
    report: reportFrom(answer.result)
  }
  if (briefId) result.brief = briefId
  const state = stringFrom(answer.result, 'state')
  if (state) result.state = state
  return result
}

/**
 * `reviewAnswer`: whether the work is on course and any findings. When the
 * guard rails could not be asked, next routes to model setup before any
 * onCourse routing: the caller registers a model before "on course" means
 * anything.
 */
export const reviewAnswer = (answer: VerbAnswer): ReviewAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_review')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const onCourse =
    answer.result !== null && typeof answer.result === 'object'
      ? (answer.result as Record<string, unknown>)['onCourse'] === true
      : false
  const refereeSkipped = stringFrom(answer.result, 'refereeSkipped') || undefined
  const result: ReviewAnswer = {
    // The skipped Referee overrides the onCourse routing. The heal next names
    // the served krudo_heal tool, with the brief interpolated when the answer
    // holds one and placeholders where it holds no claim id.
    next: refereeSkipped
      ? 'krudo setup config'
      : onCourse
        ? 'krudo_done'
        : briefId
          ? `krudo_heal with brief "${briefId}" and claim "<the failing claim>"`
          : 'krudo_heal with brief "<brief>" and claim "<the failing claim>"',
    report: reportFrom(answer.result),
    onCourse,
    // One line per foul and per guard rail, worded as `krudo brief review` prints them.
    findings: [
      ...arrayFrom(answer.result, 'fouls').map((foul) => stringField(foul, 'message')),
      ...arrayFrom(answer.result, 'rails').map(
        (rail) => `[${stringField(rail, 'fact')}] ${stringField(rail, 'advice')} — ${stringField(rail, 'reason')}`
      ),
      // The rails were never asked, so the absence of rail lines is not a pass.
      ...(refereeSkipped ? [`Guard rails not checked: ${refereeSkipped}`] : [])
    ]
  }
  if (briefId) result.brief = briefId
  if (refereeSkipped) result.refereeSkipped = refereeSkipped
  return result
}

/**
 * `briefsAnswer`: the briefs of the project, most recent first, each with the
 * command that resumes it. A restarted session asks this once and knows where
 * the work stands — no digging through brief files.
 */
export const briefsAnswer = (answer: VerbAnswer): BriefsAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_list')
  if (err) return err
  const briefs = arrayFrom(answer.result, 'briefs').map((brief) => {
    const listed = {
      id: stringField(brief, 'id'),
      state: stringField(brief, 'state'),
      text: stringField(brief, 'text'),
      pendingGaps: numberField(brief, 'pendingGaps'),
      // Each brief's own next comes from the verb as a terminal command; the
      // served rewrite keeps the answer to one name per command.
      next: servedNext(stringField(brief, 'next'))
    }
    return typeof brief === 'object' && brief !== null && (brief as { archived?: unknown }).archived === true
      ? { ...listed, archived: true }
      : listed
  })
  const first = briefs[0]
  // The verb's own next is the step to take: a newest brief that is closed or archived has only a dash for its own.
  return {
    next: servedNext(stringFrom(answer.result, 'next')) || (first !== undefined ? first.next : 'krudo_brief_open'),
    report: reportFrom(answer.result),
    briefs
  }
}

/** `gapsAnswer`: the gaps the Critic found. */
export const gapsAnswer = (answer: VerbAnswer): GapsAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_gaps')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  // The verb calls them proposals; the tool declares n, sentence and feature.
  const gaps = arrayFrom(answer.result, 'proposals').map((proposal) => ({
    n: numberField(proposal, 'n'),
    sentence: stringField(proposal, 'sentence'),
    feature: stringField(proposal, 'feature')
  }))
  // Only gaps saved on a brief can be agreed as proposals. Listed ones have no
  // brief, so the verb says what to do with them. One batch agreement settles
  // them all: the numbers are spelled in the what field, so the user edits the
  // list rather than agreeing one gap at a time.
  const saved = fieldOf(answer.result, 'saved') === true
  const numbers = gaps.map((g) => g.n).join(',')
  const result: GapsAnswer = {
    next: saved
      ? gaps.length > 0
        ? `krudo_brief_agree with brief "${briefId}" and what "proposals ${numbers}"`
        : 'krudo_brief_generate'
      : servedNext(stringFrom(answer.result, 'next')) || 'krudo_brief_open',
    report: reportFrom(answer.result),
    gaps
  }
  if (briefId) result.brief = briefId
  return result
}

/** `doneAnswer`: whether done and the reasons if not. */
export const doneAnswer = (answer: VerbAnswer): DoneAnswer | ToolError => {
  if (answer.exit === 2) return { error: true, message: errorMessage(answer, 'usage error'), next: 'krudo_done' }
  const done =
    answer.result !== null && typeof answer.result === 'object'
      ? (answer.result as Record<string, unknown>)['done'] === true
      : false
  const reasons = arrayFrom(answer.result, 'reasons') as ReadonlyArray<string>
  const evidenceAt = stringFrom(answer.result, 'evidenceAt')
  const fouls = arrayFrom(answer.result, 'fouls')
    .map((f) => stringField(f, 'message'))
    .filter(Boolean)
  const preExistingFouls = arrayFrom(answer.result, 'preExistingFouls')
    .map((f) => stringField(f, 'message'))
    .filter(Boolean)
  // Approvals are not fouls: the done verb pre-formats them as one-line
  // strings, so the answer carries them through unchanged.
  const approvedObserveChanges = arrayFrom(answer.result, 'approvedObserveChanges').filter(
    (s): s is string => typeof s === 'string'
  )

  // Determine the next instruction. Pre-existing fouls always need the user to
  // run `krudo claim agree`; surface that alongside the normal next step.
  let next: string
  if (preExistingFouls.length > 0) {
    next = done
      ? `Pre-existing fouls found. Tell the user to run \`krudo claim agree\` to re-freeze the agreed state.`
      : `Call krudo_claim_next to find what to implement next. Also tell the user to run \`krudo claim agree\` to clear ${preExistingFouls.length} pre-existing foul(s).`
  } else {
    next = done
      ? 'Call krudo_brief_review to judge whether the work is on course (needs an open brief).'
      : 'Call krudo_claim_next to find what to implement next.'
  }

  const result: DoneAnswer = {
    next,
    report: reportFrom(answer.result),
    done,
    notDone: reasons,
    ...(fouls.length > 0 ? { fouls } : {}),
    ...(preExistingFouls.length > 0 ? { preExistingFouls } : {}),
    ...(approvedObserveChanges.length > 0 ? { approvedObserveChanges } : {})
  }
  if (evidenceAt) result.evidenceAt = evidenceAt
  return result
}

// ---------------------------------------------------------------------------
// ClaimNextAnswer
// ---------------------------------------------------------------------------

export interface ClaimNextAnswer {
  next: string
  report: string
  found: boolean
  staleEvidence?: boolean
  neverRunCount?: number
  totalCandidates?: number
  code?: string
  name?: string
  feature?: string
  file?: string
  failingBoundaries?: ReadonlyArray<string>
  executors?: ReadonlyArray<{
    boundary: string
    status: string
    observe: string
    act: string
    failure?: string
  }>
}

/**
 * `claimNextAnswer`: the highest-priority uncovered claim with its full brief.
 *
 * When found is false (exit 1), all claims are proven — nothing left to do.
 * When staleEvidence is true, the evidence is from a partial run. Run `krudo run`
 * first to get a full picture, then call this tool again.
 * When found is true, `executors` carries each boundary's observe (the frozen
 * goalpost) and act (what to rewrite). The `next` field says what to do after
 * implementing: run `krudo run` to check, then call `krudo_done` to verify.
 */
export const claimNextAnswer = (answer: VerbAnswer): ClaimNextAnswer | ToolError => {
  if (answer.exit === 2) return { error: true, message: errorMessage(answer, 'usage error'), next: 'krudo_claim_next' }
  // exit 1 = all claims proven
  if (answer.exit === 1) {
    return {
      found: false,
      next: 'All claims are proven. Run krudo_done to get the final evidence summary.',
      report: reportFrom(answer.result)
    }
  }
  // Stale evidence — most claims never run, need a full suite run first.
  const staleEvidence = fieldOf(answer.result, 'staleEvidence') === true
  if (staleEvidence) {
    const neverRunCount = numberField(answer.result, 'neverRunCount')
    const totalCandidates = numberField(answer.result, 'totalCandidates')
    return {
      found: true,
      staleEvidence: true,
      neverRunCount,
      totalCandidates,
      next: 'Run `krudo run` to refresh evidence, then call krudo_claim_next again.',
      report: reportFrom(answer.result)
    }
  }
  const brief = fieldOf(answer.result, 'brief') as Record<string, unknown> | undefined
  if (!brief) {
    return { error: true, message: 'claim next returned no brief', next: 'krudo_claim_next' }
  }
  const executors = arrayFrom(brief, 'executors').map((e) => {
    const boundary = stringField(e, 'boundary')
    const status = stringField(e, 'status')
    const observe = stringField(e, 'observe')
    const act = stringField(e, 'act')
    const failure = fieldOf(e, 'failure')
    return {
      boundary,
      status,
      observe,
      act,
      ...(typeof failure === 'string' && failure ? { failure } : {})
    }
  })
  const failingBoundaries = arrayFrom(brief, 'failingBoundaries') as ReadonlyArray<string>
  const code = stringField(brief, 'code')
  return {
    found: true,
    code,
    name: stringField(brief, 'name'),
    feature: stringField(brief, 'feature'),
    file: stringField(brief, 'file'),
    failingBoundaries,
    executors,
    // After implementing, run the tests then call krudo_done to check overall state.
    next: `Run \`krudo run\` to check your work, then call krudo_done to see overall state.`,
    report: reportFrom(answer.result)
  }
}

// ---------------------------------------------------------------------------
// The setup tools: ai_check, ai_setup_rules, examples, brief from-code
// ---------------------------------------------------------------------------

/**
 * `aiCheckAnswer`: what the testing-rules page is missing.
 *
 * Deliberately no `failureOf`: the verb exits 1 whenever the rules page has
 * gaps, and that exit is its normal "here is what is missing" answer carrying
 * sections and a next — treating it as a failure would hide the report.
 */
export const aiCheckAnswer = (answer: VerbAnswer): AiCheckAnswer | ToolError => {
  if (answer.exit === 2)
    return { error: true, message: errorMessage(answer, 'usage error'), next: 'krudo setup ai check' }
  const result: AiCheckAnswer = {
    // The verb always sets a next on its result; the fallbacks cover a
    // malformed result so the caller is never left without a step.
    next:
      stringFrom(answer.result, 'next') ||
      (numberField(answer.result, 'gaps') > 0 ? 'krudo setup ai setup-rules' : 'krudo_done'),
    report: reportFrom(answer.result)
  }
  const sections = arrayFrom(answer.result, 'sections').map((section) => ({
    title: stringField(section, 'title'),
    status: stringField(section, 'status')
  }))
  if (sections.length > 0) result.sections = sections
  // The verb states `gaps` on every result, 0 included: a caller asking
  // whether the page is complete needs to see 0, not an absent field.
  if (fieldOf(answer.result, 'gaps') !== undefined) result.gaps = numberField(answer.result, 'gaps')
  return result
}

/**
 * `aiSetupRulesAnswer`: one turn of the rules interview.
 *
 * A rulesmith refusal arrives as exit 1 with diagnostics and an empty report,
 * which `failureOf` turns into a ToolError. A write-mode exit 1 (sections
 * still missing after writing) carries empty diagnostics and passes through
 * as a normal answer, as does the ask-mode exit 0.
 */
export const aiSetupRulesAnswer = (answer: VerbAnswer): AiSetupRulesAnswer | ToolError => {
  const err = failureOf(answer, 'krudo setup ai setup-rules')
  if (err) return err
  const result: AiSetupRulesAnswer = {
    // The verb always sets a next on its result; the rewrite keeps the
    // commands it names to served tools.
    next: servedNext(stringFrom(answer.result, 'next')) || 'krudo setup ai check',
    report: reportFrom(answer.result)
  }
  const briefId = stringFrom(answer.result, 'brief')
  if (briefId) result.brief = briefId
  const state = stringFrom(answer.result, 'state')
  if (state) result.state = state
  const questions = arrayFrom(answer.result, 'questions').map((question) => ({
    section: stringField(question, 'section'),
    text: stringField(question, 'text')
  }))
  if (questions.length > 0) result.questions = questions
  const written = arrayFrom(answer.result, 'written') as ReadonlyArray<string>
  if (written.length > 0) result.written = written
  if (fieldOf(answer.result, 'gaps') !== undefined) result.gaps = numberField(answer.result, 'gaps')
  return result
}

/**
 * `examplesAnswer`: the example claims, listed or read in full.
 *
 * No `failureOf` alone: the verb signals "not found" through exit 1 with
 * EMPTY diagnostics (packages/cli/src/examples.ts), which `failureOf` would
 * let through as success — so the exits are handled explicitly here.
 */
export const examplesAnswer = (answer: VerbAnswer): ExamplesAnswer | ToolError => {
  if (answer.exit === 2) {
    return { error: true, message: errorMessage(answer, 'usage error'), next: 'krudo setup examples' }
  }
  if (answer.exit === 1) {
    // Not-found arrives with empty diagnostics; the verb puts the human
    // message in `text`, which is what the caller should see.
    return {
      error: true,
      message: answer.text || 'example not found',
      next: 'krudo setup examples'
    }
  }
  const result: ExamplesAnswer = {
    // The verb returns neither a report path nor a next; the answer still
    // carries the two required fields, so the caller gets a usable step.
    next: 'Use the example as a style anchor when writing a new claim.',
    report: ''
  }
  const examples = arrayFrom(answer.result, 'examples').map((example) => ({
    id: stringField(example, 'id'),
    title: stringField(example, 'title'),
    tags: arrayFrom(example, 'tags') as string[],
    description: stringField(example, 'description'),
    source: stringField(example, 'source')
  }))
  if (examples.length > 0) result.examples = examples
  const body = stringFrom(answer.result, 'body')
  if (body) result.body = body
  return result
}

/** `briefFromCodeAnswer`: the brief the Archaeologist opened from existing code. */
export const briefFromCodeAnswer = (answer: VerbAnswer): BriefFromCodeAnswer | ToolError => {
  const err = failureOf(answer, 'krudo_brief_from_code')
  if (err) return err
  const briefId = stringFrom(answer.result, 'brief')
  const result: BriefFromCodeAnswer = {
    // The verb sets no next on its result; with a brief open, agreeing the
    // requirements is the next step of the standard pipeline.
    next: stringFrom(answer.result, 'next') || (briefId ? 'krudo_brief_agree' : 'krudo_brief_from_code'),
    report: reportFrom(answer.result)
  }
  if (briefId) result.brief = briefId
  const state = stringFrom(answer.result, 'state')
  if (state) result.state = state
  // Flatten requirements to {n, name} only — simpler for the builder to consume.
  const rawReqs = arrayFrom(answer.result, 'requirements')
  result.requirements = rawReqs.map((r) => {
    const req = r as Record<string, unknown>
    return { n: (req['n'] as number) ?? 0, name: (req['name'] as string) ?? '' }
  })
  // The tool declares `overlapping` and it tells the builder which claims
  // already cover the area, so the ids are carried when there are any.
  const overlapping = arrayFrom(answer.result, 'overlapping') as ReadonlyArray<string>
  if (overlapping.length > 0) result.overlapping = overlapping
  return result
}
