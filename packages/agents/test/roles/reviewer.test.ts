import { expect, it } from '@effect/vitest'
import { renderReviewerInput, reviewer, type ReviewerInput, type ReviewerOutput } from '../../src/roles/reviewer.js'

// ---------------------------------------------------------------------------
// A change over two files, with the lines the diff changed
// ---------------------------------------------------------------------------

const input: ReviewerInput = {
  target: 'pr:12',
  title: 'Let the domain save an order',
  files: [
    {
      path: 'internal/domain/order.go',
      status: 'M',
      lines: 40,
      diff: '@@ -10,2 +10,6 @@\n+func Save(key string) error {\n+\treturn nil\n+}\n'
    },
    { path: 'internal/domain/order_test.go', status: 'A', lines: 12, diff: '@@ -0,0 +1,12 @@\n+package domain\n' },
    { path: 'internal/storage/old_store.go', status: 'D', diff: '@@ -1,9 +0,0 @@\n-package storage\n' }
  ],
  design: {
    goal: 'Let the domain save an order',
    summary: 'The domain saves through a port.',
    interfaces: [
      { name: 'Save', signature: 'Save(key string): Promise<void>', path: 'internal/domain/order.go', new: false }
    ],
    tasks: [{ id: 'T1', title: 'Declare the port', paths: ['internal/domain/order.go'] }]
  },
  brief: { text: 'Save an order', requirements: ['A shopper can save an order for later'] },
  items: ['1  finding  guard  internal/domain/order_test.go:7  skipped-test'],
  gateAnchors: ['internal/domain/order_test.go:7'],
  changedLines: [
    { path: 'internal/domain/order.go', ranges: [[10, 15]] },
    { path: 'internal/domain/order_test.go', ranges: [[1, 12]] }
  ]
}

const good: ReviewerOutput = {
  findings: [
    {
      path: 'internal/domain/order.go',
      line: 11,
      severity: 'error',
      text: 'Save returns nil for every key: nothing is saved, and the test does not notice.'
    },
    {
      path: 'internal/domain/order_test.go',
      line: 4,
      severity: 'warning',
      text: 'The test asserts nothing on the saved key.'
    }
  ]
}

/** A deep copy of the good review, changed as asked. */
const review = (findings: ReviewerOutput['findings']): ReviewerOutput => ({
  findings: JSON.parse(JSON.stringify(findings)) as ReviewerOutput['findings']
})

// ---------------------------------------------------------------------------
// C7: the Reviewer's gate (pure)
// ---------------------------------------------------------------------------

it('a finding anchored on a line the diff changed passes the gate; no finding at all passes', () => {
  expect(reviewer.gate(good, input)).toEqual([])
  expect(reviewer.gate({ findings: [] }, input)).toEqual([])
})

it('the Reviewer is a judgment role named reviewer', () => {
  expect(reviewer.name).toBe('reviewer')
  expect(reviewer.kind).toBe('judgment')
  expect(reviewer.instructions).toContain('Reviewer')
})

it('a finding in a file outside the diff, or in a file the diff deleted, is refused', () => {
  const outside = reviewer.gate(
    review([{ path: 'internal/app/app.go', line: 3, severity: 'error', text: 'Elsewhere.' }]),
    input
  )
  expect(outside.join('\n')).toContain('"internal/app/app.go" is not a file of the diff')
  const deleted = reviewer.gate(
    review([{ path: 'internal/storage/old_store.go', line: 3, severity: 'error', text: 'Gone.' }]),
    input
  )
  expect(deleted.join('\n')).toContain('"internal/storage/old_store.go" is deleted by the diff')
})

it('a finding on a line the diff did not change is refused, and so is a line past the end or not a whole number', () => {
  const unchanged = reviewer.gate(
    review([{ path: 'internal/domain/order.go', line: 30, severity: 'error', text: 'Far away.' }]),
    input
  )
  expect(unchanged.join('\n')).toContain('internal/domain/order.go:30 is not a line the diff changed')
  const pastEnd = reviewer.gate(
    review([{ path: 'internal/domain/order_test.go', line: 13, severity: 'error', text: 'Past.' }]),
    input
  )
  expect(pastEnd.join('\n')).toContain('internal/domain/order_test.go:13 is not a line of the file (1 to 12)')
  const fraction = reviewer.gate(
    review([{ path: 'internal/domain/order_test.go', line: 4.5, severity: 'error', text: 'Half.' }]),
    input
  )
  expect(fraction.join('\n')).toContain('internal/domain/order_test.go:4.5 is not a line')
})

it('a finding that repeats a blocking one, by its path and line, is refused', () => {
  const reasons = reviewer.gate(
    review([{ path: 'internal/domain/order_test.go', line: 7, severity: 'error', text: 'Skipped.' }]),
    input
  )
  expect(reasons.join('\n')).toContain('internal/domain/order_test.go:7 repeats a finding of the blocking checks')
})

it('the render names the target, the files with their hunks, the contract, the blocking checks and the changed lines', () => {
  const text = renderReviewerInput(input)
  for (const word of [
    'pr:12',
    'Let the domain save an order',
    'internal/domain/order.go',
    '+func Save(key string) error {',
    'Save(key string): Promise<void>',
    'T1 Declare the port',
    'A shopper can save an order for later',
    '1  finding  guard',
    '10-15'
  ]) {
    expect(text, word).toContain(word)
  }
})
