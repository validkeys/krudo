import { describe, expect, it } from 'vitest'
import { annotationsFor, contract, describeVerb, parseToolName, verbs, type Verb } from '../src/vocab.js'

describe('the verb vocabulary (P7)', () => {
  it('is closed: the fourteen verbs of the spec, in its order', () => {
    expect(verbs).toEqual([
      'open',
      'list',
      'show',
      'lint',
      'review',
      'ask',
      'agree',
      'reject',
      'assign',
      'import',
      'search',
      'callers',
      'implementations',
      'imports'
    ])
  })

  it('every verb has a contract', () => {
    for (const verb of verbs) {
      expect(contract(verb).verb, verb).toBe(verb)
    }
  })

  it('the read verbs read only and never call a model', () => {
    for (const verb of ['list', 'show', 'lint', 'search', 'callers', 'implementations', 'imports'] as const) {
      expect(contract(verb).readOnly, verb).toBe(true)
      expect(contract(verb).callsModel, verb).toBe('never')
      expect(contract(verb).userGate, verb).toBe(false)
    }
  })

  it('ask reads only and calls the model', () => {
    expect(contract('ask')).toMatchObject({ readOnly: true, callsModel: 'always', userGate: false })
  })

  it('review and assign always call a model and write', () => {
    expect(contract('review')).toMatchObject({ readOnly: false, callsModel: 'always', userGate: false })
    expect(contract('assign')).toMatchObject({ readOnly: false, callsModel: 'always', userGate: false })
  })

  it('open calls a model only when the artifact is a proposal', () => {
    expect(contract('open').callsModel).toBe('proposal-only')
    expect(contract('open').readOnly).toBe(false)
  })

  it('import never calls a model and writes the artifact', () => {
    expect(contract('import')).toMatchObject({ readOnly: false, callsModel: 'never', userGate: false })
  })

  it('agree and reject are the user decision: a user gate, never a model', () => {
    for (const verb of ['agree', 'reject'] as const) {
      expect(contract(verb), verb).toMatchObject({ readOnly: false, callsModel: 'never', userGate: true })
    }
  })
})

describe('annotations derived from the verb (P8)', () => {
  it('a read verb is read-only, not destructive and idempotent', () => {
    expect(annotationsFor('lint')).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true })
    expect(annotationsFor('callers')).toEqual(annotationsFor('lint'))
  })

  it('a writing verb is not read-only and not idempotent', () => {
    expect(annotationsFor('open')).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false })
  })

  it('a user gate is not read-only; deciding twice is harmless', () => {
    expect(annotationsFor('agree')).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true })
  })
})

describe('the description derived from the verb (P8)', () => {
  it('lint says what it is and that no model is called', () => {
    expect(describeVerb('lint')).toBe('Deterministic checks, re-runnable at head. Never calls a model.')
  })

  it('review says it calls the model', () => {
    expect(describeVerb('review')).toContain('Calls the model')
  })

  it('open says which kind of artifact it opens', () => {
    expect(describeVerb('open', true)).toContain('Calls the model')
    expect(describeVerb('open', false)).toContain('Never calls a model')
  })

  it('agree says only the user decides', () => {
    expect(describeVerb('agree')).toContain('Only the user')
  })

  it('every derived description is one line that says whether a model is called', () => {
    for (const verb of verbs) {
      for (const proposal of verb === 'open' ? [true, false] : [true]) {
        const line = describeVerb(verb, proposal)
        expect(line.includes('\n'), verb).toBe(false)
        expect(/model/i.test(line), `${verb}: ${line}`).toBe(true)
        expect(/(^|\. )Calls|Never calls/.test(line), `${verb}: ${line}`).toBe(true)
      }
    }
  })
})

describe('parseToolName (P6)', () => {
  it('reads the noun and the verb from a vocabulary tool name', () => {
    expect(parseToolName('krudo_rule_lint')).toEqual({ noun: 'rule', verb: 'lint' satisfies Verb })
    expect(parseToolName('krudo_evidence_implementations')).toEqual({ noun: 'evidence', verb: 'implementations' })
  })

  it('refuses a verb outside the vocabulary, a missing verb, and a foreign prefix', () => {
    expect(parseToolName('krudo_ai_check')).toBeUndefined()
    expect(parseToolName('krudo_claims')).toBeUndefined()
    expect(parseToolName('rule_lint')).toBeUndefined()
    expect(parseToolName('krudo_Rule_lint')).toBeUndefined()
  })
})
