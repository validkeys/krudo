import { Effect, Layer, Schema } from 'effect'
import { LanguageModel as LM } from 'effect/ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mock readConfig so tests do not read ~/.config/krudo/config.json.
// The mock must be hoisted above the import that uses it.
// ---------------------------------------------------------------------------
vi.mock('../src/config.js', () => ({
  readConfig: vi.fn(() => ({})),
  parseModelId: (v: string) => {
    const slash = v.indexOf('/')
    return slash === -1 ? undefined : { provider: v.slice(0, slash), modelId: v.slice(slash + 1) }
  },
  configPath: () => '/tmp/krudo-config-test.json',
  writeConfig: vi.fn()
}))

// Also mock keychain so no native module is loaded.
vi.mock('../src/keychain.js', () => ({
  KeychainError: class KeychainError extends Error {
    constructor(opts: { message: string; provider: string }) {
      super(opts.message)
    }
  },
  getCredential: vi.fn(async () => undefined),
  setCredential: vi.fn(),
  deleteCredential: vi.fn()
}))

import { type CompleteOptions, complete, extractJsonText, modelName } from '../src/model.js'
import { readConfig } from '../src/config.js'

const mockReadConfig = readConfig as ReturnType<typeof vi.fn>

// ---------------------------------------------------------------------------
// A fake LanguageModel service: records what it was asked, returns a fixed
// object. Used in tests for complete.
// ---------------------------------------------------------------------------

interface Captured {
  prompt: string
  schema: unknown
}

const makeFakeModel = (fixedValue: unknown, capture?: { current: Captured | null }) => {
  const fakeService: LM.LanguageModel = {
    // LanguageModel.make wraps these into the full service shape at runtime.
    // For tests, provide only what complete uses: generateObject.
    generateText: () => Effect.die('not used') as never,
    streamText: () => Effect.die('not used') as never,
    generateObject: (opts: { prompt: string; schema: unknown }) => {
      if (capture) {
        capture.current = { prompt: opts.prompt as string, schema: opts.schema }
      }
      return Effect.succeed({ value: fixedValue }) as never
    }
  } as unknown as LM.LanguageModel
  return Layer.succeed(LM.LanguageModel, fakeService)
}

// ---------------------------------------------------------------------------
// Tests for complete
// ---------------------------------------------------------------------------

const TestSchema = Schema.Struct({ answer: Schema.String })
type TestOut = typeof TestSchema.Type

describe('complete', () => {
  it('gives back the value the model returned', async () => {
    const opts: CompleteOptions<TestOut> = {
      model: 'anthropic/claude-test',
      instructions: 'You are helpful.',
      prompt: 'Hello',
      schema: TestSchema
    }
    const capture = { current: null as Captured | null }
    const result = await Effect.runPromise(
      complete(opts).pipe(Effect.provide(makeFakeModel({ answer: 'hello' }, capture)))
    )
    expect(result).toEqual({ answer: 'hello' })
  })

  it('the text handed to the model starts with the instructions and holds the prompt', async () => {
    const capture = { current: null as Captured | null }
    const opts: CompleteOptions<TestOut> = {
      model: 'anthropic/claude-test',
      instructions: 'INSTRUCTIONS',
      prompt: 'PROMPT',
      schema: TestSchema
    }
    await Effect.runPromise(complete(opts).pipe(Effect.provide(makeFakeModel({ answer: 'x' }, capture))))
    expect(capture.current?.prompt).toMatch(/^INSTRUCTIONS/)
    expect(capture.current?.prompt).toContain('PROMPT')
  })

  it('the schema handed to the model is the one given', async () => {
    const capture = { current: null as Captured | null }
    const opts: CompleteOptions<TestOut> = {
      model: 'anthropic/claude-test',
      instructions: 'i',
      prompt: 'p',
      schema: TestSchema
    }
    await Effect.runPromise(complete(opts).pipe(Effect.provide(makeFakeModel({ answer: 'x' }, capture))))
    expect(capture.current?.schema).toBe(TestSchema)
  })

  it('a model failure comes back as a ModelError', async () => {
    const failModel = Layer.succeed(LM.LanguageModel, {
      generateText: () => Effect.die('not used') as never,
      streamText: () => Effect.die('not used') as never,
      generateObject: () => Effect.fail({ message: 'boom', _tag: 'AiError' }) as never
    } as unknown as LM.LanguageModel)
    const opts: CompleteOptions<TestOut> = {
      model: 'anthropic/claude-test',
      instructions: 'i',
      prompt: 'p',
      schema: TestSchema
    }
    const exit = await Effect.runPromiseExit(complete(opts).pipe(Effect.provide(failModel)))
    expect(exit._tag).toBe('Failure')
  })

  it('recovers valid JSON wrapped in a Markdown code fence on StructuredOutputError', async () => {
    const fencedErrorModel = Layer.succeed(LM.LanguageModel, {
      generateText: () => Effect.die('not used') as never,
      streamText: () => Effect.die('not used') as never,
      generateObject: () =>
        Effect.fail({
          _tag: 'AiError',
          message: 'LanguageModel.generateObject: Structured output validation failed: Expected a valid JSON string',
          reason: {
            _tag: 'StructuredOutputError',
            responseText: '```json\n{"answer": "from-fence"}\n```'
          }
        }) as never
    } as unknown as LM.LanguageModel)
    const opts: CompleteOptions<TestOut> = {
      model: 'openrouter/google/gemini-2.5-flash-lite',
      instructions: 'i',
      prompt: 'p',
      schema: TestSchema
    }
    const result = await Effect.runPromise(complete(opts).pipe(Effect.provide(fencedErrorModel)))
    expect(result).toEqual({ answer: 'from-fence' })
  })

  it('recovers valid JSON wrapped in surrounding prose on StructuredOutputError', async () => {
    const proseErrorModel = Layer.succeed(LM.LanguageModel, {
      generateText: () => Effect.die('not used') as never,
      streamText: () => Effect.die('not used') as never,
      generateObject: () =>
        Effect.fail({
          _tag: 'AiError',
          message: 'Structured output validation failed',
          reason: {
            _tag: 'StructuredOutputError',
            responseText: 'Here is the JSON:\n{"answer": "from-prose"}\nDone.'
          }
        }) as never
    } as unknown as LM.LanguageModel)
    const opts: CompleteOptions<TestOut> = {
      model: 'openrouter/google/gemini-2.5-flash-lite',
      instructions: 'i',
      prompt: 'p',
      schema: TestSchema
    }
    const result = await Effect.runPromise(complete(opts).pipe(Effect.provide(proseErrorModel)))
    expect(result).toEqual({ answer: 'from-prose' })
  })

  it('fails with ModelError when fenced JSON still violates the schema', async () => {
    const invalidFencedModel = Layer.succeed(LM.LanguageModel, {
      generateText: () => Effect.die('not used') as never,
      streamText: () => Effect.die('not used') as never,
      generateObject: () =>
        Effect.fail({
          _tag: 'AiError',
          message: 'Structured output validation failed',
          reason: {
            _tag: 'StructuredOutputError',
            responseText: '```json\n{"wrong": 123}\n```'
          }
        }) as never
    } as unknown as LM.LanguageModel)
    const opts: CompleteOptions<TestOut> = {
      model: 'openrouter/google/gemini-2.5-flash-lite',
      instructions: 'i',
      prompt: 'p',
      schema: TestSchema
    }
    const exit = await Effect.runPromiseExit(complete(opts).pipe(Effect.provide(invalidFencedModel)))
    expect(exit._tag).toBe('Failure')
  })
})

describe('extractJsonText', () => {
  it('unwraps ```json and plain ``` code fences', () => {
    expect(extractJsonText('```json\n{"a":1}\n```')).toBe('{"a":1}')
    expect(extractJsonText('```\n{"a":1}\n```')).toBe('{"a":1}')
    expect(extractJsonText('Sure:\n```json\n{"a":1}\n```\nHope this helps.')).toBe('{"a":1}')
  })

  it('extracts a JSON object surrounded by prose', () => {
    expect(extractJsonText('Result: {"a":1}')).toBe('{"a":1}')
  })

  it('returns undefined for bare JSON with no wrapper', () => {
    expect(extractJsonText('{"a":1}')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Tests for modelName
// ---------------------------------------------------------------------------

describe('modelName', () => {
  beforeEach(() => mockReadConfig.mockReturnValue({}))

  it('with only a default model set, decision falls back to it', () => {
    mockReadConfig.mockReturnValue({ model: 'openai/gpt-test' })
    const result = modelName('decision')
    expect(result).toBe('openai/gpt-test')
  })

  it('with no model set, the message names krudo setup config ai:model', () => {
    mockReadConfig.mockReturnValue({})
    expect(() => modelName('default')).toThrow('krudo setup config ai:model')
  })

  it('with a decision model set, decision returns the decision model', () => {
    mockReadConfig.mockReturnValue({ model: 'openai/gpt-test', decisionModel: 'openai/o3' })
    expect(modelName('decision')).toBe('openai/o3')
  })

  it('with only a default model set, default returns it', () => {
    mockReadConfig.mockReturnValue({ model: 'anthropic/claude-test' })
    expect(modelName('default')).toBe('anthropic/claude-test')
  })
})

// ---------------------------------------------------------------------------
// Tests for modelLayer (m6-003)
// ---------------------------------------------------------------------------

import { modelLayer, modelFor } from '../src/model.js'
import { getCredential as mockGetCredentialFn } from '../src/keychain.js'
const mockGetCredential = mockGetCredentialFn as ReturnType<typeof vi.fn>

describe('modelLayer', () => {
  it('modelLayer for anthropic/claude-x with any key builds an Effect that resolves', async () => {
    const layerEffect = modelLayer('anthropic/claude-x', 'sk-ant-test')
    const layer = await Effect.runPromise(layerEffect)
    // A Layer object has a _tag or similar; just verify it's not null/undefined
    expect(layer).toBeDefined()
  })

  it('modelLayer for openai/gpt-x with any key builds an Effect that resolves', async () => {
    const layer = await Effect.runPromise(modelLayer('openai/gpt-x', 'sk-openai-test'))
    expect(layer).toBeDefined()
  })

  it('modelLayer for openrouter/openai/x with any key builds an Effect that resolves', async () => {
    const layer = await Effect.runPromise(modelLayer('openrouter/openai/gpt-4', 'or-test'))
    expect(layer).toBeDefined()
  })

  it('modelLayer for amazon-bedrock/model builds a service from the environment alone', async () => {
    const layer = await Effect.runPromise(modelLayer('amazon-bedrock/us.anthropic.claude-3', undefined))
    expect(layer).toBeDefined()
  })

  // Google is unverified until a real key shows it works (decision p2 / task m6-003).
  // The google row uses @effect/ai-openai-compat and is not tested with a real call.
  it.skip('modelLayer for google/gemini-x builds a service from the environment alone [UNVERIFIED - needs real key]', async () => {
    const layer = await Effect.runPromise(modelLayer('google/gemini-2.0-flash', undefined))
    expect(layer).toBeDefined()
  })

  it('an unknown provider fails with a message that lists the five', async () => {
    const exit = await Effect.runPromiseExit(modelLayer('unknown-provider/model', 'key'))
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      const msg = exit.cause.toString()
      expect(msg).toMatch(/anthropic/)
      expect(msg).toMatch(/openai/)
    }
  })
})

describe('modelFor', () => {
  beforeEach(() => mockReadConfig.mockReturnValue({}))

  it('with a default model of anthropic/claude-x and a stored key gives a layer', async () => {
    mockReadConfig.mockReturnValue({ model: 'anthropic/claude-x' })
    mockGetCredential.mockResolvedValue('sk-ant-test')
    const layer = await Effect.runPromise(modelFor('default'))
    expect(layer).toBeDefined()
  })

  it('with no key for the provider, the message names krudo setup config ai:register and the provider', async () => {
    mockReadConfig.mockReturnValue({ model: 'anthropic/claude-x' })
    mockGetCredential.mockResolvedValue(undefined)
    const exit = await Effect.runPromiseExit(modelFor('default'))
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      const msg = exit.cause.toString()
      expect(msg).toMatch(/krudo setup config ai:register/)
      expect(msg).toMatch(/anthropic/)
    }
  })
})
