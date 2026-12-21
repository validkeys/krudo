import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// GateFailure — the typed reason the gate rejected the act
// ---------------------------------------------------------------------------

/**
 * A vacuous-pass failure: the vacuity run passed when act does nothing, so
 * observe is not actually checking anything.
 */
export const GateFailureVacuous = Schema.Struct({
  kind: Schema.Literal('vacuous'),
  /** The claim name the gate checked. */
  test: Schema.String,
  /** The gate's own message. */
  message: Schema.String
})
export type GateFailureVacuous = typeof GateFailureVacuous.Type

/**
 * A TypeScript compiler failure: the placed file does not typecheck.
 * The compiler names the file, the line, and the problem.
 */
export const GateFailureTypecheck = Schema.Struct({
  kind: Schema.Literal('typecheck'),
  /** The file the compiler complained about. */
  file: Schema.String,
  /** The line number, 1-based. */
  line: Schema.Number,
  /** The compiler's own message. */
  message: Schema.String
})
export type GateFailureTypecheck = typeof GateFailureTypecheck.Type

/**
 * An observe-asserts-nothing failure: the guard's foul rule found that
 * observe has no assertion of its own — it always passes.
 */
export const GateFailureObserveAssertsNothing = Schema.Struct({
  kind: Schema.Literal('observe-asserts-nothing'),
  /** The boundary the guard checked. */
  boundary: Schema.String
})
export type GateFailureObserveAssertsNothing = typeof GateFailureObserveAssertsNothing.Type

/**
 * The union of all typed gate failures the Reviser can receive.
 * Each kind carries the specific data needed to fix the act.
 */
export const GateFailure = Schema.Union([
  GateFailureVacuous,
  GateFailureTypecheck,
  GateFailureObserveAssertsNothing
])
export type GateFailure = typeof GateFailure.Type

// ---------------------------------------------------------------------------
// ReviserInput
// ---------------------------------------------------------------------------

/**
 * What the Reviser is given.
 *
 * The Reviser reads the frozen observe, the act the Author wrote, and the
 * typed gate failure. It proposes either a corrected act or a cannot-fix.
 * It knows nothing about the brief, the requirements, or the gap history.
 */
export interface ReviserInput {
  /** The observe text, frozen by the user. The Reviser must not change it. */
  readonly observe: string
  /** The act the Author wrote that the gate rejected. */
  readonly failedAct: string
  /** The typed reason the gate refused the act. */
  readonly gateFailure: GateFailure
}

// ---------------------------------------------------------------------------
// ReviserOutput schema
// ---------------------------------------------------------------------------

/**
 * The full output the Reviser returns: either a corrected act or cannot-fix.
 *
 * One struct (not a union): a structured-output endpoint requires the JSON
 * schema root to be an object, and a union becomes `anyOf` which some
 * endpoints refuse before the model answers. `kind` distinguishes the two
 * shapes; `act` is set for a change, absent for cannot-fix.
 */
export const ReviserOutput = Schema.Struct({
  kind: Schema.Union([Schema.Literal('change'), Schema.Literal('cannot-fix')]),
  /**
   * The corrected act text. Set when kind is 'change'.
   * Must differ from the failed act.
   */
  act: Schema.optional(Schema.String),
  /**
   * Why the change makes the test pass, or why the act cannot be fixed.
   * Required for both kinds.
   */
  reason: Schema.NonEmptyString
})
export type ReviserOutput = typeof ReviserOutput.Type

// ---------------------------------------------------------------------------
// renderReviserInput
// ---------------------------------------------------------------------------

/**
 * Renders the Reviser's input as text for the prompt.
 *
 * runRole sends the caller's base prompt and uses the input only for its
 * gate. The caller must render the input into the prompt itself. The
 * frozen observe, the failed act, and the gate failure are what the Reviser
 * works on; there is no brief context, no requirement history.
 */
export const renderReviserInput = (input: ReviserInput): string => {
  const failureBlock = renderGateFailure(input.gateFailure)

  return [
    '<!-- DATA: observe — frozen; must not change -->',
    input.observe,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: failedAct — what the Author wrote; needs repair -->',
    input.failedAct,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: gate failure — the specific reason the gate rejected the act -->',
    failureBlock,
    '<!-- /DATA -->'
  ].join('\n')
}

/** Formats the gate failure into a human-readable block for the prompt. */
const renderGateFailure = (failure: GateFailure): string => {
  switch (failure.kind) {
    case 'vacuous':
      return [
        `Failure kind: vacuous`,
        `Test: ${failure.test}`,
        `Message: ${failure.message}`,
        '',
        'The vacuity run passed when act does nothing — observe is not asserting',
        'anything meaningful, or act accidentally leaves the system in a state',
        'that observe accepts without the product doing real work.'
      ].join('\n')

    case 'typecheck':
      return [
        `Failure kind: typecheck`,
        `File: ${failure.file}`,
        `Line: ${failure.line}`,
        `Message: ${failure.message}`,
        '',
        'The TypeScript compiler rejected the placed file. The act references a',
        'type, function, or export that does not exist or is used incorrectly.'
      ].join('\n')

    case 'observe-asserts-nothing':
      return [
        `Failure kind: observe-asserts-nothing`,
        `Boundary: ${failure.boundary}`,
        '',
        'The guard found that observe never makes an assertion — it always passes',
        'regardless of what the product does. The act must drive the product to a',
        'state where observe has something real to check.'
      ].join('\n')
  }
}

// ---------------------------------------------------------------------------
// reviser — the Role
// ---------------------------------------------------------------------------

/**
 * The Reviser role.
 *
 * Given a frozen observe, an act the Author wrote, and the typed gate
 * failure, the Reviser proposes either a corrected act (`change`) or a
 * structured cannot-fix. It has no refusal path and no escalation to
 * requirements. `cannot-fix` is the only exit that surfaces to the user.
 */
export const reviser: Role<ReviserInput, ReviserOutput> = {
  name: 'reviser',
  kind: 'routine',

  instructions: `You are the Reviser for a software project using krudo.

The Author wrote an act that the gate rejected. Your job is to fix it.

You are given three things:
1. observe — the frozen business promise. You must not change it.
2. failedAct — the act the Author wrote. Only this can change.
3. gateFailure — the specific reason the gate rejected the act.

You have no knowledge of the brief, the requirements, or the project history.
You know only: observe is correct and frozen; act was just written and is wrong;
here is specifically what the gate found.

---

Failure kinds and what to do:

**vacuous** — The vacuity run passed when act does nothing.
This means observe is not asserting anything real, OR act accidentally leaves
the product in a state observe accepts without real work. Fix act so that:
- It drives the product through the correct boundary (the real user journey)
- Observe genuinely fails when act does nothing (no-op or empty generator)
Never rewrite observe. If act is exercising the wrong path, rewrite act to
take the right path so observe has something to check.

**typecheck** — The TypeScript compiler rejected the placed file.
The error message names the file, line, and what the compiler found wrong.
Fix act so the compiler accepts it: correct the import, fix the type, use
the right API shape. The error message is your ground truth.

**observe-asserts-nothing** — The guard found observe has no real assertion.
Observe always passes. Fix act so it drives the product into a state where
observe's assertion is not trivially satisfied — the product must do real work
before observe can say it passed.

---

Rules:
- Change act only. Never change observe, the claim name, or any given.
- A change must actually change the act. Identical text is not a change.
- Never add sleeps, waits, or retries to hide a failure.
- If the act genuinely cannot be fixed without changing observe, say
  cannot-fix and explain precisely why.

Respond with valid JSON matching exactly one of these two shapes:

A change:
{
  "kind": "change",
  "act": "<the corrected act text>",
  "reason": "<why this corrected act passes the gate>"
}

A cannot-fix:
{
  "kind": "cannot-fix",
  "reason": "<one precise sentence explaining why act cannot be fixed without changing observe>"
}`,

  schema: ReviserOutput,

  gate: (output: ReviserOutput, input: ReviserInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    if (output.kind === 'change') {
      // A change must supply act.
      if (output.act === undefined || !output.act.trim()) {
        reasons.push('A change must supply a non-empty act.')
      }
      // A change must actually differ from the failed act.
      else if (output.act === input.failedAct) {
        reasons.push('The proposed act is identical to the failed act; nothing changed.')
      }
    } else {
      // cannot-fix must carry a reason.
      if (!output.reason.trim()) {
        reasons.push('A cannot-fix must give a reason why the act cannot be fixed.')
      }
    }

    return reasons
  }
}
