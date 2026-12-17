import { expect, it } from 'vitest'
import { rules, renderRulesInput, type RulesInput } from '../../src/roles/rules.js'

/** A minimal input: two sections to fill, no patterns, no rounds. */
const makeInput = (overrides?: Partial<RulesInput>): RulesInput => ({
  sections: [
    { title: 'Boundaries', guidance: 'Which executors exist, what each must prove.' },
    { title: 'Environment', guidance: 'How to start everything.' }
  ],
  patterns: { handles: undefined, factories: undefined, exampleClaim: undefined, config: undefined },
  rounds: [],
  ...overrides
})

it('asking about given sections passes the gate', () => {
  const reasons = rules.gate(
    { questions: [{ section: 'Boundaries', text: 'Which executors exist?' }], sections: [] },
    makeInput()
  )
  expect(reasons).toHaveLength(0)
})

it('writing every given section with bodies passes the gate', () => {
  const reasons = rules.gate(
    {
      questions: [],
      sections: [
        { name: 'Boundaries', body: 'The executors are domain, api and browser.' },
        { name: 'Environment', body: 'Postgres on 127.0.0.1:5432.' }
      ]
    },
    makeInput()
  )
  expect(reasons).toHaveLength(0)
})

it('asking and writing at once is refused', () => {
  const reasons = rules.gate(
    {
      questions: [{ section: 'Boundaries', text: 'Which executors exist?' }],
      sections: [{ name: 'Boundaries', body: 'Something.' }]
    },
    makeInput()
  )
  expect(reasons.join(' ')).toMatch(/one mode/)
})

it('answering with neither is refused', () => {
  const reasons = rules.gate({ questions: [], sections: [] }, makeInput())
  expect(reasons.join(' ')).toMatch(/questions to ask, or with the section bodies/)
})

it('a question naming a section it was not given is refused', () => {
  const reasons = rules.gate({ questions: [{ section: 'Approval', text: 'Who approves?' }], sections: [] }, makeInput())
  expect(reasons.join(' ')).toMatch(/not one of the sections/)
})

it('an empty question is refused', () => {
  const reasons = rules.gate({ questions: [{ section: 'Boundaries', text: '   ' }], sections: [] }, makeInput())
  expect(reasons.join(' ')).toMatch(/empty/)
})

it('writing leaves no section out', () => {
  const reasons = rules.gate(
    { questions: [], sections: [{ name: 'Boundaries', body: 'The executors are domain and api.' }] },
    makeInput()
  )
  expect(reasons.join(' ')).toMatch(/No body was written for "Environment"/)
})

it('writing an empty body is refused', () => {
  const reasons = rules.gate(
    {
      questions: [],
      sections: [
        { name: 'Boundaries', body: 'The executors are domain and api.' },
        { name: 'Environment', body: '   ' }
      ]
    },
    makeInput()
  )
  expect(reasons.join(' ')).toMatch(/body for "Environment" is empty/)
})

it('writing a section it was not given is refused', () => {
  const reasons = rules.gate(
    {
      questions: [],
      sections: [
        { name: 'Boundaries', body: 'The executors are domain and api.' },
        { name: 'Environment', body: 'Postgres on 127.0.0.1:5432.' },
        { name: 'Approval', body: 'The owner approves.' }
      ]
    },
    makeInput()
  )
  expect(reasons.join(' ')).toMatch(/names "Approval", which is not one of the sections/)
})

it('the rendered input names every section, the rounds, and the patterns it carries', () => {
  const rendered = renderRulesInput(
    makeInput({
      rounds: [{ question: 'Which executors exist?', answer: 'domain, api and browser' }],
      patterns: { handles: 'export class App', factories: undefined, exampleClaim: undefined, config: 'defineConfig' }
    })
  )
  expect(rendered).toContain('### Boundaries')
  expect(rendered).toContain('### Environment')
  expect(rendered).toContain('Q: Which executors exist?')
  expect(rendered).toContain('A: domain, api and browser')
  expect(rendered).toContain('export class App')
  expect(rendered).toContain('defineConfig')
  expect(rendered).toContain('never to be changed')
})
