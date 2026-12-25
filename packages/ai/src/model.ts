import { Effect, Layer, Schema } from 'effect'
import { readFileSync, writeFileSync } from 'node:fs'
import { LanguageModel as LM } from 'effect/ai'
import type { Provider } from './providers.js'
import { isProvider } from './providers.js'
import { readConfig } from './config.js'
import { getCredential } from './keychain.js'

// ---------------------------------------------------------------------------
// ModelName — which model the caller wants
// ---------------------------------------------------------------------------

/** Which of the two stored model slots to use. */
export type ModelName = 'default' | 'decision'

// ---------------------------------------------------------------------------
// CompleteOptions
// ---------------------------------------------------------------------------

/**
 * Options for one structured completion.
 * A role passes this to `complete`; never calls a provider any other way.
 */
export interface CompleteOptions<A> {
  /** Which model slot to use ('default' or 'decision'). */
  readonly model: string
  /** The role and its rules, as text. Placed at the top of the prompt. */
  readonly instructions: string
  /** The input data for this call. */
  readonly prompt: string
  /** The schema the answer must satisfy. */
  readonly schema: Schema.Schema<A>
}

// ---------------------------------------------------------------------------
// ModelError
// ---------------------------------------------------------------------------

/** Any failure from the model layer: a bad call, a schema mismatch, etc. */
export class ModelError extends Schema.TaggedError<ModelError>()('ModelError', {
  message: Schema.String
}) {}

// ---------------------------------------------------------------------------
// complete — the one call a role makes to the LanguageModel service
// ---------------------------------------------------------------------------

/**
 * Extracts a JSON payload from raw model text when a provider returns Markdown
 * code fences (e.g. ```json ... ```) or prose around a JSON object.
 * Returns undefined when the text has no wrapper to strip.
 */
export const extractJsonText = (raw: string): string | undefined => {
  const trimmed = raw.trim()
  const exactFence = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i)
  if (exactFence?.[1] !== undefined) return exactFence[1].trim()
  const embeddedFence = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i)
  if (embeddedFence?.[1] !== undefined) return embeddedFence[1].trim()
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace && (firstBrace > 0 || lastBrace < trimmed.length - 1)) {
    return trimmed.slice(firstBrace, lastBrace + 1)
  }
  return undefined
}

const structuredOutputText = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined
  const reason = (error as { reason?: { _tag?: unknown; responseText?: unknown } }).reason
  if (reason?._tag === 'StructuredOutputError' && typeof reason.responseText === 'string') {
    return reason.responseText
  }
  return undefined
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : JSON.stringify(error))

/**
 * Makes one structured call on the LanguageModel service already in context.
 * Returns the decoded value. Fails with ModelError when the call or decode fails.
 *
 * When a provider wraps JSON in Markdown code fences or surrounding prose,
 * Effect's StructuredOutputError carries the raw responseText; unwrap it and
 * decode through the schema before failing (mirrors AI SDK's repairText).
 */
export const complete = <A>(
  options: CompleteOptions<A>
): Effect.Effect<A, ModelError, typeof LM.LanguageModel.Service> =>
  Effect.gen(function* () {
    const model = yield* LM.LanguageModel
    // Instructions precede the prompt so the role shapes every answer.
    const fullPrompt = `${options.instructions}\n\n${options.prompt}`
    const response = yield* model
      .generateObject({
        prompt: fullPrompt,
        // Cast to any to satisfy the provider's encoded-type constraint;
        // the decoded type A is preserved by the response.value cast below.
        schema: options.schema as any
      })
      .pipe(
        Effect.catch((error) => {
          const rawText = structuredOutputText(error)
          const extracted = rawText !== undefined ? extractJsonText(rawText) : undefined
          if (extracted === undefined) {
            return Effect.fail(new ModelError({ message: errorMessage(error) }))
          }
          return Schema.decodeUnknownEffect(Schema.fromJsonString(options.schema as any))(extracted).pipe(
            Effect.map((value) => ({ value })),
            Effect.mapError((decodeErr) => new ModelError({ message: errorMessage(decodeErr) }))
          )
        })
      )
    return response.value as A
  })

// ---------------------------------------------------------------------------
// modelName — resolve the stored model name
// ---------------------------------------------------------------------------

/**
 * Returns the stored model for the given slot.
 * Falls back to `model` when `decision` is not set.
 * Throws when neither is set, naming the command to run.
 */
export const modelName = (name: ModelName): string => {
  const cfg = readConfig()
  if (name === 'decision' && cfg.decisionModel) return cfg.decisionModel
  if (cfg.model) return cfg.model
  throw new Error('No model configured. Run: krudo setup config ai:model <provider/model-id>')
}

// ---------------------------------------------------------------------------
// modelLayer — build the LanguageModel layer for a provider/model-id
// ---------------------------------------------------------------------------

/** Dynamically imports and builds the client + model layer for one provider. */
const buildProviderLayer = async (
  provider: Provider,
  modelId: string,
  key: string | undefined
): Promise<Layer.Layer<LM.LanguageModel, never, never>> => {
  // FetchHttpClient is the transport used by all HTTP-based providers.
  const { FetchHttpClient } = await import('effect/http')
  const { Redacted } = await import('effect')

  if (provider === 'anthropic') {
    const { AnthropicClient, AnthropicLanguageModel } = await import('@effect/ai-anthropic')
    const clientLayer = AnthropicClient.layer({ apiKey: key ? Redacted.make(key) : undefined }).pipe(
      Layer.provide(FetchHttpClient.layer)
    )
    return AnthropicLanguageModel.layer({ model: modelId as never }).pipe(Layer.provide(clientLayer))
  }

  if (provider === 'openai') {
    const { OpenAiClient, OpenAiLanguageModel } = await import('@effect/ai-openai')
    const clientLayer = OpenAiClient.layer({ apiKey: key ? Redacted.make(key) : undefined }).pipe(
      Layer.provide(FetchHttpClient.layer)
    )
    return OpenAiLanguageModel.layer({ model: modelId as never }).pipe(Layer.provide(clientLayer))
  }

  if (provider === 'openrouter') {
    const { OpenRouterClient, OpenRouterLanguageModel } = await import('@effect/ai-openrouter')
    const clientLayer = OpenRouterClient.layer({ apiKey: key ? Redacted.make(key) : undefined }).pipe(
      Layer.provide(FetchHttpClient.layer)
    )
    // Route only to endpoints that enforce the response schema; without
    // require_parameters OpenRouter may pick a provider that ignores
    // structured outputs, and the answer arrives wrapped in a code fence.
    return OpenRouterLanguageModel.layer({
      model: modelId as never,
      config: { strictJsonSchema: true, provider: { require_parameters: true } }
    }).pipe(Layer.provide(clientLayer))
  }

  if (provider === 'amazon-bedrock') {
    // SigV4 signing requires Digest, Mac, and SecureRandom. Region comes from
    // AWS_REGION. Credentials are resolved via the full AWS provider chain
    // (env vars, ~/.aws/credentials, SSO tokens, EC2 metadata, etc.) so that
    // SSO sessions work without static access keys. The stored keychain key is
    // used as a Bedrock API key (Bearer) only when the user explicitly registers
    // one; otherwise the provider chain is always preferred.
    const { AmazonBedrockClient, AmazonBedrockLanguageModel } = await import('@effect/ai-amazon-bedrock')
    const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers')
    const DigestMod = await import('effect/crypto/Digest')
    const MacMod = await import('effect/crypto/Mac')
    const SecureRandomMod = await import('effect/crypto/SecureRandom')

    // Use the stored API key as a Bearer token only when present; otherwise
    // delegate to the full AWS credential provider chain (SSO, env, profiles).
    const credentialsEffect = Effect.promise(() =>
      fromNodeProviderChain()().then((c) => ({
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        sessionToken: c.sessionToken
      }))
    ) as import('effect').Effect.Effect<
      import('@effect/ai-amazon-bedrock').AmazonBedrockClient.Credentials,
      import('effect/ai').AiError.AiError
    >

    const bedrockClientLayer = AmazonBedrockClient.layer({
      region: process.env.AWS_REGION,
      ...(key ? { apiKey: Redacted.make(key) } : { credentials: credentialsEffect })
    }).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(DigestMod.layerWebCrypto),
      Layer.provide(MacMod.layerWebCrypto.pipe(Layer.provide(SecureRandomMod.layerWebCrypto)))
    )
    return AmazonBedrockLanguageModel.layer({ model: modelId as never }).pipe(
      Layer.provide(bedrockClientLayer)
    ) as Layer.Layer<LM.LanguageModel, never, never>
  }

  if (provider === 'google') {
    // Google is reached through the OpenAI-compatible endpoint.
    // Source: https://ai.google.dev/gemini-api/docs/openai
    // NOTE: unverified — no real key was available during planning.
    const { OpenAiClient, OpenAiLanguageModel } = await import('@effect/ai-openai-compat')
    const clientLayer = OpenAiClient.layer({
      apiKey: key ? Redacted.make(key) : undefined,
      apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/'
    }).pipe(Layer.provide(FetchHttpClient.layer))
    return OpenAiLanguageModel.layer({ model: modelId as never }).pipe(Layer.provide(clientLayer))
  }

  throw new Error(`unhandled provider: ${provider}`)
}

/**
 * Builds a LanguageModel layer for the given provider/model-id string and key.
 * Fails with ModelError when the provider is unknown or the model id is malformed.
 */
export const modelLayer = (
  model: string,
  key: string | undefined
): Effect.Effect<Layer.Layer<LM.LanguageModel, never, never>, ModelError> => {
  const slash = model.indexOf('/')
  if (slash === -1) {
    return Effect.fail(new ModelError({ message: `invalid model id "${model}": expected provider/model-id` }))
  }
  const provider = model.slice(0, slash)
  const modelId = model.slice(slash + 1)

  if (!isProvider(provider)) {
    const known = ['anthropic', 'openai', 'openrouter', 'amazon-bedrock', 'google']
    return Effect.fail(
      new ModelError({ message: `unknown provider "${provider}". Known providers: ${known.join(', ')}` })
    )
  }

  return Effect.tryPromise({
    try: () => buildProviderLayer(provider as Provider, modelId, key),
    catch: (e) => new ModelError({ message: e instanceof Error ? e.message : String(e) })
  })
}

// ---------------------------------------------------------------------------
// modelFor — reads config + keychain then returns the layer
// ---------------------------------------------------------------------------

/**
 * Reads the stored model and its key, then returns the LanguageModel layer.
 * Fails with ModelError when the model is not set, the provider is unknown,
 * or the key is missing for a provider that requires one.
 */
export const modelFor = (name: ModelName): Effect.Effect<Layer.Layer<LM.LanguageModel, never, never>, ModelError> =>
  Effect.gen(function* () {
    const model = yield* Effect.try({
      try: () => modelName(name),
      catch: (e) => new ModelError({ message: e instanceof Error ? e.message : String(e) })
    })

    const slash = model.indexOf('/')
    const provider = slash === -1 ? '' : model.slice(0, slash)

    if (!isProvider(provider)) {
      const known = ['anthropic', 'openai', 'openrouter', 'amazon-bedrock', 'google']
      return yield* Effect.fail(
        new ModelError({ message: `unknown provider "${provider}". Known providers: ${known.join(', ')}` })
      )
    }

    const key = yield* Effect.promise(() => getCredential(provider as Provider))

    // Bedrock and Google can work from the environment (AWS env vars / GOOGLE_API_KEY).
    if (!key && provider !== 'amazon-bedrock' && provider !== 'google') {
      return yield* Effect.fail(
        new ModelError({
          message: `No API key for ${provider}. Run: krudo setup config ai:register ${provider}`
        })
      )
    }

    return yield* modelLayer(model, key)
  })

// ---------------------------------------------------------------------------
// ask — the entry point a role calls
// ---------------------------------------------------------------------------

/**
 * Reads one answer from a replay file and moves its cursor. Every replay
 * variable goes through here, so their cursors behave the same way. `variable`
 * names the variable in each error, so a test author knows where to look.
 */
export const readReplay = <A>(variable: string, replayFile: string, decode: (raw: unknown) => A): A => {
  // Read the replay file (holds { answers: [...] }).
  let parsed: { answers: Array<unknown> }
  try {
    parsed = JSON.parse(readFileSync(replayFile, 'utf8')) as { answers: Array<unknown> }
  } catch (e) {
    throw new Error(`${variable}: could not read ${replayFile}: ${e instanceof Error ? e.message : String(e)}`)
  }

  if (!Array.isArray(parsed.answers)) {
    throw new Error(`${variable}: ${replayFile} must have an "answers" array`)
  }

  // Read the cursor file, default to 0.
  const cursorPath = `${replayFile}.cursor`
  let index = 0
  try {
    const cursorData = JSON.parse(readFileSync(cursorPath, 'utf8')) as { index: number }
    index = cursorData.index
  } catch {
    // No cursor file yet — start from 0.
  }

  if (index >= parsed.answers.length) {
    throw new Error(
      `${variable}: call ${index + 1} is past the end of the replay file (holds ${parsed.answers.length} answer${parsed.answers.length === 1 ? '' : 's'})`
    )
  }

  const rawAnswer = parsed.answers[index]

  // Write the new cursor before returning the answer, so a crash after this
  // point does not cause the same answer to be used twice.
  writeFileSync(cursorPath, JSON.stringify({ index: index + 1 }), 'utf8')

  return decode(rawAnswer)
}

/**
 * The model call without the replay: reads the stored model, builds the layer,
 * and runs complete. `decide` uses this for its question, so that question has
 * no replay of its own through KRUDO_MODEL_REPLAY.
 */
export const askLive = <A>(options: CompleteOptions<A>): Effect.Effect<A, ModelError> =>
  Effect.gen(function* () {
    const name: ModelName =
      options.model === 'default' || options.model === 'decision' ? (options.model as ModelName) : 'default'

    const layer = yield* modelFor(name)
    // The layer satisfies the LanguageModel requirement; cast to silence the TS
    // narrowing check since the promise type is Layer<LanguageModel, never, never>.
    return yield* complete(options).pipe(Effect.provide(layer)) as Effect.Effect<A, ModelError, never>
  })

/**
 * The one call a role makes. When VITEST and KRUDO_MODEL_REPLAY are both set,
 * the answer comes from that replay file. Outside test runs KRUDO_MODEL_REPLAY
 * is ignored so coding agents cannot spoof role answers. Otherwise it reads the
 * model, builds the layer, and runs complete.
 *
 * A role calls ask, never complete.
 */
export const ask = <A>(options: CompleteOptions<A>): Effect.Effect<A, ModelError> =>
  Effect.gen(function* () {
    const replayFile = process.env.VITEST ? process.env.KRUDO_MODEL_REPLAY : undefined
    if (replayFile) {
      return yield* Effect.try({
        try: () =>
          readReplay(
            'KRUDO_MODEL_REPLAY',
            replayFile,
            (raw) => Schema.decodeUnknownSync(options.schema as any)(raw) as A
          ),
        catch: (e) => new ModelError({ message: e instanceof Error ? e.message : String(e) })
      })
    }

    return yield* askLive(options)
  })
