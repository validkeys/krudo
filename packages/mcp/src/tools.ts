import { z } from 'zod/v4'
import {
  agreeAnswer,
  answerAnswer,
  briefAnswer,
  briefFromCodeAnswer,
  briefsAnswer,
  failureOf,
  generateAnswer,
  reviewAnswer,
  type ToolError,
  type VerbAnswer
} from './answers.js'
import { annotationsFor, contract, describeVerb, parseToolName, verbs, type Verb } from './vocab.js'

/**
 * One MCP tool. Each tool declares the shape of its answer (rule 3 of the
 * MCP door): what the builder must act on, in business terms.
 *
 * `toArgs` turns what the tool was given into the arguments its verb parses,
 * in the order the command line takes them. Nothing here knows what a verb
 * does; it only knows how to spell a command line.
 *
 * A vocabulary tool (P6–P9) is built with `vocabTool`: its name and
 * annotations derive from its verb, and the first line of its description is
 * its title followed by what the verb costs; `checkTool` refuses one that
 * disagrees, and `answer` turns its verb's result into the
 * tool's output. The fourteen legacy tools set none of these and keep the
 * door's own switch; the three first-hour brief verbs — answer, generate,
 * from_code — joined the eighteen-verb vocabulary with issue 158.
 */
export interface Tool {
  /** The tool name, snake_case, prefixed with krudo_. */
  readonly name: string
  /** Short title, displayed in tool lists. */
  readonly title: string
  /** One or two sentences: what the tool does, in the words of the spec. */
  readonly description: string
  /** The zod schema for the tool's input. */
  readonly inputSchema: z.ZodObject<z.ZodRawShape>
  /** The zod schema for the tool's output. Must have `next` and `report`. */
  readonly outputSchema: z.ZodObject<z.ZodRawShape>
  /** MCP annotations: readOnlyHint, destructiveHint, idempotentHint. */
  readonly annotations: {
    readonly readOnlyHint: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
    readonly openWorldHint?: boolean
  }
  /** True when this tool reads without changing anything. */
  readonly readsOnly: boolean
  /** Turn the tool's typed input into the verb's string arguments. */
  readonly toArgs: (args: Record<string, unknown>) => ReadonlyArray<string>
  /** The noun of a vocabulary tool's name. Unset on a legacy tool. */
  readonly noun?: string | undefined
  /** The verb of a vocabulary tool's name, from the closed vocabulary. Unset on a legacy tool. */
  readonly verb?: Verb | undefined
  /** For `open`: whether the artifact is a proposal (a model is called). */
  readonly proposal?: boolean | undefined
  /** True when only the user may run this tool: the door elicits before running it with the user's word (P3). */
  readonly userGate?: boolean | undefined
  /** The question the door puts to the user before a gated tool runs with the user's word, from its arguments. Required when `userGate` is set (P3). */
  readonly userQuestion?: ((args: Record<string, unknown>) => string) | undefined
  /** The pure answer for this tool from its verb's result. Unset on a legacy tool. */
  readonly answer?: ((answer: VerbAnswer) => unknown) | undefined
}

// ---------------------------------------------------------------------------
// Shared output fields — every tool carries `next` and `report`.
// ---------------------------------------------------------------------------

/** Fields every tool output must have. */
const baseOutput = {
  next: z.string().describe('What to do next, as a command or a sentence.'),
  report: z.string().describe('The path of the full report file.'),
  blocked: z
    .boolean()
    .optional()
    .describe(
      'When true, this action requires a human to run the `next` command in a terminal. ' +
        'The agent must surface the command to the user and wait — do not retry or work around it.'
    )
}

/**
 * Text handed to a verb as a positional argument, as the tools that open or
 * answer a brief take it. A text of `-` would read the server's stdin, and one
 * that opens with `-` is read as an option: both are refused before that.
 */
const briefText = (description: string): z.ZodType<string> =>
  z
    .string()
    .min(1)
    .refine((text) => !text.startsWith('-'), 'a text that opens with - is read as an option: start it with a word')
    .describe(description)

/** A package named as a positional argument. It never opens with a dash: there it would be read as an option. */
const packageArg = (description: string): z.ZodOptional<z.ZodType<string>> =>
  z
    .string()
    .refine((value) => !value.startsWith('-'), 'a package name or path that opens with - is read as an option')
    .optional()
    .describe(description)

/**
 * Any free-text value a tool passes to a verb on the command line: as a
 * positional, or as the value of an option. One that opens with `-` is read
 * there as an option, and exactly `-` has a verb read the server's stdin:
 * both are refused here, at input validation, before the verb runs.
 */
const commandText = (schema: z.ZodString): z.ZodString =>
  schema.refine(
    (value) => !value.startsWith('-'),
    'a value that opens with - is read as an option: start it with a word'
  )

/** A brief id, as krudo brief list names it. */
const briefId = z
  .string()
  .regex(/^b_[0-9a-f]{12}$/)
  .describe('The brief id, as krudo brief list names it.')

// ---------------------------------------------------------------------------
// The tools, in the order of the spec.
// ---------------------------------------------------------------------------

/** Lists what the product does: what it claims and whether each claim is proven. */
const krudo_claims: Tool = {
  name: 'krudo_claims',
  title: 'What the product claims',
  description:
    'List what the product claims, each with whether it is proven. ' +
    'A claim that is proven can still carry todo or skipped boundaries: ' +
    'they do not block proven.',
  inputSchema: z.object({
    package: packageArg('A package name or a path relative to the working directory.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    claims: z
      .array(
        z.object({
          id: z.string(),
          feature: z.string(),
          name: z.string(),
          proven: z.boolean()
        })
      )
      .optional()
      .describe('The claims found in this package.')
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  readsOnly: true,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['package'] === 'string' && args['package']) a.push(args['package'])
    return a
  }
}

/** The first round of a brief, as the two tools that open one declare it: the brief, its state, the requirements by number and name, and the open questions. */
const briefOutput = z.object({
  ...baseOutput,
  brief: z.string().optional().describe('The brief id (e.g. b_a1b2c3d4e5f6).'),
  state: z.string().optional().describe('The brief lifecycle state.'),
  requirements: z
    .array(
      z.object({
        n: z.number(),
        name: z.string()
      })
    )
    .optional()
    .describe('Requirements proposed so far.'),
  openQuestions: z
    .array(
      z.object({
        id: z.string(),
        text: z.string(),
        options: z
          .array(z.object({ label: z.string(), description: z.string().optional() }))
          .optional()
          .describe('The choices offered, when the question is not truly open.'),
        recommended: z.string().optional().describe('The label krudo recommends, when it can pick one.')
      })
    )
    .optional()
    .describe('Open questions from the Analyst. The user answers with an option or in their own words.')
})

/** Every brief with the command that resumes it, as the two tools that list briefs declare it. */
const briefsOutput = z.object({
  ...baseOutput,
  briefs: z
    .array(
      z.object({
        id: z.string().describe('The brief id.'),
        state: z.string().describe('The brief lifecycle state.'),
        text: z.string().describe('The opening text the user gave.'),
        pendingGaps: z.number().describe('How many gap proposals are still pending.'),
        next: z.string().describe('The command that resumes this brief.'),
        archived: z.boolean().optional().describe('True for an archived brief, which krudo never acts on.')
      })
    )
    .optional()
    .describe('The briefs, most recent first.')
})

/** An agreement on a brief, as the two tools that record one declare it. */
const agreeOutput = z.object({
  ...baseOutput,
  brief: z.string().optional().describe('The brief id.'),
  state: z.string().optional().describe('The brief lifecycle state after agreement.')
})

/** A review of the work on a brief, as the two tools that ask for one declare it. */
const reviewOutput = z.object({
  ...baseOutput,
  brief: z.string().optional().describe('The brief id.'),
  onCourse: z.boolean().optional().describe('Whether the work is on course.'),
  findings: z.array(z.string()).optional().describe('Any findings that need attention.'),
  refereeSkipped: z.string().optional().describe('When set, the Referee was not asked and this field says why.')
})

/** What a brief agreement is for, as `krudo brief agree <brief> <what>` takes it. No proposal is numbered 0. */
const briefWhat = z
  .enum(['requirements', 'tests'])
  .or(
    z
      .string()
      .regex(/^proposal [1-9]\d*$/)
      .describe('proposal <n>')
  )
  .or(
    z
      .string()
      .regex(/^proposals( [1-9]\d*(?:,[1-9]\d*)*)?$/)
      .describe('proposals [n,n] — bare proposals closes every pending gap')
  )
  .or(
    z
      .string()
      .regex(/^pass [1-9]\d*$/)
      .describe('pass <n>')
  )
  .or(
    z
      .string()
      .regex(/^change [1-9]\d*$/)
      .describe('change <n>')
  )

/** A pass-over, its numbers or its reason, belongs to the two forms that have one: the proposals batch and `pass <n>`; a reason also belongs to tests when the user amends, and an amend is tests-only and needs its reason. */
const withPassOnlyForItsForms = (schema: z.ZodObject<z.ZodRawShape>): z.ZodObject<z.ZodRawShape> =>
  schema.refine(
    (value: { pass?: unknown; reason?: unknown; amend?: unknown; what?: unknown }) => {
      const passForm = /^(proposals|pass )/.test(String(value['what']))
      return (
        (value['pass'] === undefined || passForm) &&
        (value['reason'] === undefined || passForm || (value['what'] === 'tests' && value['amend'] === true)) &&
        (value['amend'] !== true || (value['what'] === 'tests' && value['reason'] !== undefined))
      )
    },
    {
      message:
        'pass goes with the proposals batch or with pass <n>; reason goes with those, or with tests when amend is true; amend is tests-only and needs its reason',
      path: ['pass']
    }
  )

/** The input of the two tools that agree a brief: strict for the vocabulary tool, which refuses what it does not know; lenient for the older one, which strips it. */
const agreeInput = (strict: boolean): z.ZodObject<z.ZodRawShape> =>
  withPassOnlyForItsForms(
    (strict ? z.strictObject : z.object)({
      brief: (strict ? briefId : commandText(z.string())).describe('The brief id.'),
      what: briefWhat.describe(
        'Which agreement this is: requirements | tests | proposal <n> | proposals [n,n] | pass <n> | change <n>. Only the user agrees.'
      ),
      pass: z
        .string()
        .regex(/^[1-9]\d*(?:,[1-9]\d*)*$/)
        .optional()
        .describe('Proposal numbers to pass over, e.g. "2,5". With no close list, only these are passed over.'),
      reason: commandText(z.string())
        .optional()
        .describe(
          'Why the passed-over gaps are declined (pass forms), or why the tests are re-agreed (tests with amend).'
        ),
      amend: z
        .boolean()
        .optional()
        .describe('Re-agree the tests of an already frozen brief. Requires reason. Only with what: "tests".')
    }) as z.ZodObject<z.ZodRawShape>
  )

// ---------------------------------------------------------------------------
// The older tools
// ---------------------------------------------------------------------------

/** Opens a brief from the user's words. Each call opens a new brief. */
const krudo_brief: Tool = {
  name: 'krudo_brief',
  title: 'Send a brief',
  description: "Open a new brief from the user's words and get the first round of requirements and open questions.",
  inputSchema: z.object({
    text: briefText("The user's brief text."),
    package: packageArg('A package name or a path relative to the working directory.')
  }),
  outputSchema: briefOutput,
  // Not idempotent: each call opens a new brief.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['text'] === 'string') a.push(args['text'])
    if (typeof args['package'] === 'string' && args['package']) a.push(args['package'])
    return a
  }
}

/** Lists the briefs of the project, most recent first, each with the command that resumes it. */
const krudo_briefs: Tool = {
  name: 'krudo_briefs',
  title: 'Where were we?',
  description:
    'List the briefs of this project, most recent first, each with its state, its opening text, its pending gaps, and the command that resumes it. To resume a brief that is past requirements, follow the krudo-goalposts skill.',
  inputSchema: z.object({
    package: packageArg('A package name or a path relative to the working directory.'),
    all: z.boolean().optional().describe('Show archived briefs too. Archived briefs are never used by krudo.')
  }),
  outputSchema: briefsOutput,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  readsOnly: true,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['package'] === 'string' && args['package']) a.push(args['package'])
    if (args['all'] === true) a.push('--all')
    return a
  }
}

/** Sends the user's words back to the Analyst, round by round. */
const krudo_answer: Tool = {
  name: 'krudo_answer',
  title: "Answer the Analyst's questions",
  description:
    "Send the user's words back and re-run the Analyst: you get updated requirements and open questions, or the next question about what it cannot determine from the brief alone. The words go as written; never answer for the user. When no user is reachable — a non-interactive or autonomous run — relay the questions and stop; leave the brief pending for the user.",
  inputSchema: z.object({
    brief: commandText(z.string()).describe('The brief id.'),
    text: briefText("The user's answer text.")
  }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id.'),
    state: z.string().optional().describe('The brief lifecycle state.'),
    requirements: z
      .array(z.object({ n: z.number(), name: z.string() }))
      .optional()
      .describe('Updated requirements.'),
    openQuestions: z
      .array(
        z.object({
          id: z.string(),
          text: z.string(),
          options: z
            .array(z.object({ label: z.string(), description: z.string().optional() }))
            .optional()
            .describe('The choices offered, when the question is not truly open.'),
          recommended: z.string().optional().describe('The label krudo recommends, when it can pick one.')
        })
      )
      .optional()
      .describe('Remaining open questions. The user answers with an option or in their own words.')
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['brief'] === 'string') a.push(args['brief'])
    if (typeof args['text'] === 'string') a.push(args['text'])
    return a
  }
}

/** Builds the agree elicitation question from the args. A batch names the closed and passed-over numbers, so one question covers the whole decision. */
const agreeQuestion = (args: Record<string, unknown>): string => {
  const brief = typeof args['brief'] === 'string' ? args['brief'] : 'this brief'
  const what = typeof args['what'] === 'string' ? args['what'] : 'the requirements'
  const pass = typeof args['pass'] === 'string' && args['pass'] !== '' ? ` and pass ${args['pass']} over` : ''
  return `Do you, the user, agree ${what}${pass} of brief ${brief}? Only the user agrees.`
}

/**
 * Records the user's agreement.
 *
 * The input says which agreement it is: `requirements`, `tests`,
 * `proposal <n>`, the `proposals [n,n]` batch, `pass <n>`, or `change <n>`.
 * The toArgs maps each form to the command line the verb parses.
 * Only the user agrees: the door puts the question to them before this tool runs with the user's word (P3).
 */
const krudo_agree: Tool = {
  name: 'krudo_agree',
  title: 'The user agrees',
  description:
    "Record the user's agreement for one brief: its requirements, tests, a proposal, a batch of gaps, a gap passed over, or a change to a claim. Only the user runs it.",
  inputSchema: agreeInput(false),
  outputSchema: agreeOutput,
  userGate: true,
  userQuestion: agreeQuestion,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    const brief = typeof args['brief'] === 'string' ? args['brief'] : ''
    const what = typeof args['what'] === 'string' ? args['what'] : ''
    a.push(brief)
    // "proposal 2" -> ['b_...', 'proposal', '2']
    // "proposals 1,3" -> ['b_...', 'proposals', '1,3']
    // "requirements" -> ['b_...', 'requirements']
    // "tests"        -> ['b_...', 'tests']
    for (const part of what.split(' ')) {
      if (part !== '') a.push(part)
    }
    const pass = typeof args['pass'] === 'string' ? args['pass'] : ''
    if (pass !== '') a.push('--pass', pass)
    const reason = typeof args['reason'] === 'string' ? args['reason'] : ''
    if (reason !== '') a.push('--reason', reason)
    if (args['amend'] === true) a.push('--amend')
    return a
  }
}

/** Writes the tests from the agreed requirements. */
const krudo_generate: Tool = {
  name: 'krudo_generate',
  title: 'Write tests from agreed requirements',
  description:
    'Run the gap check and then write the claims and their executors from the agreed requirements. In gap-check the answer carries the pending gaps and the next step is settling them in one batch; only when every gap is settled does the Author write.',
  inputSchema: z.object({
    brief: commandText(z.string()).describe('The brief id.'),
    wait: z
      .boolean()
      .optional()
      .describe('When true, wait for the generation to complete before returning. Default: false.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id.'),
    state: z.string().optional().describe('The brief lifecycle state.'),
    gaps: z
      .array(z.object({ n: z.number(), sentence: z.string(), feature: z.string() }))
      .optional()
      .describe('The pending gaps, when the brief is in gap-check.')
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['brief'] === 'string') a.push(args['brief'])
    if (args['wait'] === true) a.push('--wait')
    return a
  }
}

/** Changes act in one failing test. */
const krudo_heal: Tool = {
  name: 'krudo_heal',
  title: 'Change act in one failing test',
  description: 'Ask the Healer to change act in one failing test, without changing the promise.',
  inputSchema: z.object({
    brief: commandText(z.string()).describe('The brief id.'),
    claim: commandText(z.string()).describe('The claim id whose test is failing.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id.'),
    state: z.string().optional().describe('The brief lifecycle state.')
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['brief'] === 'string') a.push(args['brief'])
    if (typeof args['claim'] === 'string') a.push(args['claim'])
    return a
  }
}

/** Asks whether the work is on course, and records what it finds. */
const krudo_review: Tool = {
  name: 'krudo_review',
  title: 'Am I on course?',
  description:
    'Ask the Referee whether the work so far follows the rules and matches the agreed requirements: the fouls and the guard rails of the brief, and its report card. A change the Referee asks for is saved on the brief, and each foul is remembered.',
  inputSchema: z.object({
    brief: commandText(z.string()).describe('The brief id.')
  }),
  outputSchema: reviewOutput,
  // It saves a change the Referee asks for on the brief, and remembers each foul: not a read.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['brief'] === 'string') a.push(args['brief'])
    return a
  }
}

/** Lists the business situations not yet claimed. */
const krudo_gaps: Tool = {
  name: 'krudo_gaps',
  title: 'Any gaps?',
  description:
    'Judge a feature, the requirements of a brief, or the whole product, and list the business situations not yet claimed. When the brief already holds pending gaps, they are listed and the Critic is not run again; give again to run it once more.',
  inputSchema: z
    .object({
      brief: commandText(z.string())
        .optional()
        .describe('The brief id, in any state. Its requirements are judged, agreed or not.'),
      feature: commandText(z.string())
        .optional()
        .describe(
          'A feature, by its name or its code. Its claims are judged. Give neither to judge the whole product.'
        ),
      again: z.boolean().optional().describe('Run the Critic even when the brief holds pending gaps. Default: false.')
    })
    .refine((value) => value.brief === undefined || value.feature === undefined, {
      message: 'Give a brief or a feature, not both. Give neither to judge the whole product.'
    }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id.'),
    gaps: z
      .array(z.object({ n: z.number(), sentence: z.string(), feature: z.string() }))
      .optional()
      .describe('The gaps the Critic found.')
  }),
  // Gaps writes on a brief whose requirements are all agreed: the gaps become
  // pending proposals on the brief. It is not a read-only tool.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    // The schema refuses both; should both arrive anyway, the brief wins, as
    // the command line would read a brief id before a feature name.
    const brief = typeof args['brief'] === 'string' ? args['brief'] : ''
    const feature = typeof args['feature'] === 'string' ? args['feature'] : ''
    const a = brief !== '' ? [brief] : feature !== '' ? [feature] : []
    if (args['again'] === true) a.push('--again')
    return a
  }
}

/** Checks whether every claim passes. */
const krudo_done: Tool = {
  name: 'krudo_done',
  title: 'Am I done?',
  description:
    'Check whether every claim passes at every boundary it is registered for, and no claim is vacuous; ' +
    'a boundary that is todo (intentionally not run) or skipped (excluded by design) does not block done. ' +
    'When done is false, run krudo claim next — it picks the highest-priority failing claim and prints its full brief with goalposts. Do not interpret the claims list yourself.',
  inputSchema: z.object({
    package: packageArg('A package name or a path relative to the working directory.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    done: z.boolean().optional().describe('Whether every claim passes.'),
    evidenceAt: z.string().optional().describe('When the evidence was recorded.'),
    notDone: z
      .array(z.string())
      .optional()
      .describe('One line per claim that is not done, with why. Empty when done is true.'),
    fouls: z.array(z.string()).optional().describe('Active fouls blocking done. Each is a message from krudo guard.'),
    preExistingFouls: z
      .array(z.string())
      .optional()
      .describe(
        'Pre-existing fouls not from the current brief. ' +
          'Tell the user to run `krudo claim agree` to re-freeze the agreed state and clear them.'
      )
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
  readsOnly: true,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['package'] === 'string' && args['package']) a.push(args['package'])
    return a
  }
}

/** Checks the project's testing-rules page for missing or empty sections. */
const krudo_ai_check: Tool = {
  name: 'krudo_ai_check',
  title: 'Are the testing rules complete?',
  description:
    'Check krudo/AGENTS.md — the page the Author reads before writing claims — for sections that are missing or still hold only scaffold guidance.',
  inputSchema: z.object({}),
  outputSchema: z.object({
    ...baseOutput,
    gaps: z.number().optional().describe('How many sections still need writing.'),
    sections: z
      .array(z.object({ title: z.string(), status: z.enum(['ok', 'empty', 'missing']) }))
      .optional()
      .describe('One row per canonical section of the rules page.')
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  readsOnly: true,
  toArgs: () => ['check']
}

/** Interviews the user and writes the missing sections of the testing-rules page. */
const krudo_ai_setup_rules: Tool = {
  name: 'krudo_ai_setup_rules',
  title: 'Write the testing rules with the user',
  description:
    'Run a guided interview about the sections the testing-rules page is missing, then write them. Questions reach the user through krudo_brief_answer on the brief it opens.',
  inputSchema: z.object({}),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The rules brief driving the interview.'),
    state: z.string().optional().describe('The rules brief state after this call.'),
    questions: z
      .array(z.object({ section: z.string(), text: z.string() }))
      .optional()
      .describe('The questions waiting for the user. Relay them; the user answers through krudo_brief_answer.'),
    written: z.array(z.string()).optional().describe('The sections written this call.'),
    gaps: z.number().optional().describe('How many sections still need writing.')
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  readsOnly: false,
  toArgs: () => ['setup-rules']
}

/** Lists and searches example claims. */
const krudo_examples: Tool = {
  name: 'krudo_examples',
  title: 'Example claims',
  description:
    'List, search, and read example claims. Use to find style anchors when writing a new claim. Pass a query to search, or an id to read one in full.',
  inputSchema: z.object({
    query: commandText(z.string()).optional().describe('Search terms: id, title, tag, or description substring.'),
    id: commandText(z.string()).optional().describe('Exact example id to read in full (overrides query).')
  }),
  outputSchema: z.object({
    ...baseOutput,
    examples: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          tags: z.array(z.string()),
          description: z.string(),
          source: z.string()
        })
      )
      .optional()
      .describe('Matching examples (list mode).'),
    body: z.string().optional().describe('Full markdown body (get mode).')
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  readsOnly: true,
  toArgs: (args) => {
    const a: string[] = ['examples']
    if (typeof args['id'] === 'string' && args['id']) {
      a.push('--get', args['id'])
    } else if (typeof args['query'] === 'string' && args['query']) {
      a.push(args['query'])
    }
    return a
  }
}

// ---------------------------------------------------------------------------
// The vocabulary tools (P6–P9)
// ---------------------------------------------------------------------------

/** What `vocabTool` needs beyond what the verb derives. */
export interface VocabToolSpec {
  readonly noun: string
  readonly verb: Verb
  /** The question the tool answers. It opens the description, followed by what the verb costs. */
  readonly title: string
  /** The rest of the description, after the first line: what the tool specifically does. */
  readonly more: string
  /** For `open`: whether the artifact is a proposal. Default true. */
  readonly proposal?: boolean | undefined
  readonly inputSchema: z.ZodObject<z.ZodRawShape>
  readonly outputSchema: z.ZodObject<z.ZodRawShape>
  readonly toArgs: (args: Record<string, unknown>) => ReadonlyArray<string>
}

/** Fields every tool output that used code facts also carries (P2). */
const factOutput = {
  coverage: z
    .array(
      z.object({
        language: z.string(),
        files: z.number(),
        imports: z.number(),
        resolved: z.number(),
        unresolved: z.number(),
        unverified: z.number(),
        parseErrors: z.number()
      })
    )
    .optional()
    .describe('Per language: what could and could not be evaluated.'),
  sources: z
    .array(
      z.object({
        source: z.string().describe('What answered, e.g. tree-sitter.'),
        query: z.string().describe('What was asked of it.'),
        revision: z.string().describe('The revision it answered for.'),
        baseline: z.string().optional().describe('The revision new findings are measured from.'),
        digest: z.string().optional().describe('A digest of the facts it answered from.')
      })
    )
    .optional()
    .describe('Which sources answered, at which revision (F1).')
}

/** One architecture violation. */
const findingSchema = z.object({
  rule: z.string().describe('The rule id: the layer and the target.'),
  layer: z.string(),
  severity: z.enum(['error', 'warning']),
  path: z.string().describe('The file with the import, relative to the krudo root.'),
  line: z.number().describe('The import line, 1-based.'),
  importer: z.string().describe('The importing file, relative to the krudo root.'),
  imported: z.string().describe('What was imported: the resolved path, or the specifier.'),
  rationale: z.string(),
  remediation: z.string(),
  source: z.string().describe('What saw the import (F1).'),
  revision: z.string().describe('The revision the file was read at.'),
  digest: z.string().describe('A digest of the file the finding rests on.')
})

/**
 * The revision pattern, duplicated from REVISION_PATTERN in
 * packages/cli/src/gitrev.ts: packages/mcp imports nothing from packages/cli.
 * A test in test/tools.test.ts asserts this string equals the CLI's literal,
 * so drift is caught at test time (issue 17).
 */
export const REVISION_REGEX_STRING = String.raw`^[A-Za-z0-9][-A-Za-z0-9._/^~@{}]*$`

/** A revision: a hex sha, a branch or tag name, or a relative name such as HEAD~1. No shell characters. */
const revision = z
  .string()
  .min(1)
  .max(200)
  .regex(new RegExp(REVISION_REGEX_STRING))
  .describe('A git revision: a sha, a branch or a tag, or a relative name such as HEAD~1.')

/** A range `<a>..<b>`: exactly two revisions, with two dots and no more between them. */
const revisionRange = revision
  .refine((value) => {
    const parts = value.split('..')
    return parts.length === 2 && parts.every((part) => new RegExp(REVISION_REGEX_STRING).test(part ?? ''))
  })
  .describe('A git range, <a>..<b>: two revisions (a sha, a branch or a tag) with two dots between.')

/** A path relative to the krudo root, or absolute; no empty string. */
const relativePath = commandText(z.string().min(1)).describe(
  'A path relative to the current directory (the krudo root, or a folder under it).'
)

/**
 * Builds a vocabulary tool. The name, the annotations, `readsOnly` and
 * `userGate` derive from the verb. The first line of the description is the
 * tool's own question (its title), then what the verb costs, so that a host
 * listing tools by their first line can tell them apart; what the tool
 * specifically does follows on the next line. `checkTool` refuses a tool
 * where they disagree.
 */
export const vocabTool = (spec: VocabToolSpec): Tool => {
  const proposal = spec.proposal ?? true
  return {
    name: `krudo_${spec.noun}_${spec.verb}`,
    title: spec.title,
    description: [describeVerb(spec.verb, spec.title, proposal), spec.more].filter((part) => part !== '').join('\n'),
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    annotations: annotationsFor(spec.verb),
    readsOnly: contract(spec.verb).readOnly,
    noun: spec.noun,
    verb: spec.verb,
    proposal,
    userGate: contract(spec.verb).userGate,
    toArgs: spec.toArgs,
    answer: (answer) => verbAnswer(answer, `krudo ${spec.noun} ${spec.verb}`)
  }
}

/** The answer of a vocabulary tool: the verb's result as it is, with `next` and `report` always there. */
export const verbAnswer = (answer: VerbAnswer, fallbackNext: string): Record<string, unknown> | ToolError => {
  const failure = failureOf(answer, fallbackNext)
  if (failure !== undefined) return failure
  const result: Record<string, unknown> =
    answer.result !== null && typeof answer.result === 'object' ? { ...(answer.result as Record<string, unknown>) } : {}
  if (typeof result['next'] !== 'string' || result['next'] === '') result['next'] = fallbackNext
  if (typeof result['report'] !== 'string') result['report'] = ''
  return result
}

/** Evaluates imports against the architecture rules, with a coverage line (A1–A6). */
const krudo_rule_lint: Tool = vocabTool({
  noun: 'rule',
  verb: 'lint',
  title: 'Are the architecture rules kept?',
  more:
    'Evaluates the resolved imports of the krudo root against krudo/architecture/rules.yaml and reports the ' +
    'violations new since the baseline; the answer carries coverage per language, and a file krudo could not evaluate is unverified, never clean. ' +
    'A target that names a folder alone, over imports that resolve under the folder and match no other target of its rule, is a hint: it cannot match their imports; hints come only from a lint of the whole tree. ' +
    'With diff, only the files that differ between two revisions are read, at the head, measured from the base.',
  inputSchema: z.strictObject({
    root: commandText(z.string())
      .optional()
      .describe('The krudo root, relative to the current directory. Default: found upward.'),
    path: relativePath
      .optional()
      .describe(
        'Only this folder: relative to the current directory, under the krudo root. Default: the whole krudo root.'
      ),
    baseline: revision
      .optional()
      .describe('Violations present at this revision are grandfathered. Default: merge-base with the default branch.'),
    diff: revisionRange
      .optional()
      .describe(
        'Only the files that differ between two revisions, read at the head; the base is the baseline. With neither a path nor a baseline.'
      )
  }),
  outputSchema: z.object({
    ...baseOutput,
    ...factOutput,
    rules: z.string().optional().describe('The rules file that was evaluated, relative to the krudo root.'),
    hints: z
      .array(
        z.object({
          rule: z.string(),
          target: z.string(),
          text: z.string()
        })
      )
      .optional()
      .describe(
        'Targets that name a folder alone, over imports that resolve under them and match no other target of their rule: a note, never a finding.'
      ),
    baseline: z
      .object({
        revision: z.string().describe('The commit, or "none".'),
        from: z
          .string()
          .describe(
            'The default branch krudo found, the revision as --baseline gave it, the range as --diff gave it, or "none".'
          ),
        how: z
          .enum(['merge-base', 'given', 'diff', 'none'])
          .describe(
            'How it was chosen: the merge-base with the default branch, a revision given with --baseline, the base of a range given with --diff, or none.'
          )
      })
      .optional()
      .describe('What new findings are measured from, and how it was chosen.'),
    diff: z
      .object({
        from: z.string().describe('The range as it was given.'),
        base: z.string().describe('The commit the range starts at.'),
        head: z.string().describe('The commit the range ends at, the one that was read.'),
        files: z.array(z.string()).describe('Every file that differs, deleted ones included.')
      })
      .optional()
      .describe('The range --diff named and what it holds. Absent for a lint of the working tree.'),
    findings: z.array(findingSchema).optional().describe('The new violations.'),
    grandfathered: z.array(findingSchema).optional().describe('The violations already present at the baseline.'),
    unverified: z
      .array(
        z.object({
          path: z.string(),
          language: z.string(),
          reason: z.string().describe('Why it could not be evaluated.'),
          verifiedBy: z.string().describe('What would have verified it.')
        })
      )
      .optional()
      .describe('The files krudo could not evaluate. Never clean (F9).')
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['baseline'] === 'string' && args['baseline']) a.push('--baseline', args['baseline'])
    if (typeof args['diff'] === 'string' && args['diff']) a.push('--diff', args['diff'])
    if (typeof args['path'] === 'string' && args['path']) a.push(args['path'])
    return a
  }
})

// ---------------------------------------------------------------------------
// The skill tools (S9, S10)
// ---------------------------------------------------------------------------

/** The roots a skill can come from, in the order of precedence. */
const skillSource = z.enum(['repo', 'agents', 'claude', 'built-in', 'user'])

/** One copy of a skill: where it is, and its file when it has one (a built-in does not). */
const skillCopy = z.object({
  source: skillSource.describe(
    'krudo/skills (repo), .agents/skills (agents), .claude/skills (claude), a built-in, or ~/.config/krudo/skills (user).'
  ),
  path: z.string().optional().describe('The file, relative to the krudo root. Absent for a built-in.')
})

/** A skill name, as the Agent Skills standard writes it. */
const skillName = z
  .string()
  .min(1)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  .describe('The skill name: lower-case letters, digits and hyphens, the same as its folder.')

/** `--root`, the one option the skill tools share. */
const skillRoot = commandText(z.string())
  .min(1)
  .optional()
  .describe('The krudo root, relative to the current directory. Default: found upward.')

/** Lists every skill that resolves for this project, with every copy and every file that is not a skill. */
const krudo_skill_list: Tool = vocabTool({
  noun: 'skill',
  verb: 'list',
  title: 'Which skills can I use?',
  more:
    'Lists every skill this project has and the copy of each that resolves: krudo/skills, then .agents/skills and ' +
    '.claude/skills, then the built-ins, then ~/.config/krudo/skills. A skill in several roots resolves to the first ' +
    'and lists every copy; a file that is not a skill is listed with its reason.',
  inputSchema: z.strictObject({ root: skillRoot }),
  outputSchema: z.object({
    ...baseOutput,
    skills: z
      .array(
        z.object({
          name: skillName,
          description: z.string().describe('What the skill does and when to use it.'),
          source: skillSource.describe('The root of the copy that resolves.'),
          path: z.string().optional().describe('The file of the copy that resolves. Absent for a built-in.'),
          copies: z.array(skillCopy).optional().describe('Every copy, the one that resolves first.')
        })
      )
      .optional()
      .describe('Every skill, by name.'),
    invalid: z
      .array(z.object({ path: z.string(), reason: z.string() }))
      .optional()
      .describe('Files that are not skills krudo can read, each with its reason. They resolve to nothing.')
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    return a
  }
})

/** Reads one skill: the text of the copy that resolves, its frontmatter stripped. */
const krudo_skill_show: Tool = vocabTool({
  noun: 'skill',
  verb: 'show',
  title: 'Read one skill',
  more:
    'Reads one skill by name and gives the text of the copy that resolves, with its frontmatter stripped, and ' +
    'where that copy is. A skill in several roots resolves to the first.',
  inputSchema: z.strictObject({ name: skillName, root: skillRoot }),
  outputSchema: z.object({
    ...baseOutput,
    name: skillName.optional(),
    description: z.string().optional().describe('What the skill does and when to use it.'),
    source: skillSource.optional().describe('The root of the copy that resolves.'),
    path: z.string().optional().describe('The file of the copy that resolves. Absent for a built-in.'),
    text: z.string().optional().describe('The body of the skill: the file with its frontmatter stripped.'),
    copies: z.array(skillCopy).optional().describe('Every copy, the one that resolves first.')
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['name'] === 'string' && args['name']) a.push(args['name'])
    return a
  }
})

/** Checks every skill file and every binding in krudo.config.ts; deterministic, never a model. */
const krudo_skill_lint: Tool = vocabTool({
  noun: 'skill',
  verb: 'lint',
  title: 'Are the skills and their bindings sound?',
  more:
    'Checks every skill file under krudo/skills, .agents/skills, .claude/skills and ~/.config/krudo/skills against the ' +
    'Agent Skills format, and every skills.<slot> binding in krudo.config.ts against the skills that resolve. Each ' +
    'finding names the file to fix and the reason.',
  inputSchema: z.strictObject({ root: skillRoot }),
  outputSchema: z.object({
    ...baseOutput,
    skills: z.number().optional().describe('How many skills resolve. A file that is not a skill is not among them.'),
    findings: z
      .array(
        z.object({
          kind: z
            .enum(['file', 'config', 'binding'])
            .describe('A file that is not a skill, a bad skills field, or a binding that names no skill.'),
          path: z.string().describe('The file to fix.'),
          slot: z
            .enum(['review', 'design', 'planner', 'summarize', 'explain'])
            .optional()
            .describe('The slot of a binding finding.'),
          skill: z.string().optional().describe('The skill a binding finding names.'),
          reason: z.string().describe('What is wrong, in a sentence.')
        })
      )
      .optional()
      .describe('Everything that needs a fix.'),
    bindings: z
      .array(
        z.object({
          slot: z.enum(['review', 'design', 'planner', 'summarize', 'explain']),
          skill: skillName,
          source: skillSource.describe('The root of the copy that resolves.'),
          path: z.string().optional().describe('The file of the copy that resolves. Absent for a built-in.')
        })
      )
      .optional()
      .describe('Every binding that resolves, and where its skill comes from.')
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    return a
  }
})

// ---------------------------------------------------------------------------
// The evidence tools (F12, F13)
// ---------------------------------------------------------------------------

/** What one import resolves to: a path under the krudo root, a module kept as written, or unverified with what would verify it. */
const resolution = z.union([
  z.object({
    kind: z.literal('path'),
    path: z.string().describe('Where the import resolves, relative to the krudo root.')
  }),
  z.object({
    kind: z.literal('external'),
    specifier: z.string().describe('A package or a library, kept as written.')
  }),
  z.object({
    kind: z.literal('unverified'),
    reason: z.string().describe('Why krudo could not place it.'),
    verifiedBy: z.string().describe('What would place it.')
  })
])

/** An import krudo could not place, with what would verify it. */
const unverifiedFile = z.object({
  path: z.string().describe('The file, relative to the krudo root.'),
  language: z.string().describe('The language of the file.'),
  reason: z.string().describe('Why it could not be evaluated.'),
  verifiedBy: z.string().describe('What would have verified it.')
})

/** Gives the imports of one file and where each resolves, read in process; what the rule gate itself reads (F13). */
const krudo_evidence_imports: Tool = vocabTool({
  noun: 'evidence',
  verb: 'imports',
  title: 'What does this file import?',
  more:
    'Gives every import of one file with the line it is on and where it resolves, read in process. ' +
    'The answer carries coverage and the source it was read from; an import krudo could not place is ' +
    'unverified, with what would verify it.',
  inputSchema: z.strictObject({
    path: relativePath.describe('The file to read, relative to the current directory.'),
    root: commandText(z.string())
      .optional()
      .describe('The krudo root, relative to the current directory. Default: found upward.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    ...factOutput,
    path: z.string().optional().describe('The file, relative to the krudo root.'),
    language: z.string().optional().describe('The language of the file.'),
    imports: z
      .array(
        z.object({
          specifier: z.string().describe('The import as written.'),
          line: z.number().describe('The line it is on, 1-based.'),
          resolution: resolution.describe('Where it resolves.')
        })
      )
      .optional()
      .describe('Every import, in the order of the file.'),
    unverified: z
      .array(unverifiedFile)
      .optional()
      .describe('The file itself, when krudo could not evaluate it. Never clean (F9).')
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['path'] === 'string' && args['path']) a.push(args['path'])
    return a
  }
})

// ---------------------------------------------------------------------------
// The source tools (F1–F3, F10, F12, F13)
// ---------------------------------------------------------------------------

/** `--root`, as every tool that reads the code takes it. */
const codeRootOption = commandText(z.string())
  .optional()
  .describe('The krudo root, relative to the current directory. Default: found upward.')

/** What could be asked, per language of the tree: its files, and the sources that serve it. */
const sourceCoverage = z
  .array(
    z.object({
      language: z.string(),
      files: z.number(),
      sources: z
        .array(z.string())
        .describe('The configured sources that serve this language: agent-lsp, codebase-memory.')
    })
  )
  .optional()
  .describe('Per language of the tree: its files, and the sources that serve it. No source: nothing could be asked.')

/** The record of who answered (F1). */
const sourceRecord = z
  .array(
    z.object({
      source: z.string().describe('What answered: agent-lsp, codebase-memory.'),
      query: z.string().describe('What was asked of it.'),
      revision: z.string().describe('The revision it answered for.'),
      digest: z.string().optional().describe('A digest of the rows it answered.')
    })
  )
  .optional()
  .describe('Every source that answered, at which revision (F1).')

/** A check that could not run, with what would have verified it (F12). */
const unverifiedEvidence = z
  .array(z.object({ reason: z.string(), verifiedBy: z.string().describe('What would have verified it.') }))
  .optional()
  .describe('Why nothing could be verified: no source configured, a stale source, a source that did not answer.')

/** A source that did not decide, and why. */
const failedSource = z
  .array(z.object({ source: z.string(), reason: z.string() }))
  .optional()
  .describe('A source that could not be reached, was out of date, or found nothing: it did not decide.')

/** A place a source named. */
const located = z.object({
  path: z.string().describe('Under the krudo root when the file is there.'),
  line: z.number(),
  column: z.number().optional().describe('When the source gives one.')
})

/** Where two sources answered differently (F3). */
const disagreement = z
  .array(
    z.object({
      here: z.string().describe('The source whose rows are the answer.'),
      other: z.string().describe('The source it disagreed with.'),
      onlyHere: z.array(z.string()).describe('What only this answer has, as path:name.'),
      onlyThere: z.array(z.string()).describe('What only the other source has, as path:name.')
    })
  )
  .optional()
  .describe('Where two sources answered differently (F3).')

/** Who calls a symbol, per the sources; the language server wins a disagreement and the disagreement is recorded (F3). */
const krudo_evidence_callers: Tool = vocabTool({
  noun: 'evidence',
  verb: 'callers',
  title: 'Who calls this symbol?',
  more:
    'Asks the sources of designs.sources who calls a symbol. A language server answers with each call site: its ' +
    'file, line, column and the function that makes it. The graph answers with each caller symbol: its file and ' +
    'the line where it is declared, and no column. The answer carries coverage and the record of who answered; a ' +
    'stale or missing source is unverified, never clean, and when the sources disagree the language server wins ' +
    'and the disagreement is recorded.',
  inputSchema: z.strictObject({
    symbol: commandText(z.string().min(1)).describe('The symbol: a name, or a dotted path such as Order.total.'),
    rev: revision
      .optional()
      .describe('The revision to ask about. Default: the head. Another revision is stale for every source.'),
    root: codeRootOption
  }),
  outputSchema: z.object({
    ...baseOutput,
    symbol: z.string().optional().describe('The symbol as it was given.'),
    found: z.boolean().optional().describe('Whether a source knows the symbol.'),
    target: located.optional().describe('Where the symbol is.'),
    callers: z
      .array(
        z.object({
          path: z.string(),
          line: z.number(),
          column: z.number().optional(),
          name: z.string().describe('The function that makes the call; empty for a reference.'),
          kind: z
            .enum(['call', 'reference'])
            .describe('A call site, or a reference when the server has no call hierarchy for the item.'),
          source: z.string(),
          test: z.boolean().describe('Whether a test file makes the call.')
        })
      )
      .optional()
      .describe('One row per call site.'),
    disagreements: disagreement,
    failed: failedSource,
    unverified: unverifiedEvidence,
    coverage: sourceCoverage,
    sources: sourceRecord
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['rev'] === 'string' && args['rev']) a.push('--rev', args['rev'])
    if (typeof args['symbol'] === 'string' && args['symbol']) a.push(args['symbol'])
    return a
  }
})

/** What implements an interface, per the sources. */
const krudo_evidence_implementations: Tool = vocabTool({
  noun: 'evidence',
  verb: 'implementations',
  title: 'What implements this interface?',
  more:
    'Asks the sources of designs.sources which types implement an interface, each with its file, line and name. The ' +
    'answer carries coverage and the record of who answered; without a source it is unverified, never clean.',
  inputSchema: z.strictObject({
    interface: commandText(z.string().min(1)).describe('The interface: a name, or a dotted path such as app.Store.'),
    root: codeRootOption
  }),
  outputSchema: z.object({
    ...baseOutput,
    interface: z.string().optional().describe('The interface as it was given.'),
    found: z.boolean().optional(),
    target: located.optional(),
    implementations: z
      .array(
        z.object({
          path: z.string(),
          line: z.number(),
          column: z.number().optional(),
          name: z.string(),
          source: z.string()
        })
      )
      .optional()
      .describe('One row per implementing type.'),
    disagreements: disagreement,
    failed: failedSource,
    unverified: unverifiedEvidence,
    coverage: sourceCoverage,
    sources: sourceRecord
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['interface'] === 'string' && args['interface']) a.push(args['interface'])
    return a
  }
})

/** Symbols and files by name: the sources for symbols, the krudo root for files. */
const krudo_evidence_search: Tool = vocabTool({
  noun: 'evidence',
  verb: 'search',
  title: 'Where is this name?',
  more:
    'Asks the sources of designs.sources for the symbols whose name matches a query, and reads the krudo root in ' +
    'process for them too — the declarations oxc and the tree-sitter grammars find — so a search finds symbols ' +
    'without a source. The files whose path matches the query are read in process, by keyword and fuzzily. A call ' +
    'site still needs a source. When no source answered and the tree named no symbol, the answer is unverified. ' +
    'The answer carries coverage and the record of who answered.',
  inputSchema: z.strictObject({
    query: commandText(z.string().min(1)).describe(
      'Words every symbol name or file path must contain; a part of a word matches.'
    ),
    root: codeRootOption
  }),
  outputSchema: z.object({
    ...baseOutput,
    query: z.string().optional(),
    found: z.boolean().optional().describe('Whether anything was found.'),
    symbols: z
      .array(
        z.object({
          name: z.string(),
          kind: z.string().describe('function, method, class, interface, struct...'),
          path: z.string(),
          line: z.number(),
          column: z.number().optional(),
          source: z.string()
        })
      )
      .optional()
      .describe('At most 50 symbols, each with the source that has it.'),
    files: z
      .array(z.object({ path: z.string(), score: z.number() }))
      .optional()
      .describe('At most 20 files of the krudo root, best first.'),
    // Always empty: a search keeps every source's symbols, so there is nothing to disagree about.
    disagreements: disagreement,
    failed: failedSource,
    unverified: unverifiedEvidence,
    coverage: sourceCoverage,
    sources: sourceRecord
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['query'] === 'string' && args['query']) a.push(args['query'])
    return a
  }
})

// ---------------------------------------------------------------------------
// The recall tool (F8)
// ---------------------------------------------------------------------------

/** The kinds a recall searches, in the order its coverage lists them. */
const recallKinds = z.enum(['decision', 'finding', 'report-card', 'lesson'])

/** What was decided before, and why: a search of the artifacts, with no model (F8). */
const krudo_recall_search: Tool = vocabTool({
  noun: 'recall',
  verb: 'search',
  title: 'What was decided before?',
  more:
    "Searches the memory of record: every brief's decisions and findings, every design's decisions and open findings, every change's " +
    'decisions, open items and review findings, the report cards beside the briefs, and the lessons, findings and report cards of the memory ' +
    'file, and ' +
    "calls no model. A decision is found by its reason and by what it was about, and a design's or a change's id is itself a query. " +
    'Each hit names its kind, where it is and when; --tag keeps the search to the briefs of one feature.',
  inputSchema: z.strictObject({
    query: commandText(z.string().min(1)).describe('Words every hit must contain; a part of a word matches.'),
    tag: commandText(z.string().min(1))
      .optional()
      .describe('Keep the search to the briefs of one feature, as a requirement names it.'),
    root: commandText(z.string())
      .optional()
      .describe('The krudo root, relative to the current directory. Default: found upward.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    query: z.string().optional(),
    tag: z.string().optional().describe('The feature the search was kept to.'),
    hits: z
      .array(
        z.object({
          kind: recallKinds,
          title: z.string().describe('One line saying what it is.'),
          text: z
            .string()
            .describe('What it says: a gap with the reason it was passed over, a rule and why it was narrowed...'),
          path: z.string().describe('Where it is: under the krudo root, or the memory file.'),
          at: z.string().optional().describe('When, as the artifact records it.'),
          tags: z.array(z.string()).describe('The features of the brief it belongs to.'),
          score: z.number()
        })
      )
      .optional()
      .describe('Best first.'),
    coverage: z
      .array(z.object({ kind: recallKinds, documents: z.number() }))
      .optional()
      .describe('How many documents of each kind were searched.'),
    unverified: unverifiedEvidence,
    sources: z
      .array(
        z.object({
          source: z.string().describe('artifacts, or memory.'),
          query: z.string(),
          revision: z.string(),
          digest: z.string()
        })
      )
      .optional()
      .describe('What was searched: the artifacts at the head, and the memory file when there is one (F12).')
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['tag'] === 'string' && args['tag']) a.push('--tag', args['tag'])
    if (typeof args['query'] === 'string' && args['query']) a.push(args['query'])
    return a
  }
})

/**
 * The registry check (P9). Returns every reason a tool is refused; an empty
 * list accepts it. A name must be `krudo_<noun>_<verb>` with a verb from the
 * vocabulary, and the annotations, `readsOnly` and `userGate` must agree
 * with that verb, and the first line of the description must be the title
 * followed by what the verb costs.
 */
export const checkTool = (tool: Tool): ReadonlyArray<string> => {
  const reasons: string[] = []
  const parsed = parseToolName(tool.name)
  if (parsed === undefined) {
    const name = /^krudo_[a-z][a-z0-9]*_[a-z_]+$/.test(tool.name)
      ? `${tool.name}: the verb is outside the vocabulary (${verbs.join(', ')})`
      : `${tool.name}: the name is not krudo_<noun>_<verb>`
    reasons.push(name)
  }
  const verb = tool.verb ?? parsed?.verb
  if (verb === undefined) {
    reasons.push(`${tool.name}: the tool carries no verb`)
    return reasons
  }
  if (parsed !== undefined && parsed.verb !== verb)
    reasons.push(`${tool.name}: the verb in the name is not the verb it carries`)
  if (tool.noun !== undefined && parsed !== undefined && tool.noun !== parsed.noun) {
    reasons.push(`${tool.name}: the noun in the name is not the noun it carries`)
  }
  if (tool.name !== `krudo_${tool.noun ?? parsed?.noun}_${verb}`) {
    reasons.push(`${tool.name}: the name is not krudo_<noun>_<verb>`)
  }
  const c = contract(verb)
  if (tool.annotations.readOnlyHint !== c.readOnly) {
    reasons.push(`${tool.name}: readOnlyHint ${tool.annotations.readOnlyHint} disagrees with the verb "${verb}"`)
  }
  if (tool.readsOnly !== c.readOnly) reasons.push(`${tool.name}: readsOnly disagrees with the verb "${verb}"`)
  if ((tool.userGate === true) !== c.userGate) reasons.push(`${tool.name}: userGate disagrees with the verb "${verb}"`)
  const firstLine = describeVerb(verb, tool.title, tool.proposal ?? true)
  if (tool.description.split('\n')[0] !== firstLine) {
    reasons.push(`${tool.name}: the first line of the description is not "${firstLine}"`)
  }
  if (tool.userGate === true && tool.userQuestion === undefined) {
    reasons.push(`${tool.name}: a user-gated tool gives no question to put to the user (P3)`)
  }
  const shape = tool.outputSchema.shape
  for (const field of ['next', 'report'] as const) {
    if (!(field in shape)) reasons.push(`${tool.name}: the output does not declare ${field}`)
  }
  return reasons
}

/**
 * The registry as a whole (P5): every tool passes `checkTool`, and no two
 * tools share a noun and a verb. Two nouns may share a verb (`rule lint` and
 * `skill lint`); one noun never has two tools for a verb. Returns every
 * reason; an empty list accepts the registry.
 */
export const checkRegistry = (registry: ReadonlyArray<Tool>): ReadonlyArray<string> => {
  const reasons: string[] = []
  const byVerb = new Map<string, string>()
  for (const tool of registry) {
    reasons.push(...checkTool(tool))
    if (tool.verb === undefined) continue
    const key = `${tool.noun}_${tool.verb}`
    const first = byVerb.get(key)
    if (first !== undefined)
      reasons.push(`${tool.name}: two tools with the noun and verb "${key}" (${first} and ${tool.name})`)
    else byVerb.set(key, tool.name)
  }
  return reasons
}

// ---------------------------------------------------------------------------
// The design tools (D1–D8, P2, P3)
// ---------------------------------------------------------------------------

const gate = z.enum(['touched-paths', 'layers', 'blast-radius', 'interfaces'])
const gateStatus = z.enum(['clean', 'finding', 'unverified'])
const designState = z.enum(['proposed', 'shape-agreed', 'tasks-agreed', 'agreed'])
const designId = z
  .string()
  .regex(/^d_[0-9a-f]{12}$/)
  .describe('The design id, as krudo feature list names it.')
const designRoot = commandText(z.string())
  .optional()
  .describe('The krudo root, relative to the current directory. Default: found upward.')

/** One item of a gate run: a finding, or a check that could not run (decision 54). */
const gateItem = z.object({
  n: z.number().describe('The number --pass <n> names.'),
  kind: z.enum(['finding', 'unverified']),
  gate,
  key: z.string().describe('Recognised across runs, so a pass-over is remembered.'),
  path: z.string().optional(),
  line: z.number().optional(),
  rule: z.string().optional(),
  severity: z.enum(['error', 'warning']),
  text: z.string(),
  verifiedBy: z.string().optional().describe('For an unverified check: what would have verified it.'),
  passed: z
    .object({ reason: z.string(), at: z.string(), by: z.string() })
    .optional()
    .describe('Set when the user passed this item over, with the reason.')
})

/** What every design answer rests on (P2): the gates, what they found, and the facts' coverage and sources. */
const designBasis = {
  gates: z
    .array(z.object({ gate, status: gateStatus }))
    .optional()
    .describe('D2 touched-paths, D3 layers, D4 blast-radius, D5 interfaces: what each came to.'),
  items: z.array(gateItem).optional().describe('The findings, then the checks that could not run, numbered.'),
  callers: z
    .array(
      z.object({
        interface: z.string(),
        path: z.string(),
        source: z.string().describe('The source that answered; "none" when nothing was asked.'),
        rows: z.array(z.object({ path: z.string(), line: z.number().optional(), name: z.string() })).optional(),
        note: z.string().optional()
      })
    )
    .optional()
    .describe('Who calls each interface, as the sources answered (D4).'),
  ...factOutput
}

const krudo_feature_plan: Tool = vocabTool({
  noun: 'feature',
  verb: 'plan',
  title: 'What shape should this work take?',
  more:
    'The Planner reads the goal, the architecture as krudo/architecture/rules.yaml states it, what krudo rule lint finds at the head, ' +
    'and the brief when one is named; it proposes the interfaces, the phases and the tasks with the paths they touch, and the decisions it needs from the user. ' +
    'Four code gates then check the proposal against the tree, the rules and the sources of designs.sources; a check that could not run is unverified, never clean. ' +
    'The design is written under krudo/designs/<id>/. Only the user agrees it: krudo feature agree.',
  inputSchema: z.strictObject({
    root: designRoot,
    goal: commandText(z.string().min(1)).describe("What is to be built, in the user's words."),
    for: commandText(z.string()).optional().describe('The brief the design is for, by id.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    design: designId.optional(),
    state: designState.optional(),
    goal: z.string().optional(),
    revision: z.string().optional().describe('The head the gates ran at.'),
    ...designBasis
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['for'] === 'string' && args['for']) a.push('--for', args['for'])
    if (typeof args['goal'] === 'string' && args['goal']) a.push(args['goal'])
    return a
  }
})

const krudo_feature_list: Tool = vocabTool({
  noun: 'feature',
  verb: 'list',
  title: 'Which designs are there?',
  more:
    'Every design under krudo/designs/, newest first, with its state and the command that takes it further; ' +
    'each names how many of its tasks are done. A folder that cannot be read is named with the reason.',
  inputSchema: z.strictObject({ root: designRoot }),
  outputSchema: z.object({
    ...baseOutput,
    designs: z
      .array(
        z.object({
          id: designId,
          goal: z.string(),
          state: designState,
          brief: z.string().optional(),
          openedAt: z.string(),
          next: z.string(),
          tasks: z.object({ done: z.number(), total: z.number() })
        })
      )
      .optional(),
    invalid: z.array(z.object({ path: z.string(), reason: z.string() })).optional()
  }),
  toArgs: (args) => (typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : [])
})

const krudo_feature_lint: Tool = vocabTool({
  noun: 'feature',
  verb: 'lint',
  title: 'Does the design still hold?',
  more:
    'The four code gates again at the head of a design, with every pass-over it remembers, numbering what they found: ' +
    'item n is what krudo feature agree --pass <n> names. Nothing is written.',
  inputSchema: z.strictObject({ root: designRoot, design: designId }),
  outputSchema: z.object({
    ...baseOutput,
    design: designId.optional(),
    state: designState.optional(),
    goal: z.string().optional(),
    revision: z.string().optional(),
    ...designBasis
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['design'] === 'string' && args['design']) a.push(args['design'])
    return a
  }
})

/** The phrase naming the items a call passes over, for the user's question. */
const passingPhrase = (pass: unknown): string => {
  if (typeof pass === 'number') return `, passing item ${pass} over`
  if (Array.isArray(pass) && pass.length > 0) return `, passing items ${pass.join(' and ')} over`
  return ''
}

/** The question krudo_feature_agree puts to the user: the part of the design, and any item passed over. */
const designAgreeQuestion = (args: Record<string, unknown>): string => {
  const design = typeof args['design'] === 'string' ? args['design'] : 'this design'
  const part = args['part'] === 'tasks' ? 'tasks' : 'shape'
  return `Do you, the user, agree the ${part} of design ${design}${passingPhrase(args['pass'])}? Only the user agrees.`
}

const krudo_feature_agree: Tool = {
  ...vocabTool({
    noun: 'feature',
    verb: 'agree',
    title: 'The user agrees the design',
    more:
      'Only the user. The code gates run first; the agreement is refused, and recorded as refused, while an item is open or a check ' +
      'could not run, unless the items are passed over with --pass <n> and --reason — several items may be passed in one call, one reason each — ' +
      'as in krudo feature agree <id> shape --pass 2 --reason "why" --pass 5 --reason "also why". ' +
      'Agreeing the shape accepts the summary, the interfaces ' +
      'and the phases; agreeing the tasks accepts the task list; a design is agreed when both are. ' +
      'Every decision is appended to krudo/designs/<id>/decisions.jsonl.',
    inputSchema: z
      .strictObject({
        root: designRoot,
        design: designId,
        part: z
          .enum(['shape', 'tasks'])
          .describe('What to agree: the shape (summary, interfaces, phases) or the tasks.'),
        pass: z
          .union([z.number().int().min(1), z.array(z.number().int().min(1))])
          .optional()
          .describe('Pass these items over, as krudo feature lint numbered them. One number, or a list.'),
        reason: z
          .union([commandText(z.string()), z.array(commandText(z.string()))])
          .optional()
          .describe('Why each named item is passed over. One reason for all of them, or one per pass, in order.'),
        reason_file: commandText(z.string())
          .optional()
          .describe('A file of reasons, one line per passed-over item. Not with reason.')
      })
      .refine(
        (value) =>
          value.pass === undefined ||
          (typeof value.reason === 'string' && value.reason !== '') ||
          (Array.isArray(value.reason) && value.reason.length > 0) ||
          (typeof value.reason_file === 'string' && value.reason_file !== ''),
        {
          message: 'reason is required with pass',
          path: ['reason']
        }
      ),
    outputSchema: z.object({
      ...baseOutput,
      design: designId.optional(),
      part: z.enum(['shape', 'tasks']).optional(),
      agreed: z.boolean().optional(),
      state: designState.optional(),
      passed: z.array(z.object({ n: z.number(), reason: z.string() })).optional(),
      ...designBasis
    }),
    toArgs: (args) => {
      const a: string[] = []
      if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
      if (typeof args['design'] === 'string' && args['design']) a.push(args['design'])
      if (args['part'] === 'shape' || args['part'] === 'tasks') a.push(args['part'])
      // One number or a list: both expand to repeated --pass flags.
      const passes = typeof args['pass'] === 'number' ? [args['pass']] : Array.isArray(args['pass']) ? args['pass'] : []
      for (const n of passes) a.push('--pass', String(n))
      const reasons =
        typeof args['reason'] === 'string' ? [args['reason']] : Array.isArray(args['reason']) ? args['reason'] : []
      for (const r of reasons) a.push('--reason', r)
      if (typeof args['reason_file'] === 'string' && args['reason_file']) a.push('--reason-file', args['reason_file'])
      return a
    }
  }),
  userQuestion: designAgreeQuestion
}

const krudo_feature_review: Tool = vocabTool({
  noun: 'feature',
  verb: 'review',
  title: 'Do the tasks still deliver the agreed shape?',
  more:
    'Needs the shape agreed. The code gates run at the head; then the Planner, as a reviewer, reads the design as agreed and what the head ' +
    'shows of it — which paths of each task are there, whether each interface is implemented, asked of the sources of designs.sources — ' +
    'and says what the tasks amount to and every risk it can see, each anchored at a file and line. ' +
    'The review is written to krudo/designs/<id>/findings.json.',
  inputSchema: z.strictObject({ root: designRoot, design: designId }),
  outputSchema: z.object({
    ...baseOutput,
    design: designId.optional(),
    state: designState.optional(),
    goal: z.string().optional(),
    revision: z.string().optional(),
    onCourse: z.boolean().optional(),
    summary: z.string().optional(),
    findings: z
      .array(z.object({ path: z.string(), line: z.number(), severity: z.enum(['error', 'warning']), text: z.string() }))
      .optional()
      .describe('The advisory findings, each anchored in a touched file.'),
    implementations: z
      .array(
        z.object({
          interface: z.string(),
          status: z.enum(['implemented', 'elsewhere', 'missing', 'unverified', 'new']),
          where: z.string().optional().describe('Where the symbol is at the head, when a source locates it.'),
          detail: z.string().optional()
        })
      )
      .optional()
      .describe(
        'Whether each interface is implemented at the head, per the sources: the symbol located in the file the design names. elsewhere: located in another file than the design names.'
      ),
    unverified: z.array(z.object({ reason: z.string(), verifiedBy: z.string() })).optional(),
    ...designBasis
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['design'] === 'string' && args['design']) a.push(args['design'])
    return a
  }
})

const krudo_feature_import: Tool = vocabTool({
  noun: 'feature',
  verb: 'import',
  title: 'Bring an OpenSpec change in',
  more:
    'Reads proposal.md, design.md and tasks.md from the folder of an OpenSpec change and writes a design from them: ' +
    'each fenced block of design.md an interface, each checklist item of tasks.md a task with the paths it cites. ' +
    'The code gates then run as for krudo feature plan.',
  inputSchema: z.strictObject({
    root: designRoot,
    folder: commandText(z.string().min(1)).describe("The OpenSpec change's folder, relative to the current directory.")
  }),
  outputSchema: z.object({
    ...baseOutput,
    design: designId.optional(),
    state: designState.optional(),
    goal: z.string().optional(),
    revision: z.string().optional(),
    ...designBasis
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['folder'] === 'string' && args['folder']) a.push(args['folder'])
    return a
  }
})

/** The question the orchestrator answers: assign the agreed tasks of one design. */
const krudo_feature_assign: Tool = vocabTool({
  noun: 'feature',
  verb: 'assign',
  title: 'Who builds each slice?',
  more:
    'Calls the orchestrator to assign the agreed tasks to the roster (R1, R6): it returns the task tree with an ' +
    'assignee and dependsOn per task, and writes it to krudo/designs/<id>/tasks.md (R4); an assigned decision naming ' +
    'the agents is appended to krudo/designs/<id>/decisions.jsonl. The orchestrator may not ' +
    'redesign: every agreed task must be assigned, none invented, no path changed, and the R6 gate in code refuses ' +
    'a drifted answer. It needs agents under krudo/agents/ — see krudo_agents_list.',
  inputSchema: z.strictObject({ root: designRoot, design: designId }),
  outputSchema: z.object({
    ...baseOutput,
    design: designId.optional(),
    state: designState.optional(),
    goal: z.string().optional(),
    agents: z.array(z.string()).optional().describe('The agents the tasks were assigned to, roster order.'),
    tasks: z
      .array(
        z.object({
          phase: z.string().describe('The phase the task is in, as the shape file orders it.'),
          name: z.string().describe('The task, as the shape file names it.'),
          assignee: z.string().describe('The agent that builds the task.'),
          dependsOn: z.array(z.string()).optional().describe('The tasks to finish first.'),
          claims: z.array(z.string()).optional().describe('The claim codes the task serves.'),
          path: z.string().describe('The tasks file, relative to the krudo root.'),
          line: z.number().describe('The line the task sits on in that file.')
        })
      )
      .optional()
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['design'] === 'string' && args['design']) a.push(args['design'])
    return a
  }
})

// ---------------------------------------------------------------------------
// The roster tools (R1–R5, P2, P3)
// ---------------------------------------------------------------------------

// The runner values are R1's (decision 102): the CLI answers `model` and
// `headless-agent` — not the hosts of `setup init`.
const rosterAgentRunner = z.enum(['model', 'headless-agent'])

const rosterAgent = z.object({
  name: z.string().describe('The agent file name, without .md; a lower-case word with digits and dashes.'),
  description: z.string().describe('What the agent is for; the one field lint requires.'),
  runner: rosterAgentRunner,
  permissions: z
    .object({
      command: z.array(z.string()).optional().describe('Commands the agent may run, under the command runner.')
    })
    .optional(),
  skills: z.array(z.string()).describe('The skills the agent is bound to, under the agent skill slot.')
})

const rosterInvalid = z.object({
  path: z.string().describe('The file, relative to the krudo root.'),
  reason: z.string().describe('Why the file is not an agent krudo can read.')
})

const rosterRoot = commandText(z.string())
  .optional()
  .describe('The krudo root, relative to the current directory. Default: found upward.')

const krudo_agents_list: Tool = vocabTool({
  noun: 'agents',
  verb: 'list',
  title: 'Who is on the agents list?',
  more:
    'Every agent file under krudo/agents/ — or the folder designs.roster names (R1): one entry per agent krudo can read — its name, its description, ' +
    'its runner and permissions, the skills it is bound to — and every file it cannot read, with the reason, ' +
    'never fatal to another agent (R2). No model is called; it is the answer `feature assign` assigns the agreed tasks to.',
  inputSchema: z.strictObject({ root: rosterRoot }),
  outputSchema: z.object({
    ...baseOutput,
    agents: z.array(rosterAgent).optional(),
    invalid: z.array(rosterInvalid).optional()
  }),
  toArgs: (args) => (typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : [])
})

const krudo_agents_lint: Tool = vocabTool({
  noun: 'agents',
  verb: 'lint',
  title: 'Does every agent say what it is for?',
  more:
    'The one gate of the agents list (R2, R3): every agent file needs a description, an edit glob the path matches read, ' +
    'and a skill that resolves through the agent slot (R6). It names the check of every finding — description, glob ' +
    'or skill — and every file it cannot read, with the reason. Nothing is written.',
  inputSchema: z.strictObject({ root: rosterRoot }),
  outputSchema: z.object({
    ...baseOutput,
    findings: z
      .array(
        z.object({
          file: z.string().describe('The agent file, relative to the krudo root.'),
          check: z.enum(['description', 'glob', 'skill']).describe('The check the finding came from.'),
          text: z.string().describe('What the check found.')
        })
      )
      .optional(),
    invalid: z.array(rosterInvalid).optional()
  }),
  toArgs: (args) => (typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : [])
})

// ---------------------------------------------------------------------------
// The change tools (C1–C13, P2, P3)
// ---------------------------------------------------------------------------

const changeGate = z.enum(['rules', 'guard', 'scope', 'contract', 'rules-verdict', 'claims', 'review'])
const changeGateStatus = z.enum(['clean', 'finding', 'unverified', 'not-linked'])
const changeState = z.enum(['opened', 'agreed', 'rejected'])
const changeId = z
  .string()
  .regex(/^c_[0-9a-f]{12}$/)
  .describe('The change id, as krudo change list names it.')
const changeRoot = commandText(z.string())
  .optional()
  .describe('The krudo root, relative to the current directory. Default: found upward.')

/** A target as it resolved: how it was given, its two revisions, and the files that differ. */
const changeTarget = z.object({
  given: z.string().describe('The target as it was given: pr:<n>, branch:<name> or <a>..<b>.'),
  kind: z.enum(['pr', 'branch', 'range']),
  base: z.string().describe('The commit the change is measured from.'),
  head: z.string().describe("The commit the change's tree was read at."),
  baseLabel: z.string().describe('The base as it was named: a branch, a revision, a sha.'),
  headLabel: z.string().describe('The head as it was named.'),
  files: z
    .array(
      z.object({ path: z.string(), status: z.string().describe('A added, M modified, D deleted, T type changed.') })
    )
    .describe('Every file that differs between the two revisions.'),
  pullRequest: z
    .object({
      number: z.number(),
      title: z.string(),
      url: z.string(),
      state: z.string().describe('OPEN, MERGED or CLOSED, as gh spells it.'),
      baseRef: z.string(),
      headRef: z.string()
    })
    .optional()
})

const changeLinks = z.object({
  design: designId.optional().describe('The design the change is linked to.'),
  brief: z.string().optional().describe('The brief the change is linked to, by id.'),
  delivers: z
    .array(z.string())
    .optional()
    .describe('The task ids of the design the change delivers; the gates held it to those tasks alone.')
})

/** One item of a change's gate run: a finding, or a check that could not run (decision 71). */
const changeItem = z.object({
  n: z.number().describe('The number --pass <n> names.'),
  kind: z.enum(['finding', 'unverified']),
  gate: changeGate,
  key: z.string().describe('Recognised across runs, so a pass-over is remembered.'),
  path: z.string().optional(),
  line: z.number().optional(),
  rule: z.string().optional().describe('The rule a rules or guard finding names.'),
  severity: z.enum(['error', 'warning']),
  text: z.string(),
  verifiedBy: z.string().optional().describe('For an unverified check: what would have verified it.'),
  passed: z
    .object({ reason: z.string(), at: z.string(), by: z.string() })
    .optional()
    .describe('Set when the user passed this item over, with the reason.')
})

/** What every change answer that ran the gates rests on (P2). */
const changeBasis = {
  target: changeTarget.optional(),
  links: changeLinks.optional(),
  gates: z
    .array(z.object({ gate: changeGate, status: changeGateStatus }))
    .optional()
    .describe(
      'C1 rules, C2 guard, C3 scope, C4 contract, C5 claims and C9 review: what each came to. not-linked: the design or brief the gate needs is absent, so it did not run.'
    ),
  items: z.array(changeItem).optional().describe('The findings, then the checks that could not run, numbered.'),
  contract: z
    .array(
      z.object({
        interface: z.string(),
        status: z.enum(['implemented', 'elsewhere', 'missing', 'new', 'unverified']),
        where: z.string().optional().describe('Where the interface is declared at the head.'),
        detail: z.string().optional()
      })
    )
    .optional()
    .describe('Whether each interface of the linked design is implemented at the head, per the sources (C4).'),
  claims: z
    .object({
      brief: z.string(),
      done: z.boolean().describe('Whether krudo done passes over the working tree.'),
      claimsBeforeCode: z
        .union([z.boolean(), z.literal('unknown')])
        .describe("The report card's: whether the claims failed when first run."),
      reasons: z.array(z.string()).describe('Why krudo done does not pass; empty when it does.')
    })
    .optional()
    .describe('What krudo done says of the linked brief (C5).'),
  ...factOutput
}

/** One advisory finding of the review, anchored where it applies. */
const changeFinding = z.object({
  path: z.string(),
  line: z.number(),
  severity: z.enum(['error', 'warning']),
  text: z.string()
})

/** What a change's target may be: pr:<n>, branch:<name>, or <a>..<b> with two revisions and nothing more between them. */
const isChangeTarget = (given: string): boolean => {
  if (/^pr:\d+$/.test(given)) return true
  if (given.startsWith('branch:')) return new RegExp(REVISION_REGEX_STRING).test(given.slice(7))
  const parts = given.split('..')
  return parts.length === 2 && parts.every((part) => new RegExp(REVISION_REGEX_STRING).test(part ?? ''))
}

/** The head of a change answer, before the basis. */
const changeHead = {
  change: changeId.optional(),
  state: changeState.optional(),
  revision: z.string().optional().describe('The head the gates ran at.')
}

const krudo_change_open: Tool = vocabTool({
  noun: 'change',
  verb: 'open',
  proposal: false,
  title: 'What does this change break?',
  more:
    'Gathers the diff of a pull request, a branch or a range and runs the five blocking checks — the architecture rules, the guard fouls, the scope of the linked design, ' +
    'its interfaces at the head and krudo done for the linked brief — reading the tree at the head through git; a check that could not run is unverified, never clean. ' +
    'With delivers, the change names the tasks of the design it delivers, and the scope and contract checks hold it to those tasks alone. ' +
    'The change is written under krudo/changes/<id>/. Only the user agrees or rejects it: krudo change agree, krudo change reject.',
  inputSchema: z.strictObject({
    root: changeRoot,
    target: z
      .string()
      .min(1)
      .max(400)
      .refine(isChangeTarget)
      .describe('What to open: pr:<n>, branch:<name> or <a>..<b>.'),

    design: designId
      .optional()
      .describe('The design the change delivers; its tasks scope the diff and its interfaces are checked.'),
    brief: commandText(z.string()).optional().describe('The brief the change delivers, by id; krudo done is judged.'),
    delivers: z
      .array(commandText(z.string().min(1)))
      .min(1)
      .optional()
      .describe(
        'The task ids of the design this change delivers, comma separated in krudo: --delivers T1,T3. Needs design. Refused before anything is written when it names a task the design does not have, when the list is empty, or when it names an id twice.'
      )
  }),
  outputSchema: z.object({ ...baseOutput, ...changeHead, ...changeBasis }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['design'] === 'string' && args['design']) a.push('--design', args['design'])
    if (typeof args['brief'] === 'string' && args['brief']) a.push('--brief', args['brief'])
    if (
      Array.isArray(args['delivers']) &&
      args['delivers'].every((id) => typeof id === 'string') &&
      args['delivers'].length > 0
    )
      a.push('--delivers', (args['delivers'] as Array<string>).join(','))
    if (typeof args['target'] === 'string' && args['target']) a.push(args['target'])
    return a
  }
})

const krudo_change_list: Tool = vocabTool({
  noun: 'change',
  verb: 'list',
  title: 'Which changes are there?',
  more:
    'Every change under krudo/changes/, newest first, with its state and the command that takes it further; ' +
    'a folder that cannot be read is named with the reason.',
  inputSchema: z.strictObject({ root: changeRoot }),
  outputSchema: z.object({
    ...baseOutput,
    changes: z
      .array(
        z.object({
          id: changeId,
          target: z.string(),
          state: changeState,
          design: designId.optional(),
          brief: z.string().optional(),
          delivers: z.array(z.string()).optional().describe('The tasks of the design the change delivers.'),
          openedAt: z.string(),
          head: z.string().describe('The head the target was last resolved to.'),
          next: z.string()
        })
      )
      .optional(),
    invalid: z.array(z.object({ path: z.string(), reason: z.string() })).optional()
  }),
  toArgs: (args) => (typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : [])
})

const krudo_change_lint: Tool = vocabTool({
  noun: 'change',
  verb: 'lint',
  title: 'Is the change ready to agree?',
  more:
    'The five blocking checks again at the head the target now has, with every pass-over the change remembers, and the review check of krudo change agree; ' +
    'a check that could not run is unverified, never clean. Item n is what krudo change agree --pass <n> names. Nothing is written.',
  inputSchema: z.strictObject({ root: changeRoot, change: changeId }),
  outputSchema: z.object({ ...baseOutput, ...changeHead, ...changeBasis }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['change'] === 'string' && args['change']) a.push(args['change'])
    return a
  }
})

const krudo_change_review: Tool = vocabTool({
  noun: 'change',
  verb: 'review',
  title: 'What does the change do, and where are the risks?',
  more:
    'The blocking checks run at the head; then the Summarizer says what the change does, one digest per file of the diff, and the Reviewer names every risk, ' +
    'missing test and drift, each anchored at a line the diff changed. Written to krudo/changes/<id>/summary.md and findings.json.',
  inputSchema: z.strictObject({ root: changeRoot, change: changeId }),
  outputSchema: z.object({
    ...baseOutput,
    ...changeHead,
    summary: z.string().optional().describe('What the change does, in business terms.'),
    digest: z
      .array(z.object({ path: z.string(), digest: z.string() }))
      .optional()
      .describe('One digest per file of the diff.'),
    findings: z.array(changeFinding).optional().describe('The advisory findings, each anchored on a changed line.'),
    effort: z
      .object({
        summarizer: z.object({ attempts: z.number(), seconds: z.number() }).optional(),
        reviewer: z.object({ attempts: z.number(), seconds: z.number() }).optional()
      })
      .optional()
      .describe(
        'How many times each role was asked, and for how long in seconds; a role that was never asked is absent.'
      ),
    ...changeBasis
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['change'] === 'string' && args['change']) a.push(args['change'])
    return a
  }
})

const krudo_change_ask: Tool = vocabTool({
  noun: 'change',
  verb: 'ask',
  title: 'Is this passage within the contract?',
  more:
    'Answers a question about a passage of the change quoted with --at <path>:<line> or <path>:<line>-<line>, and says whether the passage matches the contract ' +
    '(the interfaces of the linked design, the agreed requirements of the linked brief), conflicts with it, or is outside it. ' +
    'Every claim rests on a citation that resolves at the head. Nothing is written.',
  inputSchema: z.strictObject({
    root: changeRoot,
    change: changeId,
    question: commandText(z.string().min(1)).describe('What you want to know, in your words.'),
    at: commandText(
      z
        .string()
        .min(1)
        .regex(/^.+:\d+(-\d+)?$/)
    ).describe('The passage asked about: <path>:<line> or <path>:<line>-<line>, as it stands at the head.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    ...changeHead,
    question: z.string().optional(),
    at: z
      .object({ path: z.string(), from: z.number(), to: z.number() })
      .optional()
      .describe('The passage asked about.'),
    quote: z.string().optional().describe('The quoted lines at the head.'),
    relation: z
      .enum(['matches', 'conflicts', 'outside'])
      .optional()
      .describe('How the passage stands to the contract.'),
    answer: z.string().optional(),
    citations: z.array(z.object({ path: z.string(), line: z.number() })).optional(),
    contract: changeLinks.optional(),
    sources: factOutput.sources
  }),
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
    if (typeof args['change'] === 'string' && args['change']) a.push(args['change'])
    if (typeof args['question'] === 'string' && args['question']) a.push(args['question'])
    if (typeof args['at'] === 'string' && args['at']) a.push('--at', args['at'])
    return a
  }
})

/** The question krudo_change_agree puts to the user: the change, any item passed over, and whether it will be posted. */
const changeAgreeQuestion = (args: Record<string, unknown>): string => {
  const change = typeof args['change'] === 'string' ? args['change'] : 'this change'
  const post = args['post'] === true ? ', and posting the approval to its pull request' : ''
  return `Do you, the user, agree change ${change}${passingPhrase(args['pass'])}${post}? Only the user agrees.`
}

/** The question krudo_change_reject puts to the user. */
const changeRejectQuestion = (args: Record<string, unknown>): string => {
  const change = typeof args['change'] === 'string' ? args['change'] : 'this change'
  const post = args['post'] === true ? ', and posting the rejection to its pull request' : ''
  return `Do you, the user, reject change ${change}${post}? Only the user decides.`
}

const krudo_change_agree: Tool = {
  ...vocabTool({
    noun: 'change',
    verb: 'agree',
    title: 'The user agrees the change',
    more:
      'Only the user. The blocking checks and the review check run first; the agreement is refused, and recorded as refused, while an item is open, a check could not run ' +
      'or no review exists at the head, unless the items are passed over with --pass <n> and --reason — several items may be passed in one call, one reason each — ' +
      'as in krudo change agree <id> --pass 2 --reason "why" --pass 5 --reason "also why". ' +
      'With post, the approval is posted to the pull request (gh pr review --approve). Every decision is appended to krudo/changes/<id>/decisions.jsonl. ' +
      'Agreeing a change that names the tasks it delivers ticks each of them in krudo/designs/<design>/tasks.md; the agreement stands when the tick cannot be written, and tickError names the file to fix by hand.',
    inputSchema: z
      .strictObject({
        root: changeRoot,
        change: changeId,
        pass: z
          .union([z.number().int().min(1), z.array(z.number().int().min(1))])
          .optional()
          .describe('Pass these items over, as krudo change lint numbered them. One number, or a list.'),
        reason: z
          .union([commandText(z.string()), z.array(commandText(z.string()))])
          .optional()
          .describe('Why each named item is passed over. One reason for all of them, or one per pass, in order.'),
        reason_file: commandText(z.string())
          .optional()
          .describe('A file of reasons, one line per passed-over item. Not with reason.'),
        post: z.boolean().optional().describe('Post the approval to the pull request (gh pr review --approve).')
      })
      .refine(
        (value) =>
          value.pass === undefined ||
          (typeof value.reason === 'string' && value.reason !== '') ||
          (Array.isArray(value.reason) && value.reason.length > 0) ||
          (typeof value.reason_file === 'string' && value.reason_file !== ''),
        {
          message: 'reason is required with pass',
          path: ['reason']
        }
      ),
    outputSchema: z.object({
      ...baseOutput,
      change: changeId.optional(),
      agreed: z.boolean().optional(),
      state: changeState.optional(),
      passed: z.array(z.object({ n: z.number(), reason: z.string() })).optional(),
      review: z
        .object({ at: z.string(), revision: z.string(), findings: z.number() })
        .optional()
        .describe('The review the agreement rests on.'),
      posted: z.boolean().optional().describe('With post: whether the approval reached the pull request.'),
      postError: z.string().optional().describe('Why it did not, when it did not.'),
      ticked: z
        .array(z.string())
        .optional()
        .describe('The delivered tasks the agreement ticked in krudo/designs/<design>/tasks.md.'),
      tickError: z
        .string()
        .optional()
        .describe(
          'Why no task was ticked, when none was: the agreement stands, and the message names the file to tick by hand.'
        ),
      ...changeBasis
    }),
    toArgs: (args) => {
      const a: string[] = []
      if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
      if (typeof args['change'] === 'string' && args['change']) a.push(args['change'])
      // One number or a list: both expand to repeated --pass flags.
      const passes = typeof args['pass'] === 'number' ? [args['pass']] : Array.isArray(args['pass']) ? args['pass'] : []
      for (const n of passes) a.push('--pass', String(n))
      const reasons =
        typeof args['reason'] === 'string' ? [args['reason']] : Array.isArray(args['reason']) ? args['reason'] : []
      for (const r of reasons) a.push('--reason', r)
      if (typeof args['reason_file'] === 'string' && args['reason_file']) a.push('--reason-file', args['reason_file'])
      if (args['post'] === true) a.push('--post')
      return a
    }
  }),
  userQuestion: changeAgreeQuestion
}

const krudo_change_reject: Tool = {
  ...vocabTool({
    noun: 'change',
    verb: 'reject',
    title: 'The user rejects the change',
    more:
      'Only the user, and a rejection says why: reason is required. The change becomes rejected and the decision is appended to krudo/changes/<id>/decisions.jsonl; ' +
      'no check runs and no model is called. With post, the rejection is posted to the pull request (gh pr review --request-changes).',
    inputSchema: z.strictObject({
      root: changeRoot,
      change: changeId,
      reason: commandText(z.string().min(1)).describe('Why it is rejected; required.'),
      post: z.boolean().optional().describe('Post the rejection to the pull request.')
    }),
    outputSchema: z.object({
      ...baseOutput,
      change: changeId.optional(),
      state: z.literal('rejected').optional(),
      reason: z.string().optional(),
      posted: z.boolean().optional(),
      postError: z.string().optional()
    }),
    toArgs: (args) => {
      const a: string[] = []
      if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
      if (typeof args['change'] === 'string' && args['change']) a.push(args['change'])
      if (typeof args['reason'] === 'string' && args['reason']) a.push('--reason', args['reason'])
      if (args['post'] === true) a.push('--post')
      return a
    }
  }),
  userQuestion: changeRejectQuestion
}

const krudo_inbox_list: Tool = vocabTool({
  noun: 'inbox',
  verb: 'list',
  title: 'What is waiting on the user?',
  more:
    'One row per thing that waits for a decision or an answer — a brief to agree or to answer, a design to agree, a change to review or to decide — ' +
    'and one row for every finding or unverified check a design or a change still holds. A finding waits on the user, who fixes it or passes it ' +
    'over; an unverified check names the step that verifies it, which an agent may run. ' +
    'The user’s own decisions come first, then the oldest; a row carries blocked when only the user can do it. ' +
    'Behind the rows, krudo_briefs, krudo_feature_list and krudo_change_list give each brief, design and change its state and its next step, and krudo_recall_search tells what was decided in them, and why. ' +
    'Below the rows, the first-pass approval rate per noun. It reads and resolves nothing: no git, no gh.',
  inputSchema: z.strictObject({
    root: changeRoot
  }),
  outputSchema: z.object({
    ...baseOutput,
    rows: z
      .array(
        z.object({
          noun: z.enum(['brief', 'design', 'change']),
          id: z.string(),
          title: z.string(),
          openedAt: z.string(),
          next: z.string().describe('What to do next, as a command.'),
          blocked: z.boolean().describe('True when only the user can do it.'),
          item: z
            .object({
              number: z.number(),
              kind: z.enum(['finding', 'unverified']),
              gate: z.string(),
              text: z.string()
            })
            .optional()
            .describe('The open item the row stands for.')
        })
      )
      .optional(),
    rates: z
      .array(
        z.object({
          noun: z.enum(['design', 'change']),
          agreed: z.number(),
          firstPass: z.number().describe('Agreed with no pass-over and no refusal or rejection on the ledger.')
        })
      )
      .optional(),
    invalid: z.array(z.object({ path: z.string(), reason: z.string() })).optional()
  }),
  toArgs: (args) => (typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : [])
})

// ---------------------------------------------------------------------------
// The brief tools: the commands that open, list, agree and review a brief, in the vocabulary
// ---------------------------------------------------------------------------

const briefRoot = commandText(z.string())
  .optional()
  .describe('The krudo root, relative to the current directory. Default: found upward.')

/**
 * A vocabulary tool whose answer is not its verb's result as it is, but the
 * shape its older twin declares: the two stand for one command, and a host
 * checks each answer against the shape the tool advertises.
 */
const shaped = (tool: Tool, answer: (answer: VerbAnswer) => unknown): Tool => ({ ...tool, answer })

const krudo_brief_open: Tool = shaped(
  vocabTool({
    noun: 'brief',
    verb: 'open',
    title: 'What should be built, and what does the Analyst still need to know?',
    more:
      "Opens a new brief from the user's words: the Analyst reads it, the dictionary and the codebase, and proposes requirements " +
      'and open questions. Before the Analyst runs, krudo decides whether it knows enough to write requirements: if only the user ' +
      'can supply what is missing, it asks for that instead of inventing requirements. Each call opens a new brief. A brief lives ' +
      'in krudo/briefs/ at the krudo root and is never committed to git. Put the questions to the user as written, and return ' +
      'their words with krudo_brief_answer; the user agrees the list with krudo_brief_agree.',
    inputSchema: z.strictObject({
      text: briefText('The brief text, as the user gave it.'),
      root: briefRoot
    }),
    outputSchema: briefOutput,
    toArgs: (args) => [
      ...(typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : []),
      ...(typeof args['text'] === 'string' ? [args['text']] : [])
    ]
  }),
  briefAnswer
)

const krudo_brief_list: Tool = shaped(
  vocabTool({
    noun: 'brief',
    verb: 'list',
    title: 'Which briefs are there?',
    more:
      'Every brief of the project, most recent first, with its state, its opening text, how many of its gaps are still pending, ' +
      'and the command that resumes it; --all shows archived briefs too.',
    inputSchema: z.strictObject({
      root: briefRoot,
      all: z.boolean().optional().describe('Show archived briefs too. Archived briefs are never used by krudo.')
    }),
    outputSchema: briefsOutput,
    toArgs: (args) => [
      ...(typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : []),
      ...(args['all'] === true ? ['--all'] : [])
    ]
  }),
  briefsAnswer
)

const krudo_brief_agree: Tool = {
  ...shaped(
    vocabTool({
      noun: 'brief',
      verb: 'agree',
      title: 'The user agrees the brief',
      more:
        "Only the user. Records the user's agreement for one brief: its requirements, tests, a proposal, a batch of gaps, a gap " +
        'passed over, or a change to a claim, as krudo brief agree <brief> requirements does. The root form of that command, ' +
        'krudo claim agree, freezes every claim in scope. It finds the brief from the working directory, as that command ' +
        'does. Never run it for the user.',
      // No root: the brief forms of krudo brief agree find the brief from the working directory, as krudo_agree does.
      inputSchema: agreeInput(true),
      outputSchema: agreeOutput,
      toArgs: (args) => {
        const a: string[] = []
        if (typeof args['brief'] === 'string') a.push(args['brief'])
        // "proposal 2" -> ['b_...', 'proposal', '2']; "requirements" -> ['b_...', 'requirements'].
        if (typeof args['what'] === 'string') for (const part of args['what'].split(' ')) if (part !== '') a.push(part)
        if (typeof args['pass'] === 'string' && args['pass'] !== '') a.push('--pass', args['pass'])
        if (typeof args['reason'] === 'string' && args['reason'] !== '') a.push('--reason', args['reason'])
        if (args['amend'] === true) a.push('--amend')
        return a
      }
    }),
    agreeAnswer
  ),
  userQuestion: agreeQuestion
}

const krudo_brief_review: Tool = shaped(
  vocabTool({
    noun: 'brief',
    verb: 'review',
    title: 'Is the work on course?',
    more:
      'Asks the Referee whether the work so far follows the rules and matches the agreed requirements: the fouls and the guard ' +
      'rails of the brief, and its report card. The fouls need no model; the rails need one when something has changed, and then ' +
      'the model is called. A change the Referee asks for is saved on the brief, and each foul is remembered.',
    inputSchema: z.strictObject({ root: briefRoot, brief: briefId }),
    outputSchema: reviewOutput,
    toArgs: (args) => [
      ...(typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : []),
      ...(typeof args['brief'] === 'string' ? [args['brief']] : [])
    ]
  }),
  reviewAnswer
)

const krudo_brief_answer: Tool = shaped(
  vocabTool({
    noun: 'brief',
    verb: 'answer',
    title: "Answer the Analyst's questions",
    more:
      "Send the user's words back and re-run the Analyst: you get updated requirements and open questions, or the next question " +
      'about what it cannot determine from the brief alone. The words go as written; never answer for the user. When no user is ' +
      'reachable — a non-interactive or autonomous run — relay the questions and stop; leave the brief pending for the user.',
    inputSchema: z.strictObject({
      root: briefRoot,
      brief: briefId,
      text: briefText("The user's answer text.")
    }),
    outputSchema: briefOutput,
    toArgs: (args) => [
      ...(typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : []),
      ...(typeof args['brief'] === 'string' ? [args['brief']] : []),
      ...(typeof args['text'] === 'string' ? [args['text']] : [])
    ]
  }),
  answerAnswer
)

const krudo_brief_generate: Tool = shaped(
  vocabTool({
    noun: 'brief',
    verb: 'generate',
    title: 'Write tests from agreed requirements',
    more:
      'Run the gap check and then write the claims and their executors from the agreed requirements. In gap-check the answer ' +
      'carries the pending gaps and the next step is settling them in one batch; only when every gap is settled does the Author write.',
    inputSchema: z.strictObject({
      root: briefRoot,
      brief: briefId,
      wait: z
        .boolean()
        .optional()
        .describe('When true, wait for the generation to complete before returning. Default: false.')
    }),
    outputSchema: z.object({
      ...baseOutput,
      brief: z.string().optional().describe('The brief id.'),
      state: z.string().optional().describe('The brief lifecycle state.'),
      gaps: z
        .array(z.object({ n: z.number(), sentence: z.string(), feature: z.string() }))
        .optional()
        .describe('The pending gaps, when the brief is in gap-check.')
    }),
    toArgs: (args) => [
      ...(typeof args['root'] === 'string' && args['root'] ? ['--root', args['root']] : []),
      ...(typeof args['brief'] === 'string' ? [args['brief']] : []),
      ...(args['wait'] === true ? ['--wait'] : [])
    ]
  }),
  generateAnswer
)

const krudo_brief_from_code: Tool = shaped(
  vocabTool({
    noun: 'brief',
    verb: 'from_code',
    title: 'Extract requirements from existing code',
    more:
      'Read existing source files, run the Archaeologist to extract what they already do as requirements, and open a brief in ' +
      'the requirements state ready for agreement and generation.',
    inputSchema: z.strictObject({
      root: briefRoot,
      files: z
        .array(commandText(z.string()))
        .optional()
        .describe(
          'File paths or substrings to match against the code map. When omitted, the whole source tree is used.'
        ),
      feature: commandText(z.string())
        .optional()
        .describe('A hint naming the feature the extracted requirements belong to.'),
      hint: commandText(z.string()).optional().describe('Additional context to pass to the Archaeologist.'),
      package: packageArg('A package name or a path relative to the working directory.')
    }),
    outputSchema: z.object({
      ...baseOutput,
      brief: z.string().optional().describe('The brief id (e.g. b_a1b2c3d4e5f6).'),
      state: z.string().optional().describe('The brief lifecycle state.'),
      requirements: z
        .array(z.object({ n: z.number(), name: z.string() }))
        .optional()
        .describe('Requirements extracted from the code.'),
      overlapping: z.array(z.string()).optional().describe('Claim ids the Archaeologist found already cover this area.')
    }),
    toArgs: (args) => {
      const a: string[] = []
      if (typeof args['root'] === 'string' && args['root']) a.push('--root', args['root'])
      const files = Array.isArray(args['files']) ? (args['files'] as string[]) : []
      for (const f of files) {
        a.push('--files', f)
      }
      if (typeof args['feature'] === 'string' && args['feature']) a.push('--feature', args['feature'])
      if (typeof args['hint'] === 'string' && args['hint']) a.push('--hint', args['hint'])
      if (typeof args['package'] === 'string' && args['package']) a.push(args['package'])
      return a
    }
  }),
  briefFromCodeAnswer
)

/** The vocabulary tools, one per verb of a noun. Grows by slice; 33 in total. */
export const vocabTools: ReadonlyArray<Tool> = [
  krudo_rule_lint,
  krudo_skill_list,
  krudo_skill_show,
  krudo_skill_lint,
  krudo_agents_list,
  krudo_agents_lint,
  krudo_evidence_imports,
  krudo_evidence_callers,
  krudo_evidence_implementations,
  krudo_evidence_search,
  krudo_recall_search,
  krudo_feature_plan,
  krudo_feature_list,
  krudo_feature_lint,
  krudo_feature_agree,
  krudo_feature_review,
  krudo_feature_import,
  krudo_feature_assign,
  krudo_change_open,
  krudo_change_list,
  krudo_change_lint,
  krudo_change_review,
  krudo_change_ask,
  krudo_change_agree,
  krudo_change_reject,
  krudo_inbox_list,
  krudo_brief_open,
  krudo_brief_list,
  krudo_brief_agree,
  krudo_brief_review,
  krudo_brief_answer,
  krudo_brief_generate,
  krudo_brief_from_code
]

/**
 * Finds the highest-priority uncovered claim and returns its full brief.
 * Always call this instead of reasoning from the claims list yourself.
 * The `next` field in the response tells you exactly what to implement.
 */
const krudo_claim_next: Tool = {
  name: 'krudo_claim_next',
  title: 'What should I implement next?',
  description:
    'Find the highest-priority uncovered claim and return its full brief — failing boundaries, observe goalposts, and a model act to follow. ' +
    'Always call this instead of scanning krudo_claims yourself; the result tells you exactly what to implement next. ' +
    'Priority order: constrained failing > constrained never-run > fulfilled failing > fulfilled never-run.',
  inputSchema: z.object({
    package: packageArg('A package name or a path relative to the working directory.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    found: z.boolean().describe('Whether there is a next claim to work on.'),
    staleEvidence: z
      .boolean()
      .optional()
      .describe(
        'When true, most unproven claims have never been run — evidence is from a partial or old run. ' +
          'Run `krudo run` to refresh, then call this tool again.'
      ),
    neverRunCount: z.number().optional().describe('Number of never-run unproven claims when staleEvidence is true.'),
    totalCandidates: z.number().optional().describe('Total unproven candidates when staleEvidence is true.'),
    code: z.string().optional().describe('The claim code, e.g. CART-R.update-quantity-updates-total.'),
    name: z.string().optional().describe('The requirement plain-text name.'),
    feature: z.string().optional().describe('The parent feature name.'),
    file: z.string().optional().describe('The claim file path relative to the krudo root.'),
    failingBoundaries: z.array(z.string()).optional().describe('Boundaries still failing.'),
    executors: z
      .array(
        z.object({
          boundary: z.string(),
          status: z.string(),
          observe: z.string().describe('The goalpost — do not modify this.'),
          act: z.string().describe('The current act — rewrite this to make observe pass.'),
          failure: z.string().optional().describe('The failure message, when status is failed.')
        })
      )
      .optional()
      .describe('One entry per executor with its current status and goalpost.')
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
  readsOnly: true,
  toArgs: (args) => {
    const a: string[] = []
    if (typeof args['package'] === 'string' && args['package']) a.push('--root', args['package'])
    return a
  }
}

/** The tools that predate the vocabulary. They keep their names for now; the brief from-code tool moved into the vocabulary under its own name (issue 158). */
export const legacyTools: ReadonlyArray<Tool> = [
  krudo_claim_next,
  krudo_claims,
  krudo_brief,
  krudo_briefs,
  krudo_answer,
  krudo_agree,
  krudo_generate,
  krudo_heal,
  krudo_review,
  krudo_gaps,
  krudo_done,
  krudo_ai_check,
  krudo_ai_setup_rules,
  krudo_examples
]

/** Every MCP tool: the tools that predate the vocabulary first, then the vocabulary tools. */
export const tools: ReadonlyArray<Tool> = [...legacyTools, ...vocabTools]
