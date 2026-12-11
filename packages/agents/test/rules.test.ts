import { describe, it, expect } from 'vitest'
import { builderRules, testRules, ruleById, renderRules } from '../src/rules.js'

describe('builderRules', () => {
  it('has five rules', () => {
    expect(builderRules).toHaveLength(5)
  })

  it('has the correct titles in order', () => {
    expect(builderRules.map((r) => r.title)).toEqual([
      'Goalposts first',
      'Relay, never answer',
      'Never edit a claim',
      'Stay on course',
      'Done is evidence'
    ])
  })

  it('has b1 to b5 as ids', () => {
    expect(builderRules.map((r) => r.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
  })

  it('has the exact text from the spec', () => {
    expect(builderRules[0]!.text).toBe(
      'Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.'
    )
    expect(builderRules[1]!.text).toBe(
      "Put krudo's questions to the user as written, and return the user's words as written."
    )
    expect(builderRules[2]!.text).toBe(
      'To change a test, ask krudo. It changes `act`. A change to the promise goes to the user.'
    )
    expect(builderRules[3]!.text).toBe(
      'Build what was agreed. When the work needs something else, stop and ask the user.'
    )
    expect(builderRules[4]!.text).toBe('`krudo done` passes, nothing is vacuous, nothing was skipped. Then stop.')
  })
})

describe('testRules', () => {
  it('has four rules', () => {
    expect(testRules).toHaveLength(4)
  })

  it('has the correct titles in order', () => {
    expect(testRules.map((r) => r.title)).toEqual([
      '`act` is mechanics. `observe` is the promise.',
      'Prove it end to end.',
      'Few, deep claims.',
      'The dictionary is the product.'
    ])
  })

  it('has t1 to t4 as ids', () => {
    expect(testRules.map((r) => r.id)).toEqual(['t1', 't2', 't3', 't4'])
  })

  it('has the exact text from the spec', () => {
    // t1 title is the full statement — text is empty string or the remaining sentence
    expect(testRules[1]!.text).toBe('Use the outermost boundary. Declare and justify every stub.')
    expect(testRules[2]!.text).toBe('One per business outcome. Variations are data. A unit test is scaffolding.')
    expect(testRules[3]!.text).toBe(
      'Every feature has context, a fulfilled claim and a constrained one. Claims say what the system cannot do, too.'
    )
  })
})

describe('ruleById', () => {
  it('the nine ids are unique', () => {
    const allIds = [...builderRules, ...testRules].map((r) => r.id)
    expect(new Set(allIds).size).toBe(9)
  })

  it('each id is in ruleById', () => {
    const allIds = [...builderRules, ...testRules].map((r) => r.id)
    for (const id of allIds) {
      expect(ruleById[id]).toBeDefined()
      expect(ruleById[id]!.id).toBe(id)
    }
  })
})

describe('renderRules', () => {
  it('numbers from 1 and keeps the order', () => {
    const output = renderRules(builderRules)
    const lines = output.trim().split('\n')
    expect(lines).toHaveLength(5)
    expect(lines[0]).toMatch(/^1\. \*\*Goalposts first\*\*/)
    expect(lines[4]).toMatch(/^5\. \*\*Done is evidence\*\*/)
  })

  it('formats each rule as n. **title** text', () => {
    const output = renderRules(builderRules)
    const first = output.trim().split('\n')[0]!
    expect(first).toBe(
      '1. **Goalposts first** Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.'
    )
  })

  it('with one id left out renumbers the rest', () => {
    const output = renderRules(builderRules, ['b1'])
    const lines = output.trim().split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toMatch(/^1\. \*\*Relay, never answer\*\*/)
    expect(lines[3]).toMatch(/^4\. \*\*Done is evidence\*\*/)
  })
})
