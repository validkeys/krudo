import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort, type Dictionary } from '../../src/index.js'
import { analyst, type AnalystInput, type AnalystOutput } from '../../src/roles/analyst.js'

// ---------------------------------------------------------------------------
// Test infrastructure: a scripted port and a minimal dictionary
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

/** A minimal dictionary with one feature and one claim. */
const makeDictionary = (features: Dictionary['features'] = []): Dictionary => ({
  package: '@test/pkg',
  features
})

/** A well-formed AnalystOutput. */
const goodOutput: AnalystOutput = {
  requirements: [
    {
      name: 'A shopper can remove an item from the cart',
      outcome: 'The item is no longer in the cart',
      givens: ['a signed-in shopper', 'an item in the cart'],
      placement: {
        feature: 'Shopping cart',
        existing: false,
        reason: 'The shopping cart feature does not yet exist in the codebase'
      },
      behaviour: 'new',
      covers: []
    }
  ],
  openQuestions: [],
  overlapping: []
}

/** A minimal AnalystInput with no existing features. */
const makeInput = (overrides?: Partial<AnalystInput>): AnalystInput => ({
  dictionary: makeDictionary(),
  existingGivens: [],
  codeDigest: '',
  rounds: [],
  ...overrides
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a placement said to exist in a feature not in the dictionary is refused with a reason naming the feature', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        placement: {
          feature: 'Missing Feature',
          existing: true,
          reason: 'claimed to exist'
        }
      }
    ]
  }
  const reasons = analyst.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('Missing Feature')
})

it('the refusal for a feature said to exist names the features the dictionary lists, so the retry can copy one', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        placement: {
          feature: 'Cart',
          existing: true,
          reason: 'claimed to exist'
        }
      }
    ]
  }
  const input = makeInput({
    dictionary: makeDictionary([{ id: 'shopping-cart', name: 'Shopping cart', claims: [] }])
  })
  const reasons = analyst.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('The features the dictionary lists: Shopping cart.')
})

it('with an empty dictionary, the refusal says the dictionary lists no features', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        placement: {
          feature: 'Cart',
          existing: true,
          reason: 'claimed to exist'
        }
      }
    ]
  }
  const reasons = analyst.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('The dictionary lists no features.')
})

it('a new placement with no reason is refused', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        placement: {
          feature: 'New Feature',
          existing: false,
          reason: ''
        }
      }
    ]
  }
  const reasons = analyst.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('new placement')
})

it('a covers list with an unknown claim is refused', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        covers: ['unknown-claim-id']
      }
    ]
  }
  const reasons = analyst.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('unknown-claim-id')
})

it('an empty question text is refused', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    openQuestions: [{ id: 'q1', text: '', why: 'just testing' }]
  }
  const reasons = analyst.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('q1')
})

it('two requirements with the same name are refused', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [goodOutput.requirements[0]!, goodOutput.requirements[0]!]
  }
  const reasons = analyst.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain(goodOutput.requirements[0]!.name)
})

it('a feature the dictionary lists, said to be new, is refused: the Author would add a second one', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        placement: { feature: 'Shopping cart', existing: false, reason: 'A new capability' }
      }
    ]
  }
  const input = makeInput({
    dictionary: makeDictionary([{ id: 'shopping-cart', name: 'Shopping cart', claims: [] }])
  })
  const reasons = analyst.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('which the dictionary lists')
})

it('a feature the dictionary lists, said to exist, passes', () => {
  const output: AnalystOutput = {
    ...goodOutput,
    requirements: [
      {
        ...goodOutput.requirements[0]!,
        placement: { feature: 'Shopping cart', existing: true, reason: 'The dictionary lists it' }
      }
    ]
  }
  const input = makeInput({
    dictionary: makeDictionary([{ id: 'shopping-cart', name: 'Shopping cart', claims: [] }])
  })
  expect(analyst.gate(output, input)).toEqual([])
})

// ---------------------------------------------------------------------------
// Schema and runRole tests (use effects)
// ---------------------------------------------------------------------------

it.effect('a well-formed output passes the gate', () =>
  Effect.gen(function* () {
    const port = makePort([goodOutput])
    const proposal = yield* runRole(analyst, makeInput(), analyst.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
  })
)

it.effect('the Schema refuses a behaviour that is neither existing nor new', () =>
  Effect.gen(function* () {
    // A port returning an invalid behaviour; the schema decode should fail.
    const badOutput = {
      ...goodOutput,
      requirements: [
        {
          ...goodOutput.requirements[0]!,
          behaviour: 'unknown-behaviour'
        }
      ]
    }
    const port = makePort([badOutput])
    // With only one answer, after one failed decode the port returns nothing.
    // We use MAX_ATTEMPTS=1 to make it fast.
    const proposal = yield* runRole(analyst, makeInput(), analyst.instructions, port, { attempts: 1 })
    expect(proposal.status).toBe('refused')
    expect(proposal.reasons.length).toBeGreaterThan(0)
  })
)

it.effect('runRole with a scripted port proposes on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodOutput])
    const proposal = yield* runRole(analyst, makeInput(), analyst.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.requirements).toHaveLength(1)
    expect(proposal.output?.requirements[0]?.name).toBe('A shopper can remove an item from the cart')
  })
)
