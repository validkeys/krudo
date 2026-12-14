import { Effect, Schema } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort, type Dictionary } from '../../src/index.js'
import {
  CriticOutput as CriticOutputSchema,
  critic,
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
  ...overrides
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a well-formed output passes the gate', () => {
  const reasons = critic.gate(goodOutput, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a kind outside the list is refused by the gate', () => {
  const output: CriticOutput = {
    ...goodOutput,
    missingClaims: [
      {
        ...goodOutput.missingClaims[0]!,
        kind: 'not-a-real-kind' as CriticOutput['missingClaims'][0]['kind']
      }
    ]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('kind')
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

it('a disguised unit test naming an unknown requirement is refused', () => {
  const output: CriticOutput = {
    ...goodOutput,
    unitTestsInDisguise: [
      {
        requirementNumber: 999,
        why: 'tests internal logic only'
      }
    ]
  }
  const reasons = critic.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('999')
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
