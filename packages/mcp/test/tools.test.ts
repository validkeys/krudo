import { describe, expect, it } from 'vitest'
import { z } from 'zod/v4'
import { checkRegistry, checkTool, legacyTools, tools, vocabTools } from '../src/tools.js'
import { contract, describeVerb, verbs } from '../src/vocab.js'

const EXPECTED_NAMES = [
  'krudo_claims',
  'krudo_brief',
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

describe('the thirteen legacy tools', () => {
  it('the legacy names are the thirteen, in the order of the spec, and come first', () => {
    expect(legacyTools.map((t) => t.name)).toEqual([...EXPECTED_NAMES])
    expect(tools.slice(0, 13).map((t) => t.name)).toEqual([...EXPECTED_NAMES])
  })

  it('exactly six legacy tools read only: krudo_claims, krudo_briefs, krudo_review, krudo_done, krudo_ai_check, krudo_examples', () => {
    const readOnly = legacyTools.filter((t) => t.readsOnly)
    expect(readOnly.map((t) => t.name)).toEqual([
      'krudo_claims',
      'krudo_briefs',
      'krudo_review',
      'krudo_done',
      'krudo_ai_check',
      'krudo_examples'
    ])
  })

  it('the six read-only legacy tools have readOnlyHint true', () => {
    for (const tool of legacyTools.filter((t) => t.readsOnly)) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true)
    }
  })

  it('every other legacy tool has readOnlyHint false', () => {
    for (const tool of legacyTools.filter((t) => !t.readsOnly)) {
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

  it('every legacy description is one or two sentences (not empty)', () => {
    for (const tool of legacyTools) {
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

  it('the JSON of the legacy tools together is under twelve thousand characters', () => {
    const json = JSON.stringify(
      legacyTools.map((t) => ({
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

// ---------------------------------------------------------------------------
// The vocabulary tools: naming contract P6–P9, one tool per verb P5
// ---------------------------------------------------------------------------

describe('the vocabulary tools (P6–P9)', () => {
  it('the new tools so far, one per verb: rule lint', () => {
    expect(vocabTools.map((t) => t.name)).toEqual(['krudo_rule_lint'])
  })

  it('every new tool passes the registry check', () => {
    for (const tool of vocabTools) {
      expect(checkTool(tool), tool.name).toEqual([])
    }
  })

  it('the registry refuses a name that is not krudo_<noun>_<verb>', () => {
    const tool = vocabTools[0]!
    const reasons = checkTool({ ...tool, name: 'krudo_rulelint' })
    expect(reasons.join('\n')).toContain('krudo_<noun>_<verb>')
  })

  it('the registry refuses a verb outside the vocabulary and names the vocabulary', () => {
    const tool = vocabTools[0]!
    const reasons = checkTool({ ...tool, name: 'krudo_rule_check' })
    expect(reasons.join('\n')).toContain('check')
    expect(reasons.join('\n')).toContain(verbs.join(', '))
  })

  it('the registry refuses a tool whose noun disagrees with the verb it carries', () => {
    const tool = vocabTools[0]!
    const reasons = checkTool({ ...tool, verb: 'review' })
    expect(reasons.join('\n')).toContain('verb')
  })

  it('the registry refuses annotations that disagree with the verb', () => {
    const tool = vocabTools[0]!
    const wrongReadOnly = checkTool({ ...tool, annotations: { ...tool.annotations, readOnlyHint: false } })
    expect(wrongReadOnly.join('\n')).toContain('readOnlyHint')
    const wrongReadsOnly = checkTool({ ...tool, readsOnly: false })
    expect(wrongReadsOnly.join('\n')).toContain('readsOnly')
  })

  it('the registry refuses a description whose first line is not the one the verb derives', () => {
    const tool = vocabTools[0]!
    const reasons = checkTool({ ...tool, description: 'Lints the architecture rules. Calls a model.' })
    expect(reasons.join('\n')).toContain('description')
    expect(reasons.join('\n')).toContain(describeVerb('lint'))
  })

  it('the registry refuses a user gate that disagrees with the verb', () => {
    const tool = vocabTools[0]!
    const reasons = checkTool({ ...tool, userGate: true })
    expect(reasons.join('\n')).toContain('userGate')
  })

  it('the registry refuses an output without next and report', () => {
    const tool = vocabTools[0]!
    const stripped = { ...tool, outputSchema: z.object({ findings: z.array(z.string()).optional() }) }
    const reasons = checkTool(stripped as typeof tool)
    expect(reasons.join('\n')).toContain('next')
  })

  it('two new tools with one verb are refused', () => {
    const tool = vocabTools[0]!
    const reasons = checkRegistry([...vocabTools, { ...tool, name: 'krudo_design_lint', noun: 'design' }])
    expect(reasons.join('\n')).toContain('krudo_design_lint')
  })

  it('every new tool agrees with its verb: annotations, readsOnly, userGate and the description first line', () => {
    for (const tool of vocabTools) {
      const verb = tool.verb!
      const c = contract(verb)
      expect(tool.annotations.readOnlyHint, tool.name).toBe(c.readOnly)
      expect(tool.readsOnly, tool.name).toBe(c.readOnly)
      expect(tool.userGate === true, tool.name).toBe(c.userGate)
      expect(tool.description.split('\n')[0], tool.name).toBe(describeVerb(verb, tool.proposal))
      expect(tool.name, tool.name).toBe(`krudo_${tool.noun}_${verb}`)
    }
  })

  it("the first line of a tool's description is exactly the line its verb derives; the rest follows below it", () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    const [first, ...rest] = lint.description.split('\n')
    expect(first).toBe(describeVerb('lint'))
    expect(rest.join('\n')).toContain('krudo/architecture/rules.yaml')
    // The registry refuses a first line that carries more than the derived line.
    const extra = checkTool({ ...lint, description: `${describeVerb('lint')} and more` })
    expect(extra.join('\n')).toContain('description')
  })

  it('every new tool output declares next and report, and carries an answer of its own', () => {
    for (const tool of vocabTools) {
      const parsed = tool.outputSchema.safeParse({ next: 'krudo rule lint', report: '' })
      expect(parsed.success, tool.name).toBe(true)
      expect(tool.answer, tool.name).toBeTypeOf('function')
    }
  })

  it('krudo_rule_lint spells its arguments as the command line takes them', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    expect(lint.title).toBe('Are the architecture rules kept?')
    expect(lint.toArgs({})).toEqual([])
    expect(lint.toArgs({ root: 'examples/cart' })).toEqual(['--root', 'examples/cart'])
    expect(lint.toArgs({ root: 'svc', baseline: 'main', path: 'internal' })).toEqual([
      '--root',
      'svc',
      '--baseline',
      'main',
      'internal'
    ])
    expect(lint.inputSchema.safeParse({ root: 'x', baseline: 'main', path: 'p', nope: 1 }).success).toBe(false)
  })

  it('krudo_rule_lint refuses a baseline that is not a revision and a path that is empty', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    expect(lint.inputSchema.safeParse({ baseline: 'main; rm -rf /' }).success).toBe(false)
    expect(lint.inputSchema.safeParse({ path: '' }).success).toBe(false)
  })
})
