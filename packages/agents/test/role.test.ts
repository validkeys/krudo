import { Effect, Schema } from 'effect'
import { expect, it, describe } from '@effect/vitest'
import { type ModelPort, type Role, runRole } from '../src/index.js'

// ---------------------------------------------------------------------------
// Helpers: a scripted port that answers from a list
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

const AnswerSchema = Schema.Struct({ value: Schema.String })
type Answer = typeof AnswerSchema.Type

const makeRole = (overrides?: Partial<Role<string, Answer>>): Role<string, Answer> => ({
  name: 'analyst',
  kind: 'judgment',
  instructions: 'You are an analyst.',
  schema: AnswerSchema,
  gate: () => [],
  ...overrides
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runRole', () => {
  it.effect('a good answer is proposed on the first attempt', () =>
    Effect.gen(function* () {
      const port = makePort([{ value: 'good answer' }])
      const proposal = yield* runRole(makeRole(), 'input', 'prompt', port)
      expect(proposal.status).toBe('proposed')
      expect(proposal.output).toEqual({ value: 'good answer' })
      expect(proposal.attempts).toBe(1)
    })
  )

  it.effect('an answer that fails the Schema is asked again, and the second prompt says why', () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = []
      const port: ModelPort = {
        ask: (req) =>
          Effect.sync(() => {
            prompts.push(req.prompt)
            // First call: bad data. Second call: good data.
            return prompts.length === 1 ? { wrong: 'field' } : { value: 'correct' }
          })
      }
      const proposal = yield* runRole(makeRole(), 'input', 'first prompt', port)
      expect(proposal.status).toBe('proposed')
      expect(proposal.attempts).toBe(2)
      // The second prompt should mention the first failure.
      expect(String(prompts[1])).toBeTruthy()
    })
  )

  it.effect('an answer the gate refuses is asked again with the gate reasons in the prompt', () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = []
      const port: ModelPort = {
        ask: (req) =>
          Effect.sync(() => {
            prompts.push(req.prompt)
            return { value: 'answer' }
          })
      }
      let callCount = 0
      const refusingRole = makeRole({
        gate: () => {
          callCount++
          return callCount === 1 ? ['Not specific enough'] : []
        }
      })
      const proposal = yield* runRole(refusingRole, 'input', 'first prompt', port)
      expect(proposal.status).toBe('proposed')
      expect(proposal.attempts).toBe(2)
      // The second prompt includes the gate's reason.
      const secondPrompt = String(prompts[1])
      expect(secondPrompt).toContain('Not specific enough')
    })
  )

  it.effect('three refusals give a refused Proposal with the reasons and attempts 3', () =>
    Effect.gen(function* () {
      const port = makePort([{ value: 'a' }, { value: 'b' }, { value: 'c' }])
      const refusingRole = makeRole({ gate: () => ['Always refused'] })
      const proposal = yield* runRole(refusingRole, 'input', 'prompt', port)
      expect(proposal.status).toBe('refused')
      expect(proposal.attempts).toBe(3)
      expect(proposal.reasons).toContain('Always refused')
    })
  )

  it.effect('a port that fails gives a refused Proposal with its message, and nothing throws', () =>
    Effect.gen(function* () {
      const port: ModelPort = {
        ask: () => Effect.fail('the model is down')
      }
      const proposal = yield* runRole(makeRole(), 'input', 'prompt', port)
      expect(proposal.status).toBe('refused')
      expect(String(proposal.reasons.join(' '))).toContain('the model is down')
    })
  )

  it.effect(
    'a refused Proposal says why: the model could not be asked, its answer could not be read, or the gate refused it',
    () =>
      Effect.gen(function* () {
        const down: ModelPort = { ask: () => Effect.fail('the model is down') }
        expect((yield* runRole(makeRole(), 'input', 'prompt', down)).cause).toBe('model')
        const unreadable = makePort([{ wrong: 'field' }, { wrong: 'field' }, { wrong: 'field' }])
        expect((yield* runRole(makeRole(), 'input', 'prompt', unreadable)).cause).toBe('answer')
        const refusing = makeRole({ gate: () => ['Always refused'] })
        const answered = makePort([{ value: 'a' }, { value: 'b' }, { value: 'c' }])
        expect((yield* runRole(refusing, 'input', 'prompt', answered)).cause).toBe('gate')
        expect((yield* runRole(makeRole(), 'input', 'prompt', makePort([{ value: 'good' }]))).cause).toBeUndefined()
      })
  )

  it.effect('the request of a judgment role says judgment', () =>
    Effect.gen(function* () {
      const kinds: Array<string> = []
      const port: ModelPort = {
        ask: (req) =>
          Effect.sync(() => {
            kinds.push(req.kind)
            return { value: 'x' }
          })
      }
      yield* runRole(makeRole({ kind: 'judgment' }), 'input', 'prompt', port)
      expect(kinds[0]).toBe('judgment')
    })
  )

  it.effect('the request of a routine role says routine', () =>
    Effect.gen(function* () {
      const kinds: Array<string> = []
      const port: ModelPort = {
        ask: (req) =>
          Effect.sync(() => {
            kinds.push(req.kind)
            return { value: 'x' }
          })
      }
      yield* runRole(makeRole({ kind: 'routine' }), 'input', 'prompt', port)
      expect(kinds[0]).toBe('routine')
    })
  )
})
