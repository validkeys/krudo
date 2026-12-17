import { expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runRole, type ModelPort } from '../../src/index.js'
import {
  JudgeOutput as JudgeOutputSchema,
  judge,
  renderJudgeInput,
  verdictFor,
  type JudgeInput,
  type JudgeOutput
} from '../../src/roles/judge.js'

// ---------------------------------------------------------------------------
// Test infrastructure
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

/** Two sentences to judge, against one requirement and one proposal. */
const makeInput = (overrides?: Partial<JudgeInput>): JudgeInput => ({
  sentences: [
    { n: 1, sentence: 'The shopper cannot add more items than the stock permits' },
    { n: 2, sentence: 'A shopper sees an empty cart after removal' }
  ],
  recorded: [
    { kind: 'requirement', n: 1, sentence: 'A shopper can add an item' },
    { kind: 'proposal', n: 3, sentence: 'A shopper cannot add more items than the stock allows' }
  ],
  ...overrides
})

const keepAll: JudgeOutput = {
  verdicts: [
    { n: 1, duplicate: 'no', reason: 'a new situation' },
    { n: 2, duplicate: 'no', reason: 'a new situation' }
  ]
}

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a verdict for every sentence passes the gate', () => {
  expect(judge.gate(keepAll, makeInput())).toEqual([])
})

it('a missing verdict is refused', () => {
  const output: JudgeOutput = { verdicts: [{ n: 1, duplicate: 'no' }] }
  const reasons = judge.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('No verdict for sentence 2')
})

it('two verdicts for one sentence are refused', () => {
  const output: JudgeOutput = {
    verdicts: [
      { n: 1, duplicate: 'no' },
      { n: 1, duplicate: 'yes', matchedTo: 'proposal 3' },
      { n: 2, duplicate: 'no' }
    ]
  }
  const reasons = judge.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('Two verdicts name sentence 1')
})

it('a verdict for a sentence that does not exist is refused', () => {
  const output: JudgeOutput = {
    verdicts: [
      { n: 1, duplicate: 'no' },
      { n: 2, duplicate: 'no' },
      { n: 9, duplicate: 'no' }
    ]
  }
  const reasons = judge.gate(output, makeInput())
  expect(reasons.join(' ')).toContain('not among the sentences')
})

it('a number written as a string decodes as the number', () => {
  const decoded = Schema.decodeUnknownSync(JudgeOutputSchema)({
    verdicts: [
      { n: '1', duplicate: 'no' },
      { n: '2', duplicate: 'no' }
    ]
  })
  expect(judge.gate(decoded, makeInput())).toEqual([])
  expect(decoded.verdicts[0]!.n).toBe(1)
})

// ---------------------------------------------------------------------------
// verdictFor
// ---------------------------------------------------------------------------

it('verdictFor reads yes as a duplicate', () => {
  const verdict = verdictFor({ verdicts: [{ n: 1, duplicate: 'yes', matchedTo: 'proposal 3', reason: 'the same' }] }, 1)
  expect(verdict.duplicate).toBe('yes')
  expect(verdict.matchedTo).toBe('proposal 3')
})

it('verdictFor reads an unknown word as uncertain, which keeps the sentence', () => {
  const verdict = verdictFor({ verdicts: [{ n: 1, duplicate: 'perhaps' }] }, 1)
  expect(verdict.duplicate).toBe('uncertain')
})

it('verdictFor reads a missing verdict as uncertain', () => {
  expect(verdictFor({ verdicts: [] }, 1).duplicate).toBe('uncertain')
})

it('verdictFor reads Yes with padding as yes', () => {
  expect(verdictFor({ verdicts: [{ n: 1, duplicate: ' Yes ' }] }, 1).duplicate).toBe('yes')
})

// ---------------------------------------------------------------------------
// renderJudgeInput
// ---------------------------------------------------------------------------

it('renderJudgeInput lists what is recorded and the sentences to judge', () => {
  const text = renderJudgeInput(makeInput())
  expect(text).toContain('requirement 1. A shopper can add an item')
  expect(text).toContain('proposal 3. A shopper cannot add more items than the stock allows')
  expect(text).toContain('1. The shopper cannot add more items than the stock permits')
  expect(text).toContain('2. A shopper sees an empty cart after removal')
})

it('renderJudgeInput says none when nothing is recorded', () => {
  const text = renderJudgeInput({ ...makeInput(), recorded: [] })
  expect(text).toContain('<!-- DATA: what is already recorded -->\n(none)\n<!-- /DATA -->')
})

// ---------------------------------------------------------------------------
// runRole (scripted port)
// ---------------------------------------------------------------------------

it('runRole with a scripted port proposes a verdict for every sentence', async () => {
  const proposal = await runRole(judge, makeInput(), judge.instructions, makePort([keepAll])).pipe(Effect.runPromise)
  expect(proposal.status).toBe('proposed')
  expect(proposal.output?.verdicts).toHaveLength(2)
})
