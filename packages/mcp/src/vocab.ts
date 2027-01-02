// ---------------------------------------------------------------------------
// The verb vocabulary (P7, P8)
// ---------------------------------------------------------------------------

/**
 * The closed verb vocabulary. A verb alone tells an agent what a call costs
 * and whether it is safe, so every new command and tool is named
 * `<noun> <verb>` / `krudo_<noun>_<verb>` with a verb from this list.
 */
export type Verb =
  | 'open'
  | 'plan'
  | 'list'
  | 'show'
  | 'lint'
  | 'review'
  | 'ask'
  | 'agree'
  | 'reject'
  | 'assign'
  | 'import'
  | 'search'
  | 'callers'
  | 'implementations'
  | 'imports'
  | 'answer'
  | 'generate'
  | 'from_code'

/** The eighteen verbs, in the order of the spec. */
export const verbs: ReadonlyArray<Verb> = [
  'open',
  'plan',
  'list',
  'show',
  'lint',
  'review',
  'ask',
  'agree',
  'reject',
  'assign',
  'import',
  'search',
  'callers',
  'implementations',
  'imports',
  'answer',
  'generate',
  'from_code'
]

/**
 * Whether a verb calls a model. `always` and `never` speak for themselves;
 * `proposal-only` is `open`: it calls a model when the artifact is a proposal
 * (a brief, a design) and never for a change.
 */
export type CallsModel = 'always' | 'never' | 'proposal-only'

/** What a verb costs and what it is allowed to do. Derived by tools, never remembered. */
export interface VerbContract {
  readonly verb: Verb
  /** The MCP `readOnlyHint` for a tool with this verb. */
  readonly readOnly: boolean
  /** Whether a call with this verb calls a model. */
  readonly callsModel: CallsModel
  /** True when only the user may run it: the tool elicits before running it with the user's word (P3). */
  readonly userGate: boolean
}

const read = (verb: Verb): VerbContract => ({ verb, readOnly: true, callsModel: 'never', userGate: false })
const write = (verb: Verb, callsModel: CallsModel): VerbContract => ({
  verb,
  readOnly: false,
  callsModel,
  userGate: false
})
const decide = (verb: Verb): VerbContract => ({ verb, readOnly: false, callsModel: 'never', userGate: true })

const contracts: Readonly<Record<Verb, VerbContract>> = {
  open: write('open', 'proposal-only'),
  plan: write('plan', 'proposal-only'),
  list: read('list'),
  show: read('show'),
  lint: read('lint'),
  review: write('review', 'always'),
  ask: { verb: 'ask', readOnly: true, callsModel: 'always', userGate: false },
  agree: decide('agree'),
  reject: decide('reject'),
  assign: write('assign', 'always'),
  import: write('import', 'never'),
  search: read('search'),
  callers: read('callers'),
  implementations: read('implementations'),
  imports: read('imports'),
  answer: write('answer', 'always'),
  generate: write('generate', 'always'),
  from_code: write('from_code', 'always')
}

/** The contract of one verb. */
export const contract = (verb: Verb): VerbContract => contracts[verb]

// ---------------------------------------------------------------------------
// Derived annotations and description (P8)
// ---------------------------------------------------------------------------

/** The MCP annotations of a tool with this verb, derived from the contract. */
export const annotationsFor = (
  verb: Verb
): Readonly<Record<'readOnlyHint' | 'destructiveHint' | 'idempotentHint', boolean>> => {
  const c = contract(verb)
  // A read verb changes nothing, so a second call is harmless. A user gate
  // records a decision the second time it runs and refuses it; nothing breaks.
  const idempotent = c.readOnly || c.userGate
  return { readOnlyHint: c.readOnly, destructiveHint: false, idempotentHint: idempotent }
}

/** What a verb costs, as a clause: whether it calls a model, and for a user gate that only the user may run it. */
const costOf = (verb: Verb, proposal: boolean): string => {
  const c = contract(verb)
  switch (c.callsModel) {
    case 'always': {
      // One clause per model-calling verb: a host listing tools by their first
      // line must be able to tell them apart, and "builds the task tree" would
      // be wrong for the brief verbs that call a model for other reasons.
      const clause: Partial<Record<Verb, string>> = {
        ask: 'Calls the model for a grounded answer with citations.',
        review: 'Calls the model: advisory roles say what it does and where the risks are.',
        answer: 'Calls the model to re-run the Analyst.',
        generate: 'Calls the model to write the claims.',
        from_code: 'Calls the model to extract the requirements.'
      }
      return clause[verb] ?? 'Calls the model to build the task tree.'
    }
    case 'proposal-only':
      return proposal ? 'Calls the model to propose the artifact.' : 'Never calls a model.'
    case 'never':
      if (c.userGate) return 'Only the user can run it. Never calls a model.'
      if (verb === 'lint') return 'Deterministic checks, re-runnable at head. Never calls a model.'
      return 'Never calls a model.'
  }
}

/**
 * The first line of a tool's description: the question the tool answers
 * (its title), then what its verb costs. It always says whether the verb
 * calls a model. `open` needs to be told whether the artifact it opens is a
 * proposal. A question that does not end in `.?!` gets a full stop. The
 * question comes first because a host that lists tools by their first line
 * could not tell five tools apart by "a question about code".
 */
export const describeVerb = (verb: Verb, question: string, proposal = true): string => {
  const head = /[.?!]$/.test(question) ? question : `${question}.`
  return `${head} ${costOf(verb, proposal)}`
}

// ---------------------------------------------------------------------------
// parseToolName (P6)
// ---------------------------------------------------------------------------

/** A tool name read as its noun and its verb. */
export interface ToolName {
  readonly noun: string
  readonly verb: Verb
}

const TOOL_NAME = /^krudo_([a-z][a-z0-9]*)_([a-z_]+)$/

/**
 * Reads a `krudo_<noun>_<verb>` name. Undefined when the prefix is missing,
 * the noun is not a lower-case word, or the verb is outside the vocabulary.
 * The noun never carries an underscore, so a verb with one — `from_code` —
 * still reads as one verb of its noun.
 */
export const parseToolName = (name: string): ToolName | undefined => {
  const match = TOOL_NAME.exec(name)
  if (match === null) return undefined
  const verb = match[2] as Verb
  if (!verbs.includes(verb)) return undefined
  return { noun: match[1]!, verb }
}
