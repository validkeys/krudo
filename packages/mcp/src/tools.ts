import { z } from 'zod/v4'

/**
 * One MCP tool. Each tool declares the shape of its answer (rule 3 of the
 * MCP door): what the builder must act on, in business terms.
 *
 * `toArgs` turns what the tool was given into the arguments its verb parses,
 * in the order the command line takes them. Nothing here knows what a verb
 * does; it only knows how to spell a command line.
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
  /** True when this tool changes nothing (four of the nine). */
  readonly readsOnly: boolean
  /** Turn the tool's typed input into the verb's string arguments. */
  readonly toArgs: (args: Record<string, unknown>) => ReadonlyArray<string>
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

// ---------------------------------------------------------------------------
// The nine tools, in the order of the spec.
// ---------------------------------------------------------------------------

/** Lists what the product does: what it claims and whether each claim is proven. */
const krudo_claims: Tool = {
  name: 'krudo_claims',
  title: 'What the product claims',
  description: 'List what the product claims, with their status and any known gaps.',
  inputSchema: z.object({
    package: z.string().optional().describe('A package name or a path relative to the working directory.')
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

/** Opens a brief from the user's words. Each call opens a new brief. */
const krudo_brief: Tool = {
  name: 'krudo_brief',
  title: 'Send a brief',
  description: "Open a new brief from the user's words and get the first round of requirements and open questions.",
  inputSchema: z.object({
    text: z.string().describe("The user's brief text."),
    package: z.string().optional().describe('A package name or a path relative to the working directory.')
  }),
  outputSchema: z.object({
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
  }),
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
    package: z.string().optional().describe('A package name or a path relative to the working directory.'),
    all: z.boolean().optional().describe('Show archived briefs too. Archived briefs are never used by krudo.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    briefs: z
      .array(
        z.object({
          id: z.string().describe('The brief id.'),
          state: z.string().describe('The brief lifecycle state.'),
          text: z.string().describe('The opening text the user gave.'),
          pendingGaps: z.number().describe('How many gap proposals are still pending.'),
          next: z.string().describe('The command that resumes this brief.')
        })
      )
      .optional()
      .describe('The briefs, most recent first.')
  }),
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
  description: "Send the user's words back to the Analyst and get updated requirements and open questions.",
  inputSchema: z.object({
    brief: z.string().describe('The brief id.'),
    text: z.string().describe("The user's answer text.")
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

/**
 * Records the user's agreement.
 *
 * The input says which agreement it is: `requirements`, `tests`,
 * `proposal <n>`, the `proposals [n,n]` batch, `pass <n>`, or `change <n>`.
 * The toArgs maps each form to the command line the verb parses.
 */
const krudo_agree: Tool = {
  name: 'krudo_agree',
  title: 'The user agrees',
  description:
    'Record that the user has agreed the requirements, tests, a proposal, a batch of gaps, or a change to a claim.',
  inputSchema: z.object({
    brief: z.string().describe('The brief id.'),
    what: z
      .enum(['requirements', 'tests'])
      .or(
        z
          .string()
          .regex(/^proposal \d+$/)
          .describe('proposal <n>')
      )
      .or(
        z
          .string()
          .regex(/^proposals( \d+(?:,\d+)*)?$/)
          .describe('proposals [n,n] — bare proposals closes every pending gap')
      )
      .or(
        z
          .string()
          .regex(/^pass \d+$/)
          .describe('pass <n>')
      )
      .or(
        z
          .string()
          .regex(/^change \d+$/)
          .describe('change <n>')
      )
      .describe(
        'Which agreement this is: requirements | tests | proposal <n> | proposals [n,n] | pass <n> | change <n>. Only the user agrees.'
      ),
    pass: z
      .string()
      .regex(/^\d+(?:,\d+)*$/)
      .optional()
      .describe('Proposal numbers to pass over, e.g. "2,5". With no close list, only these are passed over.'),
    reason: z.string().optional().describe('Why the passed-over gaps are declined. Used with the pass forms.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id.'),
    state: z.string().optional().describe('The brief lifecycle state after agreement.')
  }),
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
    brief: z.string().describe('The brief id.'),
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
    brief: z.string().describe('The brief id.'),
    claim: z.string().describe('The claim id whose test is failing.')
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

/** Asks whether the work is on course. */
const krudo_review: Tool = {
  name: 'krudo_review',
  title: 'Am I on course?',
  description: 'Ask the Referee whether the work so far follows the rules and matches the agreed requirements.',
  inputSchema: z.object({
    brief: z.string().describe('The brief id.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id.'),
    onCourse: z.boolean().optional().describe('Whether the work is on course.'),
    findings: z.array(z.string()).optional().describe('Any findings that need attention.')
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
  readsOnly: true,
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
      brief: z.string().optional().describe('The brief id, in any state. Its requirements are judged, agreed or not.'),
      feature: z
        .string()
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
    'Check whether every claim passes at every boundary it is registered for, and no claim is vacuous. ' +
    'When done is false, run krudo claim next — it picks the highest-priority failing claim and prints its full brief with goalposts. Do not interpret the claims list yourself.',
  inputSchema: z.object({
    package: z.string().optional().describe('A package name or a path relative to the working directory.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    done: z.boolean().optional().describe('Whether every claim passes.'),
    evidenceAt: z.string().optional().describe('When the evidence was recorded.'),
    notDone: z
      .array(z.string())
      .optional()
      .describe('One line per claim that is not done, with why. Empty when done is true.'),
    fouls: z
      .array(z.string())
      .optional()
      .describe('Active fouls blocking done. Each is a message from krudo guard.'),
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
    'Run a guided interview about the sections the testing-rules page is missing, then write them. Questions reach the user through krudo_answer on the brief it opens.',
  inputSchema: z.object({}),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The rules brief driving the interview.'),
    state: z.string().optional().describe('The rules brief state after this call.'),
    questions: z
      .array(z.object({ section: z.string(), text: z.string() }))
      .optional()
      .describe('The questions waiting for the user. Relay them; the user answers through krudo_answer.'),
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
    query: z.string().optional().describe('Search terms: id, title, tag, or description substring.'),
    id: z.string().optional().describe('Exact example id to read in full (overrides query).')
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

/** Extracts requirements from existing code and opens a brief. */
const krudo_brief_from_code: Tool = {
  name: 'krudo_brief_from_code',
  title: 'Extract requirements from existing code',
  description:
    'Read existing source files, run the Archaeologist to extract what they already do as requirements, and open a brief in the requirements state ready for agreement and generation.',
  inputSchema: z.object({
    files: z
      .array(z.string())
      .optional()
      .describe(
        'File paths or substrings to match against the code map. When omitted, the whole source tree is used.'
      ),
    feature: z
      .string()
      .optional()
      .describe('A hint naming the feature the extracted requirements belong to.'),
    hint: z.string().optional().describe('Additional context to pass to the Archaeologist.'),
    package: z.string().optional().describe('A package name or a path relative to the working directory.')
  }),
  outputSchema: z.object({
    ...baseOutput,
    brief: z.string().optional().describe('The brief id (e.g. b_a1b2c3d4e5f6).'),
    state: z.string().optional().describe('The brief lifecycle state.'),
    requirements: z
      .array(z.object({ n: z.number(), name: z.string() }))
      .optional()
      .describe('Requirements extracted from the code.'),
    overlapping: z
      .array(z.string())
      .optional()
      .describe('Claim ids the Archaeologist found already cover this area.')
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  readsOnly: false,
  toArgs: (args) => {
    const a: string[] = []
    const files = Array.isArray(args['files']) ? (args['files'] as string[]) : []
    for (const f of files) {
      a.push('--files', f)
    }
    if (typeof args['feature'] === 'string' && args['feature']) a.push('--feature', args['feature'])
    if (typeof args['hint'] === 'string' && args['hint']) a.push('--hint', args['hint'])
    if (typeof args['package'] === 'string' && args['package']) a.push(args['package'])
    return a
  }
}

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
    'Always call this instead of scanning krudo_claims yourself. ' +
    'The result tells you exactly what to implement next. ' +
    'Priority order: constrained failing > constrained never-run > fulfilled failing > fulfilled never-run.',
  inputSchema: z.object({
    package: z.string().optional().describe('A package name or a path relative to the working directory.')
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

/** The fifteen MCP tools, in the order of the spec. */
export const tools: ReadonlyArray<Tool> = [
  krudo_claim_next,
  krudo_claims,
  krudo_brief,
  krudo_brief_from_code,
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
