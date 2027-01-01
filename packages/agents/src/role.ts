import { Effect, Schema } from 'effect'

// ---------------------------------------------------------------------------
// RoleName and RoleKind
// ---------------------------------------------------------------------------

/** The agent names. Each corresponds to a role in the krudo method. */
export type RoleName =
  | 'analyst'
  | 'archaeologist'
  | 'critic'
  | 'author'
  | 'healer'
  | 'referee'
  | 'judge'
  | 'rules'
  | 'gatekeeper'
  | 'reviser'
  | 'verifier'
  | 'planner'
  | 'summarizer'
  | 'reviewer'
  | 'explainer'
  | 'observeClassifier'
  | 'orchestrator'

/**
 * Whether the role produces a judgment (high-stakes decision: Analyst, Critic,
 * Referee) or a routine output (Author, Healer). Every role generates with the
 * default model: the decision model only decides, and a model that only
 * decides cannot write.
 */
export type RoleKind = 'judgment' | 'routine'

// ---------------------------------------------------------------------------
// ModelPort — the seam a role uses to call the model
// ---------------------------------------------------------------------------

/** One request to the model. */
export interface ModelRequest {
  /** Which role is asking. */
  readonly role: RoleName
  /** Whether this is a judgment or a routine call. */
  readonly kind: RoleKind
  /** The full prompt text, including context and any retry reason. */
  readonly prompt: string
  /** The schema the model must satisfy. */
  readonly schema: Schema.Schema<unknown>
}

/**
 * The seam between a role and the model.
 * packages/ai supplies the real one; tests supply a scripted one.
 */
export interface ModelPort {
  /**
   * Ask the model and return its raw (unknown) response.
   * Fail with an error value (string or Error) when the model cannot answer.
   */
  readonly ask: (request: ModelRequest) => Effect.Effect<unknown, unknown>
}

// ---------------------------------------------------------------------------
// Role — a named, gated unit of reasoning
// ---------------------------------------------------------------------------

/**
 * A role: a named unit of reasoning with an output schema and a gate.
 * The kernel decides; a role proposes. Nothing is true because a role said so.
 */
export interface Role<I, O> {
  /** The agent name. */
  readonly name: RoleName
  /** Whether this is a judgment or a routine call. */
  readonly kind: RoleKind
  /** The role's instructions: who it is and what the rules are. */
  readonly instructions: string
  /** The schema the output must satisfy. */
  readonly schema: Schema.Schema<O>
  /**
   * The gate: returns reasons the output is refused.
   * An empty list accepts it. The gate is code, not a model.
   */
  readonly gate: (output: O, input: I) => ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// Proposal — a role's output is a proposal until the gate accepts it
// ---------------------------------------------------------------------------

/** What runRole returns: either a proposed output or a refused one with reasons. */
export interface Proposal<O> {
  /** Whether the output passed the gate. */
  readonly status: 'proposed' | 'refused'
  /** The last decoded output, or undefined when decoding never succeeded. */
  readonly output: O | undefined
  /** The reasons the last gate run gave. Empty for a proposed output. */
  readonly reasons: ReadonlyArray<string>
  /** How many times the model was asked. */
  readonly attempts: number
  /**
   * Why a refused proposal was refused: `model` when nothing came back the
   * role could read (the call failed, or the answer could not be decoded),
   * `answer` when the answer failed the role's own schema, `gate` when the
   * gate refused it. Undefined on a proposed output.
   */
  readonly cause?: 'model' | 'answer' | 'gate' | undefined
}

// ---------------------------------------------------------------------------
// runRole — ask, decode, gate, retry
// ---------------------------------------------------------------------------

/** The maximum number of attempts before giving up. */
const MAX_ATTEMPTS = 3

type AskResult = { ok: true; value: unknown } | { ok: false; error: unknown }
type DecodeResult<O> = { ok: true; value: O } | { ok: false; error: unknown }

/**
 * Runs a role: ask the model up to three times, decode each answer through the
 * schema, run the gate. A refusal is fed back as a human-readable prompt
 * addendum. After the last attempt it gives a refused Proposal.
 *
 * runRole never throws or fails: all errors become a refused Proposal.
 */
export const runRole = <I, O>(
  role: Role<I, O>,
  input: I,
  basePrompt: string,
  port: ModelPort,
  options?: { readonly attempts?: number }
): Effect.Effect<Proposal<O>> => {
  const maxAttempts = options?.attempts ?? MAX_ATTEMPTS

  const tryOnce = (prompt: string, attempt: number): Effect.Effect<Proposal<O>> =>
    Effect.gen(function* () {
      const request: ModelRequest = {
        role: role.name,
        kind: role.kind,
        prompt,
        schema: role.schema as Schema.Schema<unknown>
      }

      // Ask the model; use Effect.match to never fail.
      const askResult: AskResult = yield* port.ask(request).pipe(
        Effect.match({
          onSuccess: (v) => ({ ok: true as const, value: v }),
          onFailure: (e) => ({ ok: false as const, error: e })
        })
      )

      if (!askResult.ok) {
        // Port failed — give a refused proposal immediately.
        const msg = askResult.error instanceof Error ? askResult.error.message : String(askResult.error)
        return {
          status: 'refused' as const,
          output: undefined,
          reasons: [msg],
          attempts: attempt,
          cause: 'model' as const
        }
      }

      // Decode through the schema; catch synchronous errors.
      const decodeResult: DecodeResult<O> = yield* Effect.sync(() => {
        try {
          const decoded = Schema.decodeUnknownSync(role.schema as any)(askResult.value) as O
          return { ok: true as const, value: decoded }
        } catch (e) {
          return { ok: false as const, error: e }
        }
      })

      if (!decodeResult.ok) {
        // Decode failed: retry with the error message.
        const reason = decodeResult.error instanceof Error ? decodeResult.error.message : String(decodeResult.error)
        if (attempt >= maxAttempts) {
          return {
            status: 'refused' as const,
            output: undefined,
            reasons: [reason],
            attempts: attempt,
            cause: 'answer' as const
          }
        }
        const retryPrompt = `${basePrompt}\n\nPrevious answer was invalid: ${reason}\nPlease try again.`
        return yield* tryOnce(retryPrompt, attempt + 1)
      }

      const output = decodeResult.value

      // Run the gate.
      const reasons = role.gate(output, input)
      if (reasons.length > 0) {
        if (attempt >= maxAttempts) {
          return { status: 'refused' as const, output, reasons, attempts: attempt, cause: 'gate' as const }
        }
        const refusalNote = `\n\nPrevious answer was refused. Reasons:\n${reasons.map((r) => `- ${r}`).join('\n')}\nPlease revise.`
        return yield* tryOnce(basePrompt + refusalNote, attempt + 1)
      }

      return { status: 'proposed' as const, output, reasons: [], attempts: attempt }
    })

  return tryOnce(basePrompt, 1)
}
