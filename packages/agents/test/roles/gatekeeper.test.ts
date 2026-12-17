import { expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runRole, type ModelPort } from '../../src/index.js'
import {
  GatekeeperOutput as GatekeeperOutputSchema,
  gatekeeper,
  renderGatekeeperInput,
  rulingOf,
  type GatekeeperInput,
  type GatekeeperOutput
} from '../../src/roles/gatekeeper.js'

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

/** A scripted port that answers from a list in order. */
const makePort = (answers: Array<unknown>): ModelPort => {
  let index = 0
  return {
    ask: () =>
      Effect.sync(() => {
        const answer = answers[index++]
        if (answer instanceof Error) throw answer
        return answer
      })
  }
}

/** A minimal GatekeeperInput with two gaps, two requirements, and one Q&A round. */
const makeInput = (overrides?: Partial<GatekeeperInput>): GatekeeperInput => ({
  gaps: [
    {
      n: 1,
      sentence: 'A shopper cannot remove a product that is not in their cart',
      kind: 'invalid-input',
      feature: 'Shopping cart',
      why: 'Removal of an absent product must be rejected cleanly'
    },
    {
      n: 2,
      sentence: 'A shopper who removes all items sees an empty cart',
      kind: 'empty-state',
      feature: 'Shopping cart',
      why: 'The empty-cart state must be shown correctly'
    }
  ],
  requirements: [
    { n: 1, name: 'A shopper can remove an item from their cart via the API' },
    { n: 2, name: 'A shopper must be signed in to remove an item' }
  ],
  rounds: [
    {
      question: 'What should happen when a shopper tries to remove an item that is not in their cart?',
      answer: 'Return a not-found error when the item is not in the cart.'
    }
  ],
  ...overrides
})

const approveAll: GatekeeperOutput = {
  rulings: [
    { n: 1, ruling: 'auto', reason: 'The Q&A history explicitly settled this error behaviour.' },
    { n: 2, ruling: 'auto', reason: 'Follows directly from agreed remove requirements.' }
  ]
}

const reviewAll: GatekeeperOutput = {
  rulings: [
    { n: 1, ruling: 'needs-review', reason: 'Ambiguous edge case.' },
    { n: 2, ruling: 'needs-review', reason: 'Introduces new scope.' }
  ]
}

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a ruling for every gap passes the gate', () => {
  expect(gatekeeper.gate(approveAll, makeInput())).toEqual([])
})

it('a missing ruling is refused', () => {
  const output: GatekeeperOutput = { rulings: [{ n: 1, ruling: 'auto', reason: 'settled' }] }
  const reasons = gatekeeper.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('No ruling for gap 2')
})

it('two rulings for one gap are refused', () => {
  const output: GatekeeperOutput = {
    rulings: [
      { n: 1, ruling: 'auto', reason: 'settled' },
      { n: 1, ruling: 'needs-review', reason: 'duplicate' },
      { n: 2, ruling: 'auto', reason: 'ok' }
    ]
  }
  const reasons = gatekeeper.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('Two rulings name gap 1')
})

it('a ruling for a gap that does not exist is refused', () => {
  const output: GatekeeperOutput = {
    rulings: [
      { n: 1, ruling: 'auto', reason: 'ok' },
      { n: 2, ruling: 'auto', reason: 'ok' },
      { n: 9, ruling: 'auto', reason: 'phantom' }
    ]
  }
  const reasons = gatekeeper.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('not among the gaps to rule on')
})

it('all rulings need-review passes the gate', () => {
  expect(gatekeeper.gate(reviewAll, makeInput())).toEqual([])
})

it('a number written as a string decodes as the number', () => {
  const decoded = Schema.decodeUnknownSync(GatekeeperOutputSchema)({
    rulings: [
      { n: '1', ruling: 'auto', reason: 'ok' },
      { n: '2', ruling: 'auto', reason: 'ok' }
    ]
  })
  expect(gatekeeper.gate(decoded, makeInput())).toEqual([])
  expect(decoded.rulings[0]!.n).toBe(1)
})

// ---------------------------------------------------------------------------
// rulingOf
// ---------------------------------------------------------------------------

it('rulingOf reads "auto" as auto', () => {
  expect(rulingOf('auto')).toBe('auto')
})

it('rulingOf reads "needs-review" as needs-review', () => {
  expect(rulingOf('needs-review')).toBe('needs-review')
})

it('rulingOf trims and lowercases "  Auto  " as auto', () => {
  expect(rulingOf('  Auto  ')).toBe('auto')
})

it('rulingOf reads an unknown word as needs-review — the safe default', () => {
  expect(rulingOf('maybe')).toBe('needs-review')
})

it('rulingOf reads empty string as needs-review', () => {
  expect(rulingOf('')).toBe('needs-review')
})

// ---------------------------------------------------------------------------
// renderGatekeeperInput
// ---------------------------------------------------------------------------

it('renderGatekeeperInput includes requirements, rounds, and gaps', () => {
  const text = renderGatekeeperInput(makeInput())
  // Requirements
  expect(text).toContain('1. A shopper can remove an item from their cart via the API')
  expect(text).toContain('2. A shopper must be signed in to remove an item')
  // Q&A round
  expect(text).toContain('Q: What should happen when a shopper tries to remove an item that is not in their cart?')
  expect(text).toContain('A: Return a not-found error when the item is not in the cart.')
  // Gaps
  expect(text).toContain('1. [invalid-input] A shopper cannot remove a product that is not in their cart')
  expect(text).toContain('2. [empty-state] A shopper who removes all items sees an empty cart')
})

it('renderGatekeeperInput says none when lists are empty', () => {
  const text = renderGatekeeperInput({ ...makeInput(), requirements: [], rounds: [], gaps: [] })
  expect(text).toContain('<!-- DATA: agreed requirements -->\n(none)\n<!-- /DATA -->')
  expect(text).toContain('<!-- DATA: brief Q&A history -->\n(none)\n<!-- /DATA -->')
  expect(text).toContain('<!-- DATA: gap proposals to rule on -->\n(none)\n<!-- /DATA -->')
})

it('renderGatekeeperInput includes why for each gap', () => {
  const text = renderGatekeeperInput(makeInput())
  expect(text).toContain('Why: Removal of an absent product must be rejected cleanly')
})

// ---------------------------------------------------------------------------
// runRole (scripted port)
// ---------------------------------------------------------------------------

it('runRole with a scripted port proposes a ruling for every gap', async () => {
  const proposal = await runRole(gatekeeper, makeInput(), gatekeeper.instructions, makePort([approveAll])).pipe(
    Effect.runPromise
  )
  expect(proposal.status).toBe('proposed')
  expect(proposal.output?.rulings).toHaveLength(2)
})

it('runRole retries when the gate refuses and succeeds on the second answer', async () => {
  // First answer is missing a ruling; second answer is valid.
  const badAnswer: GatekeeperOutput = { rulings: [{ n: 1, ruling: 'auto', reason: 'ok' }] }
  const proposal = await runRole(
    gatekeeper,
    makeInput(),
    gatekeeper.instructions,
    makePort([badAnswer, approveAll])
  ).pipe(Effect.runPromise)
  expect(proposal.status).toBe('proposed')
  expect(proposal.attempts).toBe(2)
})
