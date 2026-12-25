import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Redacted, Result } from 'effect'
import { AiError, DecisionModel, LanguageModel } from 'effect/ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// What the tests control: the stored models and key, what the language model
// answers, and what the decisions endpoint answers.
// ---------------------------------------------------------------------------

const fake = vi.hoisted(() => ({
  config: {} as { model?: string; decisionModel?: string },
  key: 'or-test' as string | undefined,
  /** What the language model's generateObject does. */
  generate: null as null | (() => Effect.Effect<unknown, unknown>),
  /** Every prompt the language model was given. */
  prompts: [] as Array<{ prompt: string; schema: unknown }>,
  /** How the decisions endpoint answers what it is asked. */
  decide: null as
    null | ((ask: DecisionModel.ProviderOptions) => Effect.Effect<DecisionModel.ProviderResponse, AiError.AiError>),
  endpointAsks: [] as Array<unknown>,
  /** The options each client layer was built with, and the model id of each model layer. */
  keys: [] as Array<unknown>,
  languageModels: [] as Array<string>,
  decisionModels: [] as Array<string>
}))

vi.mock('../src/config.js', () => ({
  readConfig: vi.fn(() => fake.config),
  parseModelId: (v: string) => {
    const slash = v.indexOf('/')
    return slash === -1 ? undefined : { provider: v.slice(0, slash), modelId: v.slice(slash + 1) }
  },
  configPath: () => '/tmp/krudo-decision-test.json',
  writeConfig: vi.fn()
}))

vi.mock('../src/keychain.js', () => ({
  KeychainError: class extends Error {},
  getCredential: vi.fn(async () => fake.key),
  setCredential: vi.fn(),
  deleteCredential: vi.fn()
}))

// Each provider package hands out the language model under test. The decision
// service is a real DecisionModel over the endpoint's scripted answer, so the
// mapping from answers to a Decision is what runs.
const fakeProvider = async (name: 'openrouter' | 'anthropic') => {
  const { Layer } = await import('effect')
  const { DecisionModel } = await import('effect/ai')
  const language = (options: { model: string }) => {
    fake.languageModels.push(options.model)
    // Only what `complete` calls is given; the cast stands in for the rest of the service.
    return Layer.succeed(LanguageModel.LanguageModel, {
      generateText: () => Effect.die('not used'),
      streamText: () => Effect.die('not used'),
      generateObject: (options: { prompt: string; schema: unknown }) => {
        fake.prompts.push(options)
        return fake.generate === null ? Effect.die('no language model scripted') : fake.generate()
      }
    } as unknown as LanguageModel.LanguageModel)
  }
  const client = (options: unknown) => {
    fake.keys.push(options)
    return Layer.empty
  }
  if (name === 'openrouter') {
    return {
      OpenRouterClient: { layer: client },
      OpenRouterLanguageModel: { layer: language },
      OpenRouterDecisionModel: {
        layer: (options: { model: string }) => {
          fake.decisionModels.push(options.model)
          return Layer.effect(
            DecisionModel.DecisionModel,
            DecisionModel.make({
              decide: (ask) => {
                fake.endpointAsks.push(ask)
                return fake.decide === null ? Effect.die('no endpoint answer scripted') : fake.decide(ask)
              }
            })
          )
        }
      }
    }
  }
  return { AnthropicClient: { layer: client }, AnthropicLanguageModel: { layer: language } }
}

vi.mock('@effect/ai-openrouter', () => fakeProvider('openrouter'))
vi.mock('@effect/ai-anthropic', () => fakeProvider('anthropic'))

import { type DecisionOptions, ModelError, decide } from '../src/index.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const LABELS: DecisionOptions['verdict'] = [
  { label: 'enough', description: 'Requirements can be written from what krudo knows.' },
  { label: 'read', description: 'The code would supply what is missing. Name the files to read.' },
  { label: 'ask', description: 'Only the user can supply what is missing.' }
]

const FILES: DecisionOptions['files'] = [
  { path: 'src/a.ts', description: 'exports a' },
  { path: 'src/b.ts', description: 'exports b' },
  { path: 'src/c.ts', description: 'exports c' },
  { path: 'src/d.ts', description: 'exports d' }
]

const options = (overrides?: Partial<DecisionOptions>): DecisionOptions => ({
  prompt: 'SITUATION',
  verdict: LABELS,
  files: FILES,
  maxFiles: 5,
  ...overrides
})

/** What OpenRouter says when a model that only decides is asked to generate. */
const DECISIONS_MODEL_MESSAGE =
  'OpenRouterClient.createChatCompletion: Invalid request. ~typesafe/jev-latest is a decisions model and cannot be used with the chat/completions endpoint. Use the /api/alpha/decisions endpoint instead.'

/** What the chat endpoint answers a model that only decides. */
const refusingToGenerate = (): Effect.Effect<never, unknown> =>
  Effect.fail(
    AiError.make({
      module: 'OpenRouterClient',
      method: 'createChatCompletion',
      reason: new AiError.InvalidRequestError({
        description:
          '~typesafe/jev-latest is a decisions model and cannot be used with the chat/completions endpoint. Use the /api/alpha/decisions endpoint instead.'
      })
    })
  )

/** A language model that must not be asked. */
const neverAsked = (): Effect.Effect<never, unknown> => Effect.die('the language model was asked')

/** A classify answer the endpoint gives: one label, and a full distribution over the labels. */
const choice = (label: string, labels: ReadonlyArray<string>): DecisionModel.ProviderClassifyAnswer => ({
  _tag: 'Classify',
  label,
  probabilities: Object.fromEntries(
    labels.map((other) => [
      other,
      other === label ? 1 - (labels.length - 1) / labels.length ** 2 : 1 / labels.length ** 2
    ])
  )
})

/** The endpoint answering a definition: `verdict` chooses the verdict, and each file decision takes a path in turn. */
const endpointAnswering =
  (verdict: string, files: ReadonlyArray<string>) =>
  (ask: DecisionModel.ProviderOptions): Effect.Effect<DecisionModel.ProviderResponse, AiError.AiError> => {
    const labels = LABELS.map((label) => label.label)
    const paths = [...FILES.map((file) => file.path), 'no further file']
    const slots = Object.keys(ask.decisions).filter((key) => key !== 'verdict').length
    const answers: Record<string, DecisionModel.ProviderAnswer> = { verdict: choice(verdict, labels) }
    for (let slot = 1; slot <= slots; slot++)
      answers[`file${slot}`] = choice(files[slot - 1] ?? 'no further file', paths)
    return Effect.succeed({ answers, usage: { inputTokens: 10, outputTokens: 5 } })
  }

/** What a decision came to: its value, or the message of its ModelError. */
const run = async (
  opts: DecisionOptions
): Promise<{ ok: true; decision: unknown } | { ok: false; message: string }> => {
  const result = await Effect.runPromise(Effect.result(decide(opts)))
  if (Result.isSuccess(result)) return { ok: true, decision: result.success }
  return { ok: false, message: (result.failure as ModelError).message }
}

beforeEach(() => {
  fake.config = { model: 'openrouter/openai/gpt-test' }
  fake.key = 'or-test'
  fake.generate = null
  fake.decide = null
  fake.prompts = []
  fake.endpointAsks = []
  fake.keys = []
  fake.languageModels = []
  fake.decisionModels = []
})

afterEach(() => {
  vi.unstubAllEnvs()
})

// ---------------------------------------------------------------------------
// The structured question
// ---------------------------------------------------------------------------

describe('decide: the structured question', () => {
  it('asks one question holding the labels, the files and the situation, and brings the answer back', async () => {
    fake.generate = () => Effect.succeed({ value: { verdict: 'read', files: ['src/a.ts'], missing: [] } })

    const result = await run(options())

    expect(result).toEqual({
      ok: true,
      decision: { verdict: 'read', files: ['src/a.ts'], missing: [], via: 'question' }
    })
    expect(fake.decisionModels).toEqual([])
    const prompt = fake.prompts[0]?.prompt ?? ''
    expect(prompt).toContain('"read": The code would supply what is missing. Name the files to read.')
    expect(prompt).toContain('"src/a.ts": exports a')
    expect(prompt).toContain('at most 5')
    expect(prompt).toContain('"missing" lists what only the user can supply')
    expect(prompt.endsWith('SITUATION')).toBe(true)
  })

  it('the default model answers when no decision model is stored, and the decision model when one is', async () => {
    fake.generate = () => Effect.succeed({ value: { verdict: 'enough', files: [], missing: [] } })
    await run(options())
    expect(fake.languageModels).toEqual(['openai/gpt-test'])

    fake.config = { model: 'openrouter/openai/gpt-test', decisionModel: 'openrouter/openai/o3-mini' }
    await run(options())
    expect(fake.languageModels).toEqual(['openai/gpt-test', 'openai/o3-mini'])
  })

  it('a file that was not offered, a second naming of a file and a file past the maximum are dropped, and the verdict stands', async () => {
    fake.generate = () =>
      Effect.succeed({
        value: {
          verdict: 'read',
          files: ['src/a.ts', 'secret.txt', 'src/a.ts', 'src/b.ts'],
          missing: ['Who may remove items?']
        }
      })

    const result = await run(options({ maxFiles: 1 }))

    expect(result).toEqual({
      ok: true,
      decision: { verdict: 'read', files: ['src/a.ts'], missing: ['Who may remove items?'], via: 'question' }
    })
  })

  it('an unknown verdict fails with a ModelError naming the labels, and the decisions endpoint is not tried', async () => {
    fake.generate = () => Effect.succeed({ value: { verdict: 'maybe', files: [], missing: [] } })

    const result = await run(options())

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toMatch(/"maybe" is not one of: enough, read, ask/)
    expect(fake.decisionModels).toEqual([])
  })

  it('an answer outside the shape fails with a ModelError', async () => {
    fake.generate = () =>
      Effect.fail({
        _tag: 'AiError',
        message: 'Structured output validation failed',
        reason: {
          _tag: 'StructuredOutputError',
          responseText: 'Sure:\n```json\n{"verdict": "ask", "files": "src/a.ts"}\n```'
        }
      })

    const result = await run(options())

    expect(result.ok).toBe(false)
  })

  it('the answer survives a model that wraps its JSON in a code fence', async () => {
    fake.generate = () =>
      Effect.fail({
        _tag: 'AiError',
        message: 'Structured output validation failed: Expected a valid JSON string',
        reason: {
          _tag: 'StructuredOutputError',
          responseText: '```json\n{"verdict": "ask", "files": [], "missing": ["Who may remove items?"]}\n```'
        }
      })

    const result = await run(options())

    expect(result).toEqual({
      ok: true,
      decision: { verdict: 'ask', files: [], missing: ['Who may remove items?'], via: 'question' }
    })
  })

  it('when no model is configured, the failure names the command to run and nothing is asked', async () => {
    fake.config = {}

    const result = await run(options())

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('krudo setup config ai:model')
    expect(fake.prompts).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// The decisions endpoint
// ---------------------------------------------------------------------------

describe('decide: the decisions endpoint', () => {
  const decisionsModel = { model: 'openrouter/openai/gpt-test', decisionModel: 'openrouter/~typesafe/jev-latest' }

  beforeEach(() => {
    fake.config = decisionsModel
    fake.generate = refusingToGenerate
  })

  it('when the model only decides, the decision comes from the endpoint, built from the stored key and model', async () => {
    fake.decide = endpointAnswering('read', ['src/a.ts', 'no further file', 'src/b.ts', 'src/a.ts'])

    const result = await run(options())

    expect(result).toEqual({
      ok: true,
      decision: { verdict: 'read', files: ['src/a.ts', 'src/b.ts'], missing: [], via: 'decisions' }
    })
    expect(fake.decisionModels).toEqual(['~typesafe/jev-latest'])
    const key = (fake.keys[1] as { apiKey: Redacted.Redacted<string> }).apiKey
    expect(Redacted.value(key)).toBe('or-test')
  })

  it('the definition holds the situation as one string field, the verdict over the labels, and one decision per file that may be named', async () => {
    fake.decide = endpointAnswering('ask', [])

    await run(options())

    const ask = fake.endpointAsks[0] as {
      state: unknown
      decisions: Record<string, { criteria: Record<string, unknown> }>
    }
    expect(ask.state).toEqual({ situation: 'SITUATION' })
    expect(Object.keys(ask.decisions)).toEqual(['verdict', 'file1', 'file2', 'file3', 'file4'])
    expect(Object.keys(ask.decisions['verdict']!.criteria)).toEqual(['enough', 'read', 'ask'])
    expect(Object.keys(ask.decisions['file3']!.criteria)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
      'no further file'
    ])
  })

  it('no file decision is asked when no file may be named', async () => {
    fake.decide = endpointAnswering('ask', [])

    const result = await run(options({ files: [] }))

    expect(result).toEqual({ ok: true, decision: { verdict: 'ask', files: [], missing: [], via: 'decisions' } })
    const ask = fake.endpointAsks[0] as { decisions: Record<string, unknown> }
    expect(Object.keys(ask.decisions)).toEqual(['verdict'])
  })

  it('is not tried for another error, which comes back as the ModelError', async () => {
    fake.generate = () =>
      Effect.fail(
        AiError.make({
          module: 'OpenRouterClient',
          method: 'createChatCompletion',
          reason: new AiError.InvalidRequestError({ description: 'rate limited, try again in 20s' })
        })
      )
    fake.decide = endpointAnswering('enough', [])

    const result = await run(options())

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('rate limited, try again in 20s')
    expect(fake.decisionModels).toEqual([])
  })

  it('is not tried when the decision model is not OpenRouter’s, even for the error that names a decisions model', async () => {
    fake.config = { model: 'anthropic/claude-test', decisionModel: 'anthropic/claude-decides' }

    const result = await run(options())

    expect(result).toEqual({ ok: false, message: DECISIONS_MODEL_MESSAGE })
    expect(fake.prompts).toHaveLength(1)
    expect(fake.languageModels).toEqual(['claude-decides'])
    expect(fake.decisionModels).toEqual([])
  })

  it('a failure of the endpoint comes back as a ModelError carrying its message', async () => {
    fake.decide = () =>
      Effect.fail(
        AiError.make({
          module: 'test',
          method: 'decide',
          reason: new AiError.InvalidRequestError({ description: 'quota exceeded' })
        })
      )

    const result = await run(options())

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('quota exceeded')
  })

  it('an answer outside the labels of its decision fails with a ModelError', async () => {
    fake.decide = () =>
      Effect.succeed({
        answers: { verdict: choice('maybe', ['enough', 'read', 'ask']) },
        usage: { inputTokens: 1, outputTokens: 1 }
      })

    const result = await run(options())

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toMatch(/unknown label/)
  })
})

// ---------------------------------------------------------------------------
// KRUDO_DECISION_REPLAY
// ---------------------------------------------------------------------------

describe('KRUDO_DECISION_REPLAY', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'krudo-decision-'))
    fake.generate = neverAsked
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** Writes a replay file with no cursor and points KRUDO_DECISION_REPLAY at it. */
  const replay = (answers: ReadonlyArray<unknown>): string => {
    const file = join(dir, `${Math.random()}.json`)
    writeFileSync(file, JSON.stringify({ answers }), 'utf8')
    vi.stubEnv('KRUDO_DECISION_REPLAY', file)
    return file
  }

  it('the answers come from the file in order, through its cursor, and no provider is asked', async () => {
    const file = replay([
      { verdict: 'read', files: ['src/a.ts'] },
      { verdict: 'enough', missing: [] }
    ])

    expect(await run(options())).toEqual({
      ok: true,
      decision: { verdict: 'read', files: ['src/a.ts'], missing: [], via: 'question' }
    })
    expect(JSON.parse(readFileSync(`${file}.cursor`, 'utf8'))).toEqual({ index: 1 })
    expect(await run(options())).toEqual({
      ok: true,
      decision: { verdict: 'enough', files: [], missing: [], via: 'question' }
    })
    expect(fake.prompts).toEqual([])
    expect(fake.decisionModels).toEqual([])
  })

  it('a file that is not in the list is dropped, and `missing` is kept', async () => {
    replay([{ verdict: 'ask', files: ['../outside/secret.ts', 'src/c.ts'], missing: ['Who may remove items?'] }])

    expect(await run(options())).toEqual({
      ok: true,
      decision: { verdict: 'ask', files: ['src/c.ts'], missing: ['Who may remove items?'], via: 'question' }
    })
  })

  it('a bad answer fails with a ModelError that says what is wrong and names the variable', async () => {
    replay([{ verdict: 'maybe', files: [], missing: [] }])
    const unknown = await run(options())
    expect(unknown.ok).toBe(false)
    expect(unknown.ok ? '' : unknown.message).toMatch(/^KRUDO_DECISION_REPLAY: .*"maybe" is not one of/)

    replay([{ verdict: 42 }])
    const misshapen = await run(options())
    expect(misshapen.ok).toBe(false)
    expect(misshapen.ok ? '' : misshapen.message).toContain('KRUDO_DECISION_REPLAY')
  })

  it('a call past the last answer fails with a ModelError', async () => {
    replay([{ verdict: 'enough' }])
    await run(options())

    const result = await run(options())

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toMatch(/past the end of the replay file/)
  })

  it('is ignored when VITEST is not set', async () => {
    replay([{ verdict: 'enough' }])
    fake.generate = () => Effect.succeed({ value: { verdict: 'ask', files: [], missing: [] } })
    const vitest = process.env.VITEST
    delete process.env.VITEST
    try {
      const result = await run(options())
      expect(result).toEqual({ ok: true, decision: { verdict: 'ask', files: [], missing: [], via: 'question' } })
      expect(fake.prompts).toHaveLength(1)
    } finally {
      if (vitest === undefined) delete process.env.VITEST
      else process.env.VITEST = vitest
    }
  })
})
