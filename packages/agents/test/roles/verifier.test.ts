import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import {
  verifier,
  renderVerifierInput,
  type VerifierInput,
  type VerifierOutput
} from '../../src/roles/verifier.js'

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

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

const existingClaims = [
  {
    id: 'shopping-cart.a-shopper-can-add-an-item',
    code: 'CART-R.add-to-cart',
    name: 'A shopper can add an item to their cart',
    outcome: 'fulfilled',
    givens: ['shopper'],
    boundaries: ['domain', 'api', 'browser']
  },
  {
    id: 'shopping-cart.a-shopper-cannot-add-an-out-of-stock-item',
    code: 'CART-R.cannot-add-out-of-stock',
    name: 'A shopper cannot add an out-of-stock item',
    outcome: 'constrained',
    givens: ['shopper'],
    boundaries: ['domain', 'api']
  }
]

const makeInput = (overrides?: Partial<VerifierInput>): VerifierInput => ({
  feature: 'Shopping cart',
  requirements: [
    {
      name: 'A shopper can place an item in their shopping cart',
      outcome: 'The item appears in the cart',
      covers: ['CART-R.add-to-cart']
    }
  ],
  existingClaims,
  briefText: 'Let a shopper add items to their cart.',
  ...overrides
})

// ---------------------------------------------------------------------------
// renderVerifierInput
// ---------------------------------------------------------------------------

it('the rendered input carries the brief text, feature name, existing claims, and requirements', () => {
  const input = makeInput()
  const rendered = renderVerifierInput(input)
  expect(rendered).toContain(input.briefText)
  expect(rendered).toContain(input.feature)
  expect(rendered).toContain('CART-R.add-to-cart')
  expect(rendered).toContain('A shopper can add an item to their cart')
  expect(rendered).toContain('A shopper can place an item in their shopping cart')
})

it('the rendered input shows the overlap hint from covers', () => {
  const rendered = renderVerifierInput(makeInput())
  expect(rendered).toContain('CART-R.add-to-cart')
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a covered finding with matching claims passes the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'covered',
        matchingClaims: ['CART-R.add-to-cart'],
        reason: 'CART-R.add-to-cart already covers adding items to the cart at all three boundaries.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a partial finding with matching claims passes the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'partial',
        matchingClaims: ['CART-R.add-to-cart'],
        reason: 'The existing claim covers domain and api but not browser.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons).toHaveLength(0)
})

it('an unrelated finding with no matching claims passes the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'unrelated',
        matchingClaims: [],
        reason: 'The brief is about a wishlist, not the cart.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a covered finding with no matching claims is refused by the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'covered',
        matchingClaims: [],
        reason: 'Some reason.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/no matching claims/i)
})

it('a partial finding with no matching claims is refused by the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'partial',
        matchingClaims: [],
        reason: 'Some reason.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('an unrelated finding with matching claims is refused by the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'unrelated',
        matchingClaims: ['CART-R.add-to-cart'],
        reason: 'Some reason.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/partial|covered/i)
})

it('a finding referencing a claim not in existingClaims is refused by the gate', () => {
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'A shopper can place an item in their shopping cart',
        verdict: 'covered',
        matchingClaims: ['CART-R.nonexistent'],
        reason: 'Some reason.'
      }
    ]
  }
  const reasons = verifier.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('CART-R.nonexistent')
})

it('a missing finding for a requirement is refused by the gate', () => {
  const input = makeInput({
    requirements: [
      { name: 'Req A', outcome: 'outcome A', covers: ['CART-R.add-to-cart'] },
      { name: 'Req B', outcome: 'outcome B', covers: ['CART-R.add-to-cart'] }
    ]
  })
  const output: VerifierOutput = {
    findings: [
      {
        requirementName: 'Req A',
        verdict: 'covered',
        matchingClaims: ['CART-R.add-to-cart'],
        reason: 'Already done.'
      }
      // Req B is missing
    ]
  }
  const reasons = verifier.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('Req B')
})

// ---------------------------------------------------------------------------
// runRole tests
// ---------------------------------------------------------------------------

it.effect('runRole proposes a covered verdict on the first answer', () =>
  Effect.gen(function* () {
    const covered: VerifierOutput = {
      findings: [
        {
          requirementName: 'A shopper can place an item in their shopping cart',
          verdict: 'covered',
          matchingClaims: ['CART-R.add-to-cart'],
          reason: 'CART-R.add-to-cart already covers this fully.'
        }
      ]
    }
    const input = makeInput()
    const port = makePort([covered])
    const proposal = yield* runRole(verifier, input, renderVerifierInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.findings[0]?.verdict).toBe('covered')
  })
)

it.effect('runRole proposes a partial verdict on the first answer', () =>
  Effect.gen(function* () {
    const partial: VerifierOutput = {
      findings: [
        {
          requirementName: 'A shopper can place an item in their shopping cart',
          verdict: 'partial',
          matchingClaims: ['CART-R.add-to-cart'],
          reason: 'Existing claim covers domain/api but not browser.'
        }
      ]
    }
    const input = makeInput()
    const port = makePort([partial])
    const proposal = yield* runRole(verifier, input, renderVerifierInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.findings[0]?.verdict).toBe('partial')
  })
)

it.effect('runRole proposes an unrelated verdict when the overlap is coincidental', () =>
  Effect.gen(function* () {
    const unrelated: VerifierOutput = {
      findings: [
        {
          requirementName: 'A shopper can place an item in their shopping cart',
          verdict: 'unrelated',
          matchingClaims: [],
          reason: 'The brief is about a wishlist, not the cart.'
        }
      ]
    }
    const input = makeInput()
    const port = makePort([unrelated])
    const proposal = yield* runRole(verifier, input, renderVerifierInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.findings[0]?.verdict).toBe('unrelated')
  })
)

it.effect('runRole handles multiple requirements in one call', () =>
  Effect.gen(function* () {
    const multi: VerifierOutput = {
      findings: [
        {
          requirementName: 'A shopper can place an item in their shopping cart',
          verdict: 'covered',
          matchingClaims: ['CART-R.add-to-cart'],
          reason: 'Already fully covered.'
        },
        {
          requirementName: 'A shopper cannot add an out-of-stock item to their cart',
          verdict: 'covered',
          matchingClaims: ['CART-R.cannot-add-out-of-stock'],
          reason: 'Already fully covered.'
        }
      ]
    }
    const input = makeInput({
      requirements: [
        {
          name: 'A shopper can place an item in their shopping cart',
          outcome: 'Item appears in cart',
          covers: ['CART-R.add-to-cart']
        },
        {
          name: 'A shopper cannot add an out-of-stock item to their cart',
          outcome: 'Request is rejected',
          covers: ['CART-R.cannot-add-out-of-stock']
        }
      ]
    })
    const port = makePort([multi])
    const proposal = yield* runRole(verifier, input, renderVerifierInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.findings).toHaveLength(2)
  })
)

it.effect('the Schema refuses an output with an unknown verdict', () =>
  Effect.gen(function* () {
    const bad = {
      findings: [
        {
          requirementName: 'A shopper can place an item',
          verdict: 'unknown',
          matchingClaims: [],
          reason: 'Some reason.'
        }
      ]
    }
    const input = makeInput()
    const port = makePort([bad])
    const proposal = yield* runRole(verifier, input, renderVerifierInput(input), port, { attempts: 1 })
    expect(proposal.status).toBe('refused')
  })
)
