import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// HealerInput
// ---------------------------------------------------------------------------

/**
 * What the Healer is given.
 *
 * The Healer reads the failing test's claim, the executor that failed, the
 * failure message the runner reported, the current act text, the observe it
 * must leave unchanged, and the builder's request when there is one.
 */
export interface HealerInput {
  /** The claim being healed: its name and the names of its givens. */
  readonly claim: { readonly name: string; readonly givens: ReadonlyArray<string> }
  /** The executor whose test failed: its key and the text of its handle. */
  readonly executor: { readonly key: string; readonly handle: string }
  /** The failure message the runner reported, kept to its first five lines. */
  readonly failure: string
  /** The current text of act, as it appears in the claim file. */
  readonly currentAct: string
  /**
   * The observe text, as it appears in the claim file.
   * The Healer must leave it byte for byte as it is.
   */
  readonly observe: string
  /**
   * The source text of each given the claim declares, keyed by identifier name.
   * Lets the Healer see what each given actually sets up — for example whether
   * it creates a user and product without adding to the cart — so it can decide
   * whether act should compensate (by calling addItem first) rather than
   * treating the gap as a promise change.
   */
  readonly givenSources?: ReadonlyMap<string, string> | undefined
  /**
   * The builder's optional request: a sentence saying what changed in the
   * code or the product to cause this failure.
   */
  readonly builderRequest?: string | undefined
  /**
   * Live DOM evidence from the app at the time of healing.
   * Provided when the failing boundary is 'browser' and discovery succeeds.
   */
  readonly discovery?:
    | {
        readonly url: string
        readonly selectors: ReadonlyArray<string>
        readonly roles: ReadonlyArray<string>
        readonly text: ReadonlyArray<string>
      }
    | undefined
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/**
 * A proposed change to act.
 *
 * The Healer returns this when act can be fixed without changing the promise.
 */
export const HealerChange = Schema.Struct({
  kind: Schema.Literal('change'),
  /** The new act text, replacing the old one in the claim file. */
  act: Schema.String,
  /** Why this change makes the test pass. */
  reason: Schema.NonEmptyString
})
export type HealerChange = typeof HealerChange.Type

/**
 * A refusal: the fix requires a product decision before act can be written.
 *
 * The Healer returns this when it cannot write act without knowing something
 * only the product owner can decide. It carries a `refusalKind` that
 * distinguishes two fundamentally different situations:
 *
 * - `'confirmation'`: observe is already correct; the question is purely about
 *   how act reaches the agreed outcome (e.g. "should act add the item via the
 *   product page or directly via API?"). No new claim is needed. Once the user
 *   answers, heal can run immediately against the still-frozen brief.
 *
 * - `'new-requirement'`: the answer would add observable behaviour that is not
 *   in the frozen observe (e.g. "should the cart page show a running total?").
 *   A new claim is needed; the full generate → agree tests cycle must run.
 */
export const HealerRefusal = Schema.Struct({
  kind: Schema.Literal('refusal'),
  /**
   * Whether this is an implementation confirmation or a genuine new
   * requirement.
   *
   * - `'confirmation'`: observe is already correct; the question is about how
   *   act reaches the outcome, not about what the outcome should be. Approving
   *   it leaves the brief frozen and heal runs immediately.
   * - `'new-requirement'`: the answer adds observable behaviour not currently
   *   in observe. Approving it triggers a new generate → freeze cycle.
   */
  refusalKind: Schema.Union([Schema.Literal('confirmation'), Schema.Literal('new-requirement')]),
  /**
   * The open question for the product owner, in plain English.
   * No code, no test mechanics. One or two sentences a non-technical person
   * can read and answer. Example: "Should anonymous shoppers see the Remove
   * button (and be redirected to sign in when they click it), or should the
   * button only appear when the shopper is already signed in?"
   */
  newRequirement: Schema.String,
  /**
   * A brief technical note for the builder explaining why act cannot be fixed.
   * One sentence. Not shown to the product owner.
   */
  reason: Schema.String
})
export type HealerRefusal = typeof HealerRefusal.Type

/**
 * The full output the Healer returns: either a change to act or a refusal.
 *
 * One struct, not a union of the two: a structured-output endpoint requires
 * the root of the JSON schema to be an object, and a union becomes `anyOf`,
 * which the endpoint refuses before the model can answer. `kind` says which
 * shape the answer takes; `act` is set for a change and `newRequirement` for
 * a refusal. The gate refuses an answer whose shape does not fit its kind.
 */
export const HealerOutput = Schema.Struct({
  kind: Schema.Union([Schema.Literal('change'), Schema.Literal('refusal')]),
  /** The new act text, replacing the old one in the claim file. Set for a change. */
  act: Schema.optional(Schema.String),
  /** Why this change makes the test pass, or why the promise must change. */
  reason: Schema.NonEmptyString,
  /** The new requirement that this fix needs. Set for a refusal. */
  newRequirement: Schema.optional(Schema.String),
  /**
   * Whether this refusal is a confirmation (observe correct, question is about
   * how act gets there) or a new-requirement (answer adds observable behaviour).
   * Set for a refusal; absent for a change.
   */
  refusalKind: Schema.optional(Schema.Union([Schema.Literal('confirmation'), Schema.Literal('new-requirement')]))
})
export type HealerOutput = typeof HealerOutput.Type

// ---------------------------------------------------------------------------
// renderHealerInput
// ---------------------------------------------------------------------------

/**
 * Renders the Healer's input as text for the prompt.
 *
 * runRole sends the caller's base prompt to the model and uses the input only
 * for its gate, so the caller must render the input into the prompt itself.
 * The claim, the executor, what the run showed, the act as it is now, and the
 * observe are the data the Healer works on; the context already carries the
 * rules and the brief.
 */
export const renderHealerInput = (input: HealerInput): string => {
  const lines: Array<string> = [
    '<!-- DATA: the failing test -->',
    `Claim: ${input.claim.name}`,
    `Givens: ${input.claim.givens.length > 0 ? input.claim.givens.join(', ') : '(none)'}`,
    `Executor: ${input.executor.key}`,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: what the run showed -->',
    input.failure,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: act as it is now, the only thing that may change -->',
    input.currentAct,
    '<!-- /DATA -->',
    '',
    '<!-- DATA: observe, which must stay exactly as it is -->',
    input.observe,
    '<!-- /DATA -->'
  ]
  if (input.givenSources !== undefined && input.givenSources.size > 0) {
    lines.push(
      '',
      '<!-- DATA: given source bodies — what each given actually sets up -->',
      ...Array.from(input.givenSources.entries()).map(([name, src]) => `${name}: ${src}`),
      '<!-- /DATA -->'
    )
  }
  if (input.builderRequest !== undefined) {
    lines.push(
      '',
      '<!-- DATA: what changed in the product, as the builder said -->',
      input.builderRequest,
      '<!-- /DATA -->'
    )
  }
  if (input.discovery !== undefined) {
    const { url, selectors, roles, text } = input.discovery
    lines.push(
      '',
      '<!-- DATA: live DOM at the time of healing — use these selectors, do not invent others -->',
      `URL: ${url}`,
      `data-testid selectors found: ${selectors.length > 0 ? selectors.join(', ') : 'none'}`,
      `Button/link text found: ${roles.length > 0 ? roles.join(', ') : 'none'}`,
      `Headings found: ${text.length > 0 ? text.join(', ') : 'none'}`,
      '<!-- /DATA -->'
    )
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// healer — the Role
// ---------------------------------------------------------------------------

/**
 * The Healer role.
 *
 * Given a failing test, the Healer proposes either a change to act (the
 * mechanics) or a refusal (the fix needs the promise to change, and that
 * goes to the user). It never touches observe, the claim, its givens, or
 * its registrations.
 */
export const healer: Role<HealerInput, HealerOutput> = {
  name: 'healer',
  kind: 'routine',

  instructions: `You are the Healer for a software project using krudo.

A test is failing. The claim states a business promise. act drives the product
through its boundary; observe checks that the promise was kept.

Your job: propose what act must do now for the test to pass. Only act can change.
Never change observe, the claim name, its givens, or its registrations.

Rules:
- Change act only. The business promise (observe) stays exactly as it is.
- Never add a wait, a sleep or a retry to hide a failure. If the product is
  simply slow, that is a product defect, not a test defect.
- If the fix requires the promise to change — if observe itself must be
  rewritten to reflect a new intent — refuse and state the open question
  and the technical note. That goes to the user, who is the only one who
  can change the promise.
- A change that leaves act identical to the original is not a change.
- When a "live DOM" DATA block is present, use only the selectors listed
  there and do not invent others.

Understanding givens:
- Givens seed the test world. A given named "cart" that creates a user and
  product WITHOUT adding the item to the cart is intentional — it provides
  the raw ingredients for act to work with.
- If a given does not add an item to the cart, act may legitimately call
  addItem (or the equivalent) before proceeding. That is an act
  responsibility, not a promise change.
- Read the given source bodies carefully. If the given sets up a user and
  product but does not add the product to the cart, the fix is to add
  "yield* client.addItem(product.id, 1)" (or equivalent) at the start of
  act — not to refuse.
- Only refuse when observe itself must change, not when act needs to do
  more setup work before it can exercise the feature.

Respond with valid JSON matching one of these two shapes:

A change:
{
  "kind": "change",
  "act": "<the new act text>",
  "reason": "<why this makes the test pass>"
}

A refusal:
{
  "kind": "refusal",
  "refusalKind": "confirmation" | "new-requirement",
  "newRequirement": "<an open question for the product owner in plain English — no code, no test mechanics, no jargon. One or two sentences a non-technical person can read and decide. Focus on the product behaviour: what should the product do in this situation? Example: 'Should anonymous shoppers see the Remove button on the cart page (and be redirected to sign in when they click it), or should the button only appear for signed-in shoppers?'>",
  "reason": "<one technical sentence for the builder explaining why act cannot be fixed — keep it brief and mechanical>"
}

For refusalKind:
- Use "confirmation" when observe is already correct and your question is purely about
  HOW act reaches the agreed outcome (e.g. navigation path, setup order, which API
  call to use first). The product owner's answer lets you write act immediately — no
  new claim, no new observe. This is the common case when a given does not add an item
  and you need to know the right setup sequence.
- Use "new-requirement" when the product owner's answer would add OBSERVABLE BEHAVIOUR
  that is not currently in observe (e.g. a new field in the response, a new page
  element, a new error message). This requires a new claim and a full agree cycle.

When in doubt, ask yourself: "If the owner answers yes, do I need to change observe?"
If no — it is a confirmation. If yes — it is a new-requirement.`,

  schema: HealerOutput,

  gate: (output: HealerOutput, input: HealerInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    if (output.kind === 'change') {
      // A change must actually change act.
      if (output.act === undefined || !output.act.trim()) {
        reasons.push('The proposed act is empty.')
      } else if (output.act === input.currentAct) {
        reasons.push('The proposed act is identical to the original; nothing changed.')
      }

      // A change must not define an observe.
      // We check whether the act text introduces an observe variable/assignment,
      // or calls any observe-like function. The word "observe" appearing as a
      // declaration is the signal the instructions warn against.
      if (
        output.act !== undefined &&
        (/\bobserve\s*[=:(]/.test(output.act) || /\bconst\s+observe\b/.test(output.act))
      ) {
        reasons.push('The proposed act defines or references "observe". A change to act must not touch the observe.')
      }
    } else {
      // A refusal must name both a new requirement and a reason.
      if (output.newRequirement === undefined || !output.newRequirement.trim()) {
        reasons.push('A refusal must name the new requirement that the fix needs.')
      }
      if (!output.reason.trim()) {
        reasons.push('A refusal must give a reason why the promise must change.')
      }
      // A refusal must classify itself so the approval flow knows whether to
      // reset the brief state or leave it frozen.
      if (output.refusalKind === undefined) {
        reasons.push('A refusal must set refusalKind to "confirmation" or "new-requirement".')
      }
    }

    return reasons
  }
}
