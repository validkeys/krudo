import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// ObserveClassifierInput
// ---------------------------------------------------------------------------

/**
 * What the observeClassifier is given.
 *
 * The full executor context travels with the diff — not just the two texts —
 * so the model can judge what the edit means for the promise, not merely that
 * the words moved.
 */
export interface ObserveClassifierInput {
  /** The observe text as it was when agreed — the before side of the diff. */
  readonly before: string
  /** The observe text as it is now — the after side of the diff. */
  readonly after: string
  /** The claim's name: the business promise this observe checks. */
  readonly claimName: string
  /** The names of the claim's givens, in order. */
  readonly givenNames: ReadonlyArray<string>
  /** The executor's handle text — how this boundary is driven. */
  readonly executorHandle: string
  /** The boundary (executor tag) whose observe changed. */
  readonly boundary: string
}

// ---------------------------------------------------------------------------
// Output schema
// ---------------------------------------------------------------------------

/**
 * What the observeClassifier returns: one verdict and the reason for it.
 *
 * The reason must name the specific mechanism (the assertion call and the
 * values) — the gate refuses a `strengthened` verdict that does not.
 */
export const ObserveClassifierOutput = Schema.Struct({
  verdict: Schema.Union([Schema.Literal('strengthened'), Schema.Literal('weakened'), Schema.Literal('ambiguous')]),
  reason: Schema.NonEmptyString
})
export type ObserveClassifierOutput = typeof ObserveClassifierOutput.Type

// ---------------------------------------------------------------------------
// renderObserveClassifierInput
// ---------------------------------------------------------------------------

/**
 * Renders the classifier's input as text for the prompt.
 *
 * runRole sends the caller's base prompt to the model and uses the input only
 * for its gate, so the caller must render the input into the prompt itself.
 * The claim, the givens, the executor handle and the boundary are the context;
 * the before and after texts are the data the classifier works on.
 */
export const renderObserveClassifierInput = (input: ObserveClassifierInput): string => {
  const lines: Array<string> = [
    '<!-- DATA: the claim whose promise check changed -->',
    `Claim: ${input.claimName}`,
    `Givens: ${input.givenNames.length > 0 ? input.givenNames.join(', ') : '(none)'}`,
    `Executor: ${input.executorHandle}`,
    `Boundary: ${input.boundary}`,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: observe as it was agreed (before) -->',
    input.before,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: observe as it is now (after) -->',
    input.after,
    '<!-- /DATA -->'
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// observeClassifier — the Role
// ---------------------------------------------------------------------------

/**
 * A reason for `strengthened` must point at a concrete assertion mechanism —
 * a bare "looks better" is refused. Case-insensitive: DeepEqual, ASSERT and
 * ExitCode all count.
 */
const MECHANISM_PATTERN =
  /assert|expect|equal|deepequal|include|match|throw|truthy|contains|exitcode|text|visible|call/i

/**
 * The observeClassifier role.
 *
 * Given one edit to an agreed observe, the classifier says whether the edit
 * strengthened the promise check, weakened it, or cannot be told apart. A
 * `strengthened` verdict is what lets `krudo claim analyse` clear a foul
 * automatically, so the gate holds it to naming the mechanism that proves it.
 */
export const observeClassifier: Role<ObserveClassifierInput, ObserveClassifierOutput> = {
  name: 'observeClassifier',
  // Structural code comparison, not a high-stakes product judgment.
  kind: 'routine',

  instructions: `You are the observeClassifier for a software project using krudo.

You classify one edit to an agreed observe — the part of a claim that checks
the business promise was kept.

Your job: compare the observe as it was agreed (before) with the observe as it
is now (after), and give one verdict.

Verdicts:
- "strengthened" — the new observe asserts the same or more:
  - an assertion was added,
  - a loose match (include, truthy) was replaced with a stricter one
    (deepEqual or equal on a concrete value),
  - a missing or broken helper was replaced by one that asserts the same
    or more.
- "weakened" — the new observe asserts less:
  - an assertion was removed,
  - a strict check was replaced with a looser one,
  - the expected value changed,
  - or the check was made vacuous (it can no longer fail).
- "ambiguous" — the direction cannot be determined.

Rules:
- Whitespace-only differences never reach you — the fingerprint squashes
  whitespace before hashing. If the texts differ only in layout, they are
  the same observe; that is ambiguous at worst.
- Name the specific mechanism in the reason: the assertion call and the
  values on both sides. "assert.deepEqual now checks the full cart item
  where the old observe only checked length > 0", not "it checks more".
- Judge the promise, not the style. A rewrite that asserts the same thing
  in different words is neither strengthened nor weakened.

Respond with valid JSON exactly matching this shape:
{
  "verdict": "strengthened" | "weakened" | "ambiguous",
  "reason": "<the specific assertion mechanism, with the values on both sides>"
}`,

  schema: ObserveClassifierOutput,

  gate: (output: ObserveClassifierOutput, _input: ObserveClassifierInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // A verdict must always say why, in words.
    if (!output.reason.trim()) {
      reasons.push('The reason is empty. A verdict must say why, naming the assertion mechanism.')
    }

    // "Strengthened" is the verdict that clears a foul automatically, so it
    // must point at the mechanism that proves it — a vague reason is refused.
    if (output.verdict === 'strengthened' && !MECHANISM_PATTERN.test(output.reason)) {
      reasons.push(
        'A strengthened verdict must name the specific assertion mechanism — the assertion call and the values (assert, expect, equal, deepEqual, include, match, throw, and the like) — in the reason.'
      )
    }

    return reasons
  }
}
