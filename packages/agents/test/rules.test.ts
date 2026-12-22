import { describe, it, expect } from 'vitest'
import { builderRules, testRules, ruleById, renderRules } from '../src/rules.js'

describe('builderRules', () => {
  it('has nine rules', () => {
    expect(builderRules).toHaveLength(9)
  })

  it('has the correct titles in order', () => {
    expect(builderRules.map((r) => r.title)).toEqual([
      'Goalposts first',
      'Relay, never answer',
      'Never edit a claim',
      'Stay on course',
      'Done is evidence',
      'Browser claims use data-testid selectors',
      'Role selector before testid.',
      'Define locators once.',
      'Extract repeated interactions.'
    ])
  })

  it('has b1 to b9 as ids', () => {
    expect(builderRules.map((r) => r.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9'])
  })

  it('has the exact text for b1–b5 from the spec', () => {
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

  it('b7 covers role-first selector guidance', () => {
    expect(builderRules[6]!.id).toBe('b7')
    expect(builderRules[6]!.text).toContain('getByRole')
    expect(builderRules[6]!.text).toContain('data-testid')
  })

  it('b8 covers single-definition locator guidance', () => {
    expect(builderRules[7]!.id).toBe('b8')
    expect(builderRules[7]!.text).toContain('act')
    expect(builderRules[7]!.text).toContain('observe')
  })

  it('b9 covers interaction helper extraction', () => {
    expect(builderRules[8]!.id).toBe('b9')
    expect(builderRules[8]!.text).toContain('intent')
  })
})

describe('testRules', () => {
  it('has six rules', () => {
    expect(testRules).toHaveLength(6)
  })

  it('has the correct titles in order', () => {
    expect(testRules.map((r) => r.title)).toEqual([
      '`act` is mechanics. `observe` is the promise.',
      'Prove it end to end.',
      'Few, deep claims.',
      'The dictionary is the product.',
      'One proof per boundary.',
      'Factories set every asserted value explicitly.'
    ])
  })

  it('has t1 to t6 as ids', () => {
    expect(testRules.map((r) => r.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6'])
  })

  it('has the exact text for t1–t4 from the spec', () => {
    // t1 title is the full statement — text is empty string
    expect(testRules[1]!.text).toBe('Use the outermost boundary. Declare and justify every stub.')
    expect(testRules[2]!.text).toBe('One per business outcome. Variations are data. A unit test is scaffolding.')
    expect(testRules[3]!.text).toBe(
      'Every feature has context, a fulfilled claim and a constrained one. Claims say what the system cannot do, too.'
    )
  })

  it('t5 covers one-proof-per-boundary guidance', () => {
    expect(testRules[4]!.id).toBe('t5')
    expect(testRules[4]!.text).toContain('boundary')
    expect(testRules[4]!.text).toContain('duplicate')
  })

  it('t6 covers explicit factory value guidance', () => {
    expect(testRules[5]!.id).toBe('t6')
    expect(testRules[5]!.text).toContain('factory')
    expect(testRules[5]!.text).toContain('default')
  })
})

describe('ruleById', () => {
  it('the fifteen ids are unique', () => {
    const allIds = [...builderRules, ...testRules].map((r) => r.id)
    expect(new Set(allIds).size).toBe(15)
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
    expect(lines).toHaveLength(9)
    expect(lines[0]).toMatch(/^1\. \*\*Goalposts first\*\*/)
    expect(lines[8]).toMatch(/^9\. \*\*Extract repeated interactions\.\*\*/)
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
    expect(lines).toHaveLength(8)
    expect(lines[0]).toMatch(/^1\. \*\*Relay, never answer\*\*/)
    expect(lines[7]).toMatch(/^8\. \*\*Extract repeated interactions\.\*\*/)
  })
})
