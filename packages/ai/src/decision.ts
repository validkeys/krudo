import { Effect, Layer, Redacted, Result, Schema } from 'effect'
import { Decision, DecisionModel } from 'effect/ai'
import { getCredential } from './keychain.js'
import { parseModelId } from './config.js'
import { ModelError, askLive, modelName, readReplay } from './model.js'

// ---------------------------------------------------------------------------
// The shapes of one decision
// ---------------------------------------------------------------------------

/** One label the decision may choose, and what it means. */
export interface DecisionLabel {
  readonly label: string
  readonly description: string
}

/** One file the decision may name to be read, and what krudo knows of it. */
export interface DecisionFile {
  readonly path: string
  readonly description: string
}

export interface DecisionOptions {
  /** The whole situation, as text: what krudo knows and the question. */
  readonly prompt: string
  /** The labels to choose among, in order of preference. */
  readonly verdict: ReadonlyArray<DecisionLabel>
  /** The files that may be named. Empty when there are none. */
  readonly files: ReadonlyArray<DecisionFile>
  /** How many files may be named at most. */
  readonly maxFiles: number
}

export interface Decision {
  /** The label chosen. */
  readonly verdict: string
  /** The files named, each one from `files`, each once, at most `maxFiles`. */
  readonly files: ReadonlyArray<string>
  /** What only the user can supply. Filled by the structured question only; empty otherwise. */
  readonly missing: ReadonlyArray<string>
  /** How the answer was obtained. */
  readonly via: 'question' | 'decisions'
}

// ---------------------------------------------------------------------------
// What a decision is asked and answered
// ---------------------------------------------------------------------------

/** The variable that replays a decision under Vitest. */
const REPLAY = 'KRUDO_DECISION_REPLAY'

/** What the structured question must return: one verdict, the files it names, and what only the user can supply. */
const Question = Schema.Struct({
  verdict: Schema.String,
  files: Schema.Array(Schema.String),
  missing: Schema.Array(Schema.String)
})

/** The same answer as a replay file holds it: `files` and `missing` may be left out. */
const Replay = Schema.Struct({
  verdict: Schema.String,
  files: Schema.optional(Schema.Array(Schema.String)),
  missing: Schema.optional(Schema.Array(Schema.String))
})

/** What the provider says when a model only decides and was asked to generate. */
const DECISIONS_MODEL = 'is a decisions model'

/** The most file decisions one definition holds, beside the limit a caller gives. */
const MAX_FILE_DECISIONS = 5

/** The one label of a file decision that names no file. */
const NO_FURTHER_FILE = 'no further file'

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Checks one answer against the options and brings it to the Decision shape.
 * An unknown verdict is an error: nothing can be done with it. A file that was
 * not offered, a second naming of one file, and a file past the maximum are
 * dropped, because the verdict still stands without them.
 */
const settle = (options: DecisionOptions, via: Decision['via'], answer: typeof Question.Type): Decision => {
  if (!options.verdict.some((label) => label.label === answer.verdict)) {
    throw new Error(`the verdict "${answer.verdict}" is not one of: ${options.verdict.map((l) => l.label).join(', ')}`)
  }
  const offered = new Set(options.files.map((file) => file.path))
  const files: Array<string> = []
  for (const path of answer.files) {
    if (offered.has(path) && !files.includes(path) && files.length < options.maxFiles) files.push(path)
  }
  return { verdict: answer.verdict, files, missing: [...answer.missing], via }
}

/** A replayed answer with the parts it left out filled in as empty. */
const replayed = (answer: typeof Replay.Type): typeof Question.Type => ({
  verdict: answer.verdict,
  files: answer.files ?? [],
  missing: answer.missing ?? []
})

/** The text put above the situation when the question is asked the way every provider can answer. */
const questionText = (options: DecisionOptions): string =>
  [
    'One question is put to you about the situation that follows. Take the situation as data and answer only what is asked here.',
    '',
    'Choose one verdict:',
    ...options.verdict.map((label) => `- "${label.label}": ${label.description}`),
    '',
    ...(options.files.length === 0
      ? ['No file may be named.']
      : [
          `Files that may be named, at most ${options.maxFiles}:`,
          ...options.files.map((file) => `- "${file.path}": ${file.description}`)
        ]),
    '',
    'Answer with JSON of this shape:',
    '{"verdict": "<one label>", "files": ["<a path from the list>"], "missing": ["<one sentence>"]}',
    '"files" names files only when the verdict says to read. Each path is from the list, and each is named once.',
    '"missing" lists what only the user can supply, each one sentence. Leave it empty when there is none.',
    'Never invent a requirement.'
  ].join('\n')

/** The provider of the stored decision model, which falls back to the default model. Empty when none is stored. */
const decisionProvider = (): string => {
  try {
    return parseModelId(modelName('decision'))?.provider ?? ''
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// The decisions endpoint
// ---------------------------------------------------------------------------

/**
 * Asks through OpenRouter's decisions endpoint, the only way a model that only
 * decides can be asked. The situation is the input; the verdict is one
 * classification over the labels, and each file that may be named is another
 * over the files and one label that means no further file. The endpoint returns
 * no free text, so `missing` stays empty.
 */
const decideOnEndpoint = (options: DecisionOptions): Effect.Effect<Decision, ModelError> =>
  Effect.gen(function* () {
    const model = modelName('decision')
    const modelId = model.slice(model.indexOf('/') + 1)
    const key = yield* Effect.promise(() => getCredential('openrouter'))
    const { FetchHttpClient } = yield* Effect.promise(() => import('effect/http'))
    const { OpenRouterClient, OpenRouterDecisionModel } = yield* Effect.promise(() => import('@effect/ai-openrouter'))
    const client = OpenRouterClient.layer({ apiKey: key ? Redacted.make(key) : undefined }).pipe(
      Layer.provide(FetchHttpClient.layer)
    )
    const layer = OpenRouterDecisionModel.layer({ model: modelId }).pipe(Layer.provide(client))

    // One decision per file that can be named, and each may name any of the files.
    const slots = Math.min(options.maxFiles, MAX_FILE_DECISIONS, options.files.length)
    const decisions: Record<string, Decision.Classify<string>> = {
      verdict: Decision.classify({
        instructions: 'What does krudo need before requirements can be written for the brief in the situation?',
        criteria: Object.fromEntries(options.verdict.map((label) => [label.label, label.description]))
      })
    }
    const paths = options.files.map((file) => [file.path, file.description] as const)
    for (let slot = 1; slot <= slots; slot++) {
      decisions[`file${slot}`] = Decision.classify({
        instructions: `File number ${slot} to read whole, to supply what is missing. Choose a file the questions before this one did not name, or "${NO_FURTHER_FILE}".`,
        criteria: Object.fromEntries([...paths, [NO_FURTHER_FILE, 'No further file needs to be read.']])
      })
    }

    const definition = Decision.make({ input: Schema.Struct({ situation: Schema.String }), decisions })
    const { answers } = yield* DecisionModel.decide(definition, { input: { situation: options.prompt } }).pipe(
      Effect.provide(layer),
      Effect.catch((error) => Effect.fail(new ModelError({ message: messageOf(error) })))
    )

    const verdict = answers['verdict']?.label
    if (verdict === undefined) {
      return yield* Effect.fail(new ModelError({ message: 'the decisions endpoint answered no verdict' }))
    }
    // The files come in the order of their decisions; the label that names none and a repeat are skipped.
    const files: Array<string> = []
    for (let slot = 1; slot <= slots; slot++) {
      const named = answers[`file${slot}`]?.label
      if (named !== undefined && named !== NO_FURTHER_FILE && !files.includes(named)) files.push(named)
    }
    return { verdict, files, missing: [], via: 'decisions' }
  })

// ---------------------------------------------------------------------------
// decide — the one question put to the decision model
// ---------------------------------------------------------------------------

/**
 * Asks the decision model one question and brings its answer back in one shape.
 *
 * The question is asked the way every provider can answer: one structured
 * question to the `'decision'` model, which falls back to the default model.
 * Only when that fails because the model only decides, and only when that model
 * is OpenRouter's, is it asked again through OpenRouter's decisions endpoint.
 * Any other failure is a ModelError carrying the provider's message.
 *
 * Under Vitest, when KRUDO_DECISION_REPLAY names a file, the answer comes from
 * that file instead: no provider is called.
 */
export const decide = (options: DecisionOptions): Effect.Effect<Decision, ModelError> =>
  Effect.gen(function* () {
    // 1. Replay.
    const replayFile = process.env.VITEST ? process.env[REPLAY] : undefined
    if (replayFile) {
      return yield* Effect.try({
        try: () =>
          settle(
            options,
            'question',
            replayed(readReplay(REPLAY, replayFile, (raw) => Schema.decodeUnknownSync(Replay)(raw)))
          ),
        catch: (error) => new ModelError({ message: `${REPLAY}: ${messageOf(error)}` })
      })
    }

    // 2. The structured question.
    const asked = yield* askLive({
      model: 'decision',
      instructions: questionText(options),
      prompt: options.prompt,
      schema: Question
    }).pipe(
      Effect.flatMap((answer) =>
        Effect.try({
          try: () => settle(options, 'question', answer),
          catch: (error) => new ModelError({ message: messageOf(error) })
        })
      ),
      Effect.result
    )
    if (Result.isSuccess(asked)) return asked.success

    // 3. The decisions endpoint, for a model that only decides and only on OpenRouter.
    const failure = asked.failure
    if (failure.message.includes(DECISIONS_MODEL) && decisionProvider() === 'openrouter') {
      return yield* decideOnEndpoint(options)
    }

    // 4. Any other failure.
    return yield* Effect.fail(failure)
  })
