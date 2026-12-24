import { expect, it } from '@effect/vitest'
import {
  explainer,
  renderExplainerInput,
  type ExplainerInput,
  type ExplainerOutput
} from '../../src/roles/explainer.js'

// ---------------------------------------------------------------------------
// A question about a passage of the change, and an answer with citations
// ---------------------------------------------------------------------------

const input: ExplainerInput = {
  target: 'branch:feat/save',
  question: 'Does Save reject an empty key?',
  quote: { path: 'internal/domain/order.go', from: 10, to: 15, text: 'func Save(key string) error {\n\treturn nil\n}' },
  files: [
    { path: 'internal/domain/order.go', status: 'M', lines: 40, diff: '@@ -10,2 +10,6 @@\n+func Save' },
    { path: 'internal/domain/order_test.go', status: 'A', lines: 12, diff: '@@ -0,0 +1,12 @@\n+package domain' }
  ],
  contract: {
    design: {
      goal: 'Let the domain save an order',
      summary: 'The domain saves through a port.',
      interfaces: [{ name: 'Save', signature: 'Save(key string): Promise<void>', path: 'internal/domain/order.go' }]
    },
    brief: { text: 'Save an order', requirements: ['A shopper can save an order for later'] }
  }
}

const good: ExplainerOutput = {
  relation: 'conflicts',
  answer: 'No: `Save` returns nil for every key, and the contract says it saves.',
  citations: [
    { path: 'internal/domain/order.go', line: 11 },
    { path: 'internal/domain/order_test.go', line: 4 }
  ]
}

/** A deep copy of the good answer, changed as asked. */
const answer = (change: Partial<ExplainerOutput>): ExplainerOutput => ({
  ...(JSON.parse(JSON.stringify(good)) as ExplainerOutput),
  ...change
})

// ---------------------------------------------------------------------------
// C8: the Explainer's gate (pure)
// ---------------------------------------------------------------------------

it('an answer whose citations resolve at the head passes the gate', () => {
  expect(explainer.gate(good, input)).toEqual([])
})

it('the Explainer is a judgment role named explainer', () => {
  expect(explainer.name).toBe('explainer')
  expect(explainer.kind).toBe('judgment')
  expect(explainer.instructions).toContain('Explainer')
})

it('a citation outside the diff, past the end of its file, or not a whole line is refused', () => {
  const outside = explainer.gate(answer({ citations: [{ path: 'internal/app/app.go', line: 3 }] }), input)
  expect(outside.join('\n')).toContain('"internal/app/app.go" is not a file of the diff')
  const pastEnd = explainer.gate(answer({ citations: [{ path: 'internal/domain/order_test.go', line: 13 }] }), input)
  expect(pastEnd.join('\n')).toContain('internal/domain/order_test.go:13 is not a line of the file (1 to 12)')
  const fraction = explainer.gate(answer({ citations: [{ path: 'internal/domain/order_test.go', line: 0 }] }), input)
  expect(fraction.join('\n')).toContain('internal/domain/order_test.go:0 is not a line')
})

it('an answer with no citation passes: the relation and the text are the answer', () => {
  expect(explainer.gate(answer({ citations: [] }), input)).toEqual([])
})

it('the render names the question, the quoted lines with where they are, the contract and the files', () => {
  const text = renderExplainerInput(input)
  for (const word of [
    'Does Save reject an empty key?',
    'internal/domain/order.go:10-15',
    'func Save(key string) error {',
    'Save(key string): Promise<void>',
    'A shopper can save an order for later',
    'The domain saves through a port.',
    'internal/domain/order_test.go'
  ]) {
    expect(text, word).toContain(word)
  }
})
