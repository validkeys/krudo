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
  const question = 'Are the architecture rules kept?'

  it('the question the tool answers comes first, then what the verb costs; lint says no model is called', () => {
    expect(describeVerb('lint', question)).toBe(
      'Are the architecture rules kept? Deterministic checks, re-runnable at head. Never calls a model.'
    )
  })

  it('a question that is not a sentence gets its full stop before what the verb costs', () => {
    expect(describeVerb('import', 'Bring an OpenSpec change in')).toBe(
      'Bring an OpenSpec change in. Never calls a model.'
    )
    expect(describeVerb('agree', 'The user agrees the design')).toBe(
      'The user agrees the design. Only the user can run it. Never calls a model.'
    )
  })

  it('review says it calls the model', () => {
    expect(describeVerb('review', 'Does the design still hold?')).toContain('Calls the model')
  })

  it('open says which kind of artifact it opens', () => {
    expect(describeVerb('open', 'What shape should this work take?', true)).toContain('Calls the model')
    expect(describeVerb('open', 'What does this change break?', false)).toBe(
      'What does this change break? Never calls a model.'
    )
  })

  it('agree says only the user decides', () => {
    expect(describeVerb('agree', 'The user agrees the design')).toContain('Only the user')
  })

  it('every derived description is one line that states the question and says whether a model is called', () => {
    for (const verb of verbs) {
      for (const proposal of verb === 'open' ? [true, false] : [true]) {
        const line = describeVerb(verb, 'The question?', proposal)
        expect(line.startsWith('The question? '), verb).toBe(true)
        expect(line.includes('\n'), verb).toBe(false)
        expect(/model/i.test(line), `${verb}: ${line}`).toBe(true)
        expect(/(^|[.?!] )Calls|Never calls/.test(line), `${verb}: ${line}`).toBe(true)
      }
    }
  })

  it('no two read verbs share a line once each states its question', () => {
    const lines = (['list', 'search', 'callers', 'imports'] as const).map((verb, i) =>
      describeVerb(verb, `Question ${i}?`)
    )
    expect(new Set(lines).size).toBe(lines.length)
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
