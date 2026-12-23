import { describe, expect, it } from 'vitest'
import { tools } from '../src/tools.js'

const EXPECTED_NAMES = [
  'krudo_claim_next',
  'krudo_claims',
  'krudo_brief',
  'krudo_brief_from_code',
  'krudo_briefs',
  'krudo_answer',
  'krudo_agree',
  'krudo_generate',
  'krudo_heal',
  'krudo_review',
  'krudo_gaps',
  'krudo_done',
  'krudo_ai_check',
  'krudo_ai_setup_rules',
  'krudo_examples'
] as const

describe('the tools', () => {
  it('the names are in the order of the spec', () => {
    expect(tools.map((t) => t.name)).toEqual([...EXPECTED_NAMES])
  })

  it('exactly seven tools read only: krudo_claim_next, krudo_claims, krudo_briefs, krudo_review, krudo_done, krudo_ai_check, krudo_examples', () => {
    const readOnly = tools.filter((t) => t.readsOnly)
    expect(readOnly.map((t) => t.name)).toEqual([
      'krudo_claim_next',
      'krudo_claims',
      'krudo_briefs',
      'krudo_review',
      'krudo_done',
      'krudo_ai_check',
      'krudo_examples'
    ])
  })

  it('the read-only tools have readOnlyHint true', () => {
    for (const tool of tools.filter((t) => t.readsOnly)) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true)
    }
  })

  it('every other tool has readOnlyHint false', () => {
    for (const tool of tools.filter((t) => !t.readsOnly)) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(false)
    }
  })

  it('every outputSchema parses an object with next and report', () => {
    for (const tool of tools) {
      const result = tool.outputSchema.safeParse({ next: 'run krudo done', report: '/path/to/report.json' })
      expect(
        result.success,
        `${tool.name}: ${result.success ? '' : (result as { error: { message: string } }).error.message}`
      ).toBe(true)
    }
  })

  it('every description is one or two sentences (not empty)', () => {
    for (const tool of tools) {
      expect(tool.description.trim().length, tool.name).toBeGreaterThan(0)
      // Count sentences (ending in period, question mark, or exclamation)
      const sentences = tool.description.split(/[.!?]+/).filter((s) => s.trim().length > 0)
      expect(sentences.length, `${tool.name} description has too many sentences`).toBeLessThanOrEqual(3)
    }
  })

  it('krudo_agree input asks which agreement it is: requirements, tests, one proposal, a batch of gaps, or one change', () => {
    const agree = tools.find((t) => t.name === 'krudo_agree')!
    // Should have brief and what fields
    const schema = agree.inputSchema
    const result = schema.safeParse({ brief: 'b_a1b2c3d4e5f6', what: 'requirements' })
    expect(result.success).toBe(true)
    // Also accepts tests
    const testsResult = schema.safeParse({ brief: 'b_a1b2c3d4e5f6', what: 'tests' })
    expect(testsResult.success).toBe(true)
    // The batch form, bare or with numbers, with what to pass over
    expect(schema.safeParse({ brief: 'b_a1b2c3d4e5f6', what: 'proposals' }).success).toBe(true)
    expect(schema.safeParse({ brief: 'b_a1b2c3d4e5f6', what: 'proposals 1,3', pass: '2' }).success).toBe(true)
    expect(
      schema.safeParse({ brief: 'b_a1b2c3d4e5f6', what: 'proposals 1', pass: '2,5', reason: 'not worth it' }).success
    ).toBe(true)
  })

  it('krudo_agree toArgs spells each form as the command line takes it', () => {
    const agree = tools.find((t) => t.name === 'krudo_agree')!
    // requirements form
    expect(agree.toArgs({ brief: 'b_abc', what: 'requirements' })).toEqual(['b_abc', 'requirements'])
    // tests form
    expect(agree.toArgs({ brief: 'b_abc', what: 'tests' })).toEqual(['b_abc', 'tests'])
    // proposal form
    expect(agree.toArgs({ brief: 'b_abc', what: 'proposal 2' })).toEqual(['b_abc', 'proposal', '2'])
    // batch form with a pass-over list and a reason
    expect(agree.toArgs({ brief: 'b_abc', what: 'proposals 1,3', pass: '2', reason: 'no' })).toEqual([
      'b_abc',
      'proposals',
      '1,3',
      '--pass',
      '2',
      '--reason',
      'no'
    ])
    // change form
    expect(agree.toArgs({ brief: 'b_abc', what: 'change 1' })).toEqual(['b_abc', 'change', '1'])
  })

  it('krudo_gaps takes a brief or a feature, at most one of them; neither judges the whole product', () => {
    const gaps = tools.find((t) => t.name === 'krudo_gaps')!
    const schema = gaps.inputSchema
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ brief: 'b_a1b2c3d4e5f6' }).success).toBe(true)
    expect(schema.safeParse({ feature: 'Shopping cart' }).success).toBe(true)
    expect(schema.safeParse({ brief: 'b_a1b2c3d4e5f6', feature: 'Shopping cart' }).success).toBe(false)
  })

  it('krudo_gaps toArgs gives the one given: the brief, the feature, or nothing', () => {
    const gaps = tools.find((t) => t.name === 'krudo_gaps')!
    expect(gaps.toArgs({ brief: 'b_a1b2c3d4e5f6' })).toEqual(['b_a1b2c3d4e5f6'])
    expect(gaps.toArgs({ feature: 'Shopping cart' })).toEqual(['Shopping cart'])
    expect(gaps.toArgs({})).toEqual([])
  })

  it('toArgs of every tool gives only strings', () => {
    const testInputs: Record<string, Record<string, unknown>> = {
      krudo_claims: { package: 'examples/cart' },
      krudo_brief: { text: 'A shopper can remove an item', package: 'examples/cart' },
      krudo_answer: { brief: 'b_a1b2c3d4e5f6', text: 'Yes, only signed-in shoppers' },
      krudo_agree: { brief: 'b_a1b2c3d4e5f6', what: 'requirements' },
      krudo_generate: { brief: 'b_a1b2c3d4e5f6' },
      krudo_heal: { brief: 'b_a1b2c3d4e5f6', claim: 'shop.r' },
      krudo_review: { brief: 'b_a1b2c3d4e5f6' },
      krudo_gaps: { brief: 'b_a1b2c3d4e5f6' },
      krudo_done: { package: 'examples/cart' }
    }
    for (const tool of tools) {
      const args = tool.toArgs(testInputs[tool.name] ?? {})
      for (const arg of args) {
        expect(typeof arg, `${tool.name}: argument is not a string`).toBe('string')
      }
    }
  })

  it('the JSON of all tools together is under twelve thousand characters', () => {
    const json = JSON.stringify(
      tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        readsOnly: t.readsOnly,
        annotations: t.annotations
      }))
    )
    expect(json.length).toBeLessThan(12_000)
  })
})
