import { Effect, Schema } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort, type Dictionary } from '../../src/index.js'
import {
  CriticOutput as CriticOutputSchema,
  critic,
  disguisedTestsInScope,
  kindOf,
  renderCriticInput,
  type CriticInput,
  type CriticOutput
} from '../../src/roles/critic.js'

// ---------------------------------------------------------------------------
// Test infrastructure: a scripted port and helpers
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

/** A minimal dictionary with one feature and its claims. */
const makeDictionary = (features: Dictionary['features'] = []): Dictionary => ({
  package: '@test/pkg',
  features
})

/** A well-formed CriticOutput. */
const goodOutput: CriticOutput = {
  missingClaims: [
    {
      sentence: 'A shopper cannot add more items than the stock allows',
      kind: 'limit-reached',
      feature: 'Shopping cart',
      why: 'The stock limit is a business rule that must be enforced'
    }
  ],
  unitTestsInDisguise: [],
  stubbedBoundaries: []
}

/** A minimal CriticInput with one requirement and one placement. */
const makeInput = (overrides?: Partial<CriticInput>): CriticInput => ({
  requirements: [
    {
      n: 1,
      name: 'A shopper can add an item to the cart',
      placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' }
    }
  ],
  dictionary: makeDictionary([
    {
      id: 'shopping-cart',
      name: 'Shopping cart',
      claims: [
        {
          id: 'shopping-cart.add-to-cart',
          name: 'A shopper can add an item to the cart',
          givens: [],
          boundaries: ['Api']
        }
      ]
    }
  ]),
  boundaries: ['Api'],
  proposals: [],
  ...overrides
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a well-formed output passes the gate', () => {
  const reasons = critic.gate(goodOutput, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a gap in a feature nobody mentioned is refused with its name', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        sentence: 'Some gap',
        kind: 'other',
        feature: 'Unknown Feature That Nobody Mentioned',
        why: 'Some reason'
      }
    ]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('Unknown Feature That Nobody Mentioned')
})

it('a gap in a feature the product does not have passes when it says the feature is new', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        sentence: 'A shopper can keep a product for another day',
        kind: 'other',
        feature: 'Wishlist',
        why: 'No feature lets a shopper set a product aside: the wishlist',
        newFeature: true
      }
    ]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a gap that calls a feature new, when the dictionary has it, is refused', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [{ ...goodOutput.missingClaims[0]!, newFeature: true }]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('new')
})

it('a duplicate sentence is refused', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [goodOutput.missingClaims[0]!, goodOutput.missingClaims[0]!]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('sentence')
})

it('a gap that names one of the boundaries is refused, with the word named', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        ...goodOutput.missingClaims[0]!,
        sentence: 'The Api returns a specific error code when the item is not in the cart'
      }
    ]
  }
  const reasons = critic.gate(output, makeInput({ boundaries: ['App', 'Api', 'Web'] }))
  expect(reasons.join(' ')).toContain('"api"')
  expect(reasons.join(' ')).toContain('one business situation')
})

it('a gap that says an infrastructure word is refused, even when it names no boundary of the project', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        ...goodOutput.missingClaims[0]!,
        sentence: 'The browser shows an error toast using the message from the response body'
      }
    ]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('"browser"')
  // no change needed here
})

it('a business sentence that says no boundary word passes', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        ...goodOutput.missingClaims[0]!,
        sentence: 'A shopper cannot remove an item that is not in their cart'
      }
    ]
  }
  expect(critic.gate(output, makeInput({ boundaries: ['App', 'Api', 'Web'] }))).toEqual([])
})

it('a disguised unit test naming no requirement in scope does not lose the gaps: the gate accepts, and it is dropped', () => {
  const inScope = { requirementNumber: 1, why: 'tests internal logic' }
  const output: CriticOutput = {
    ...goodOutput,
    unitTestsInDisguise: [
      inScope,
      { requirementNumber: 999, why: 'names nothing' },
      { requirementNumber: NaN, why: 'a model filled this in' }
    ]
  }
  const input = makeInput()
  expect(critic.gate(output, input)).toEqual([])
  expect(disguisedTestsInScope(output, input)).toEqual([inScope])
})

it('an empty sentence is refused', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        ...goodOutput.missingClaims[0]!,
        sentence: ''
      }
    ]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

// ---------------------------------------------------------------------------
// Schema and runRole tests (use effects)
// ---------------------------------------------------------------------------

it.effect('runRole with a scripted port proposes on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodOutput])
    const proposal = yield* runRole(critic, makeInput(), critic.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
    expect(proposal.output?.missingClaims).toHaveLength(1)
    expect(proposal.output?.missingClaims[0]?.sentence).toBe('A shopper cannot add more items than the stock allows')
  })
)

it.effect('runRole keeps newFeature on a gap the model marked as a feature the product lacks', () =>
  Effect.gen(function* () {
    const output: CriticOutput = {
      ...goodOutput,
      missingClaims: [
        {
          sentence: 'A shopper can keep a product for another day',
          kind: 'other',
          feature: 'Wishlist',
          why: 'No feature lets a shopper set a product aside: the wishlist',
          newFeature: true
        }
      ]
    }
    const proposal = yield* runRole(critic, makeInput(), critic.instructions, makePort([output]))
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.missingClaims[0]?.newFeature).toBe(true)
  })
)

it('a requirement number written as a string decodes as the number', () => {
  const decoded = Schema.decodeUnknownSync(CriticOutputSchema)({
    ...goodOutput,
    missingClaims: [],
    unitTestsInDisguise: [{ requirementNumber: '2', why: 'It checks the query, not the outcome' }]
  })
  expect(decoded.unitTestsInDisguise[0]?.requirementNumber).toBe(2)
})

it('renderCriticInput numbers the requirements in scope and names the boundaries', () => {
  const text = renderCriticInput(makeInput())
  expect(text).toContain(
    '<!-- DATA: requirements in scope -->\n1. A shopper can add an item to the cart (feature: Shopping cart, a new feature)\n<!-- /DATA -->'
  )
  expect(text).toContain('<!-- DATA: boundaries -->')
})

it('renderCriticInput says so when nothing is in scope', () => {
  const text = renderCriticInput({ ...makeInput(), requirements: [], boundaries: [] })
  expect(text).toContain('(none)\n<!-- /DATA -->')
  expect(text).toContain('<!-- DATA: boundaries -->\n(none)\n<!-- /DATA -->')
})

it('renderCriticInput lists the recorded proposals with their status', () => {
  const text = renderCriticInput({
    ...makeInput(),
    proposals: [
      { n: 1, sentence: 'An older gap', status: 'pending' },
      { n: 2, sentence: 'A settled gap', status: 'passed-over' }
    ]
  })
  expect(text).toContain('<!-- DATA: gap proposals already recorded -->')
  expect(text).toContain('1. [pending] An older gap')
  expect(text).toContain('2. [passed-over] A settled gap')
})

it('renderCriticInput says none when no proposal is recorded', () => {
  const text = renderCriticInput(makeInput())
  expect(text).toContain('<!-- DATA: gap proposals already recorded -->\n(none)\n<!-- /DATA -->')
})

it('a kind outside the eight reads as other, so an invented category does not cost the gaps', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      { ...goodOutput.missingClaims[0]!, kind: 'unauthorised' },
      { ...goodOutput.missingClaims[0]!, sentence: 'A shopper can keep a product for another day' }
    ]
  }
  // The schema takes any word and the gate does not refuse it; kindOf files it.
  expect(critic.gate(output, makeInput())).toEqual([])
  expect(kindOf('unauthorised')).toBe('other')
  expect(kindOf('limit-reached')).toBe('limit-reached')
})
