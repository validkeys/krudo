import { expect, it } from '@effect/vitest'
import {
  evidenceCited,
  renderReviewerInput,
  reviewer,
  type ReviewerInput,
  type ReviewerOutput
} from '../../src/roles/reviewer.js'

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

/** The same change, with the two rules the user agreed for its design. */
const rulesInput: ReviewerInput = {
  ...input,
  rules: [
    { id: 'R1', text: 'The domain imports no storage.' },
    { id: 'R2', text: 'Every new endpoint has a test.' }
  ]
}

/** An answer with no findings, whose verdicts are given as asked. */
const answered = (ruleVerdicts: NonNullable<ReviewerOutput['ruleVerdicts']>): ReviewerOutput => ({
  findings: [],
  ruleVerdicts: JSON.parse(JSON.stringify(ruleVerdicts)) as NonNullable<ReviewerOutput['ruleVerdicts']>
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

// ---------------------------------------------------------------------------
// The agreed rules: one verdict each, with evidence when a rule is dropped
// ---------------------------------------------------------------------------

it('a rules-bearing input whose every rule has a verdict passes the gate', () => {
  expect(
    reviewer.gate(
      answered([
        { id: 'R1', kept: true, evidence: 'internal/domain/order.go:11 keeps the domain free of storage.' },
        { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:4 keeps the endpoint tested.' }
      ]),
      rulesInput
    )
  ).toEqual([])
})

it('a missing verdict for one rule is refused, and the reason names the rule id', () => {
  const reasons = reviewer.gate(
    answered([{ id: 'R1', kept: true, evidence: 'internal/domain/order.go:11 keeps the domain free of storage.' }]),
    rulesInput
  )
  expect(reasons.join('\n')).toContain('no verdict for rule "R2"')
})

it('a verdict for an unknown rule is refused, and so is an id answered twice', () => {
  const unknown = reviewer.gate(
    answered([
      { id: 'R1', kept: true, evidence: 'internal/domain/order.go:11' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:4' },
      { id: 'R9', kept: true, evidence: 'internal/domain/order.go:12' }
    ]),
    rulesInput
  )
  expect(unknown.join('\n')).toContain('verdict "R9" names no agreed rule')
  const twice = reviewer.gate(
    answered([
      { id: 'R1', kept: true, evidence: 'internal/domain/order.go:11' },
      { id: 'R1', kept: true, evidence: 'internal/domain/order_test.go:4' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:5' }
    ]),
    rulesInput
  )
  expect(twice.join('\n')).toContain('rule "R1" is answered twice')
})

it('a kept:false verdict is refused with no citation, passes with one on a changed line, and is refused on an unchanged line', () => {
  const uncited = reviewer.gate(
    answered([
      { id: 'R1', kept: false, evidence: 'the change rewrites the domain outright.' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:4' }
    ]),
    rulesInput
  )
  expect(uncited.join('\n')).toContain(
    'the verdict for rule "R1" keeps nothing and cites no changed line of the diff as evidence'
  )
  const cited = reviewer.gate(
    answered([
      { id: 'R1', kept: false, evidence: 'internal/domain/order.go:12 drops the port the rule names.' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:4' }
    ]),
    rulesInput
  )
  expect(cited).toEqual([])
  const unchanged = reviewer.gate(
    answered([
      { id: 'R1', kept: false, evidence: 'internal/domain/order.go:30 drops the port the rule names.' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:4' }
    ]),
    rulesInput
  )
  expect(unchanged.join('\n')).toContain(
    'the verdict for rule "R1" keeps nothing and cites no changed line of the diff as evidence'
  )
})

it('a kept:true verdict is not refused for want of a citation', () => {
  const reasons = reviewer.gate(
    answered([
      { id: 'R1', kept: true, evidence: 'the hunks touch nothing the rule holds.' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order_test.go:4' }
    ]),
    rulesInput
  )
  expect(reasons).toEqual([])
})

it('an answer with neither findings nor verdicts is refused only when rules were given', () => {
  const empty = reviewer.gate({ findings: [] }, rulesInput)
  expect(empty.join('\n')).toContain('the change has agreed rules to verify: answer every one, or name a finding.')
  const nothing = reviewer.gate({ findings: [], ruleVerdicts: [] }, rulesInput)
  expect(nothing.join('\n')).toContain('the change has agreed rules to verify: answer every one, or name a finding.')
  expect(reviewer.gate({ findings: [] }, input)).toEqual([])
})

it('evidenceCited is true for a changed line of a diff file, false for another path or an unchanged line', () => {
  expect(evidenceCited('internal/domain/order.go:11 saves through the port.', input.files, input.changedLines)).toBe(
    true
  )
  expect(evidenceCited('internal/app/app.go:3 saves through the port.', input.files, input.changedLines)).toBe(false)
  expect(evidenceCited('internal/domain/order.go:30 saves through the port.', input.files, input.changedLines)).toBe(
    false
  )
})

it('the render lists the rules to verify when they are given, and not otherwise', () => {
  const text = renderReviewerInput(rulesInput)
  expect(text).toContain('## Rules to verify')
  expect(text).toContain('- R1: The domain imports no storage.')
  expect(text).toContain('- R2: Every new endpoint has a test.')
  expect(renderReviewerInput(input)).not.toContain('## Rules to verify')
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
