import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import { healer, renderHealerInput, type HealerInput, type HealerOutput } from '../../src/roles/healer.js'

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

/** A well-formed HealerInput. */
const makeInput = (overrides?: Partial<HealerInput>): HealerInput => ({
  claim: { name: 'A shopper can add an item to the cart', givens: ['a signed-in shopper'] },
  executor: { key: 'Web', handle: 'Web browser executor' },
  failure: 'Expected button to be visible but got timeout after 5000ms',
  currentAct: `yield* Effect.promise(() => page.getByRole('button', { name: 'Add to basket' }).click())`,
  observe: `yield* assert.text(page.getByRole('status'), 'Added to cart')`,
  ...overrides
})

/** A well-formed HealerChange output. */
const goodChange: HealerOutput = {
  kind: 'change',
  act: `yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())`,
  reason: 'The button label changed from "Add to basket" to "Add to cart"'
}

/** A well-formed HealerRefusal output. */
const goodRefusal: HealerOutput = {
  kind: 'refusal',
  newRequirement: 'A shopper can add an item to the cart using the new checkout flow',
  reason: 'The page no longer has an "Add to cart" button at all; the whole checkout flow changed',
  refusalKind: 'new-requirement'
}

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('the rendered input carries what the Healer must see: the failure, the act, and the observe', () => {
  const input = makeInput()
  const rendered = renderHealerInput(input)
  expect(rendered).toContain(input.failure)
  expect(rendered).toContain(input.currentAct)
  expect(rendered).toContain(input.observe)
  expect(rendered).toContain(input.claim.name)
  expect(rendered).toContain(input.claim.givens[0]!)
  expect(rendered).toContain(input.executor.key)
})

it('the rendered input carries the builder request when there is one', () => {
  const input = makeInput({ builderRequest: 'The button label changed' })
  expect(renderHealerInput(input)).toContain('The button label changed')
})

it('the rendered input includes the discovery DATA block when discovery is set', () => {
  const input = makeInput({
    discovery: {
      url: 'http://localhost:3000/cart',
      selectors: ['remove-prod-123', 'cart-subtotal'],
      roles: ['Remove', 'Update'],
      text: ['Your cart']
    }
  })
  const rendered = renderHealerInput(input)
  expect(rendered).toContain('remove-prod-123, cart-subtotal')
  expect(rendered).toContain('http://localhost:3000/cart')
  expect(rendered).toContain('live DOM')
})

it('the rendered input omits the discovery block when discovery is undefined', () => {
  const input = makeInput({ discovery: undefined })
  const rendered = renderHealerInput(input)
  expect(rendered).not.toContain('live DOM')
})

it('a change that is different from the old act passes the gate', () => {
  const reasons = healer.gate(goodChange, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a change whose act is the same as the old act is refused', () => {
  const input = makeInput()
  const unchanged: HealerOutput = {
    kind: 'change',
    act: input.currentAct,
    reason: 'nothing actually changed'
  }
  const reasons = healer.gate(unchanged, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/same|unchanged|identical/i)
})

it('a change whose act is empty is refused', () => {
  const empty: HealerOutput = {
    kind: 'change',
    act: '',
    reason: 'some reason'
  }
  const reasons = healer.gate(empty, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('a change whose act contains "observe" is refused', () => {
  const withObserve: HealerOutput = {
    kind: 'change',
    act: `const observe = yield* assert.text(page.getByRole('status'), 'Added to cart')`,
    reason: 'some reason'
  }
  const reasons = healer.gate(withObserve, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/observe/i)
})

it('a refusal with no newRequirement is refused by the gate', () => {
  const noReq: HealerOutput = {
    kind: 'refusal',
    newRequirement: '',
    reason: 'some reason'
  }
  const reasons = healer.gate(noReq, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('a refusal with no reason is refused by the gate', () => {
  const noReason: HealerOutput = {
    kind: 'refusal',
    newRequirement: 'Some new requirement',
    reason: ''
  }
  const reasons = healer.gate(noReason, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it.effect('the Schema refuses an output that is neither a change nor a refusal', () =>
  Effect.gen(function* () {
    const bad = { kind: 'unknown', act: 'something' }
    const port = makePort([bad])
    const proposal = yield* runRole(healer, makeInput(), healer.instructions, port, { attempts: 1 })
    expect(proposal.status).toBe('refused')
    expect(proposal.reasons.length).toBeGreaterThan(0)
  })
)

// ---------------------------------------------------------------------------
// runRole tests
// ---------------------------------------------------------------------------

it.effect('runRole with a scripted port proposes on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodChange])
    const proposal = yield* runRole(healer, makeInput(), healer.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
    expect((proposal.output as any)?.kind).toBe('change')
  })
)

it.effect('runRole with a scripted refusal proposes the refusal on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodRefusal])
    const proposal = yield* runRole(healer, makeInput(), healer.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect((proposal.output as any)?.kind).toBe('refusal')
  })
)
