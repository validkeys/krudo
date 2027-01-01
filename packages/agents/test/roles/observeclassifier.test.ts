import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import {
  observeClassifier,
  renderObserveClassifierInput,
  type ObserveClassifierInput,
  type ObserveClassifierOutput
} from '../../src/roles/observeclassifier.js'

// ---------------------------------------------------------------------------
// Test infrastructure: a scripted port and a minimal input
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

/** A well-formed ObserveClassifierInput: a loose check replaced by a strict one. */
const makeInput = (overrides?: Partial<ObserveClassifierInput>): ObserveClassifierInput => ({
  before: `yield* assert.ok(result.items.length > 0)`,
  after: `yield* assert.deepEqual(result.items, [{ id: 'p1', qty: 2 }])`,
  claimName: 'A shopper can add an item to the cart',
  givenNames: ['a signed-in shopper', 'a product in the catalog'],
  executorHandle: 'HTTP API executor',
  boundary: 'Api',
  ...overrides
})

/** A well-formed strengthened verdict: the reason names the assertion mechanism. */
const strengthened: ObserveClassifierOutput = {
  verdict: 'strengthened',
  reason: 'assert.equal now checks exitCode where the old observe called a non-existent method'
}

/** A well-formed weakened verdict: the expected value changed. */
const weakened: ObserveClassifierOutput = {
  verdict: 'weakened',
  reason: 'assert.equal now expects { ok: true } where the old observe expected { ok: true, total: 2 }'
}

// ---------------------------------------------------------------------------
// Render tests
// ---------------------------------------------------------------------------

it('the rendered input carries what the classifier must see: before, after, claim, boundary, handle', () => {
  const input = makeInput()
  const rendered = renderObserveClassifierInput(input)
  expect(rendered).toContain(input.before)
  expect(rendered).toContain(input.after)
  expect(rendered).toContain(input.claimName)
  expect(rendered).toContain(input.boundary)
  expect(rendered).toContain(input.executorHandle)
  expect(rendered).toContain(input.givenNames[0]!)
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a strengthened verdict whose reason names a mechanism passes the gate', () => {
  const reasons = observeClassifier.gate(strengthened, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a weakened verdict with a reason naming the changed value passes the gate', () => {
  const reasons = observeClassifier.gate(weakened, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a strengthened verdict with a vague reason is refused, naming the missing mechanism', () => {
  const vague: ObserveClassifierOutput = { verdict: 'strengthened', reason: 'looks better to me' }
  const reasons = observeClassifier.gate(vague, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/mechanism/i)
})

it('an empty reason is refused for every verdict', () => {
  for (const verdict of ['strengthened', 'weakened', 'ambiguous'] as const) {
    const blank: ObserveClassifierOutput = { verdict, reason: '   ' }
    const reasons = observeClassifier.gate(blank, makeInput())
    expect(reasons.length, `verdict ${verdict}`).toBeGreaterThan(0)
  }
})

// ---------------------------------------------------------------------------
// runRole tests
// ---------------------------------------------------------------------------

it.effect('runRole with a scripted port proposes the good answer on the first ask', () =>
  Effect.gen(function* () {
    const port = makePort([strengthened])
    const proposal = yield* runRole(observeClassifier, makeInput(), observeClassifier.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
    expect((proposal.output as ObserveClassifierOutput | undefined)?.verdict).toBe('strengthened')
  })
)

it.effect('runRole retries an invalid verdict string and refuses with cause answer when the attempts run out', () =>
  Effect.gen(function* () {
    const bad = { verdict: 'better', reason: 'the check got tighter' }
    const port = makePort([bad, bad])
    const proposal = yield* runRole(observeClassifier, makeInput(), observeClassifier.instructions, port, {
      attempts: 2
    })
    expect(proposal.status).toBe('refused')
    expect(proposal.cause).toBe('answer')
    expect(proposal.attempts).toBe(2)
  })
)
