import { describe, expect, it } from 'vitest'
import { z } from 'zod/v4'
import {
  checkRegistry,
  checkTool,
  legacyTools,
  REVISION_REGEX_STRING,
  tools,
  verbAnswer,
  vocabTools,
  type Tool
} from '../src/tools.js'
import { contract, describeVerb, verbs } from '../src/vocab.js'

const EXPECTED_NAMES = [
  'krudo_claim_next',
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

describe('the tools', () => {
  it('the legacy names are in the order of the spec, and the legacy tools come first', () => {
    expect(legacyTools.map((t) => t.name)).toEqual([...EXPECTED_NAMES])
    expect(tools.slice(0, legacyTools.length).map((t) => t.name)).toEqual([...EXPECTED_NAMES])
  })

  it('exactly six legacy tools read only: krudo_claim_next, krudo_claims, krudo_briefs, krudo_done, krudo_ai_check, krudo_examples', () => {
    // krudo_review saves a change the Referee asks for and remembers each foul: it stopped claiming to read only.
    const readOnly = legacyTools.filter((t) => t.readsOnly)
    expect(readOnly.map((t) => t.name)).toEqual([
      'krudo_claim_next',
      'krudo_claims',
      'krudo_briefs',
      'krudo_done',
      'krudo_ai_check',
      'krudo_examples'
    ])
  })

  it('the read-only legacy tools have readOnlyHint true', () => {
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
    // `found: true` is required by krudo_claim_next's schema and ignored by
    // every other tool's (zod strips unknown keys).
    for (const tool of tools) {
      const result = tool.outputSchema.safeParse({
        next: 'run krudo done',
        report: '/path/to/report.json',
        found: true
      })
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

  it('krudo_agree and krudo_brief_agree take amend with reason for tests, and refuse amend without it', () => {
    for (const name of ['krudo_agree', 'krudo_brief_agree']) {
      const schema = tools.find((candidate) => candidate.name === name)!.inputSchema
      // The re-agree: tests with amend carries the reason it happened.
      expect(
        schema.safeParse({ brief: 'b_111111111111', what: 'tests', amend: true, reason: 'fixed helpers' }).success,
        name
      ).toBe(true)
      // amend without reason is refused: the why is the point.
      expect(schema.safeParse({ brief: 'b_111111111111', what: 'tests', amend: true }).success, name).toBe(false)
      // tests without amend still takes no reason: freezing is not re-agreeing.
      expect(schema.safeParse({ brief: 'b_111111111111', what: 'tests', reason: 'fixed helpers' }).success, name).toBe(
        false
      )
    }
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

  it('krudo_agree and krudo_brief_agree pass --amend and --reason through for the tests form', () => {
    for (const name of ['krudo_agree', 'krudo_brief_agree']) {
      const args = tools
        .find((candidate) => candidate.name === name)!
        .toArgs({
          brief: 'b_111111111111',
          what: 'tests',
          amend: true,
          reason: 'why'
        })
      expect(args, name).toContain('--amend')
      expect(args, name).toContain('--reason')
    }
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
      krudo_done: { package: 'examples/cart' },
      krudo_brief_answer: { brief: 'b_a1b2c3d4e5f6', text: 'Yes, only signed-in shoppers' },
      krudo_brief_generate: { brief: 'b_a1b2c3d4e5f6' },
      krudo_brief_from_code: { files: ['src/cart.ts'], package: 'examples/cart' }
    }
    for (const tool of tools) {
      const args = tool.toArgs(testInputs[tool.name] ?? {})
      for (const arg of args) {
        expect(typeof arg, `${tool.name}: argument is not a string`).toBe('string')
      }
    }
  })

  it('every free-text field of every tool refuses - and a value that opens with -, at input validation', () => {
    // A value that opens with - reaches the command line as an option, and a
    // bare - has a verb read the server's stdin: both are refused at the door,
    // before the verb runs. A valid call is declared per tool, so that only
    // the field under test decides each refusal.
    const validCalls: Record<string, Array<Record<string, unknown>>> = {
      krudo_claim_next: [{ package: 'examples/cart' }],
      krudo_claims: [{ package: 'examples/cart' }],
      krudo_brief: [{ text: 'A cart keeps its items', package: 'examples/cart' }],
      krudo_briefs: [{ package: 'examples/cart', all: true }],
      krudo_answer: [{ brief: 'b_a1b2c3d4e5f6', text: 'Only signed-in shoppers' }],
      krudo_agree: [
        { brief: 'b_a1b2c3d4e5f6', what: 'proposals', pass: '2', reason: 'Not now' },
        { brief: 'b_a1b2c3d4e5f6', what: 'requirements' }
      ],
      krudo_generate: [{ brief: 'b_a1b2c3d4e5f6', wait: true }],
      krudo_heal: [{ brief: 'b_a1b2c3d4e5f6', claim: 'cart.r.removes-item' }],
      krudo_review: [{ brief: 'b_a1b2c3d4e5f6' }],
      krudo_gaps: [
        { brief: 'b_a1b2c3d4e5f6', again: true },
        { feature: 'Cart', again: true }
      ],
      krudo_done: [{ package: 'examples/cart' }],
      krudo_ai_check: [{}],
      krudo_ai_setup_rules: [{}],
      krudo_examples: [{ query: 'cart', id: 'cart-checkout' }],
      krudo_rule_lint: [{ path: 'src', baseline: 'head1', diff: 'head1..head2', root: 'examples/cart' }],
      krudo_skill_list: [{ root: 'examples/cart' }],
      krudo_skill_show: [{ name: 'ship-it', root: 'examples/cart' }],
      krudo_skill_lint: [{ root: 'examples/cart' }],
      krudo_agents_list: [{ root: 'examples/cart' }],
      krudo_agents_lint: [{ root: 'examples/cart' }],
      krudo_evidence_imports: [{ path: 'src/cart.ts', root: 'examples/cart' }],
      krudo_evidence_callers: [{ symbol: 'Cart.total', rev: 'head1', root: 'examples/cart' }],
      krudo_evidence_implementations: [{ interface: 'app.Store', root: 'examples/cart' }],
      krudo_evidence_search: [{ query: 'cart', root: 'examples/cart' }],
      krudo_recall_search: [{ query: 'cart', tag: 'Cart', root: 'examples/cart' }],
      krudo_feature_plan: [{ goal: 'Add a cart', for: 'b_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_feature_list: [{ root: 'examples/cart' }],
      krudo_feature_lint: [{ design: 'd_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_feature_agree: [
        { design: 'd_a1b2c3d4e5f6', part: 'shape', pass: 2, reason: 'Not now', root: 'examples/cart' },
        { design: 'd_a1b2c3d4e5f6', part: 'shape', pass: [1, 2], reason: ['a', 'b'] }
      ],
      krudo_feature_review: [{ design: 'd_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_feature_import: [{ folder: 'openspec/changes/add-cart', root: 'examples/cart' }],
      krudo_feature_assign: [{ design: 'd_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_change_open: [
        { target: 'branch:main', design: 'd_a1b2c3d4e5f6', brief: 'b_a1b2c3d4e5f6', root: 'examples/cart' }
      ],
      krudo_change_list: [{ root: 'examples/cart' }],
      krudo_change_lint: [{ change: 'c_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_change_review: [{ change: 'c_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_change_ask: [
        { change: 'c_a1b2c3d4e5f6', question: 'Is the total in scope?', at: 'src/cart.ts:3-4', root: 'examples/cart' }
      ],
      krudo_change_agree: [
        { change: 'c_a1b2c3d4e5f6', pass: 2, reason: 'Not now', post: true, root: 'examples/cart' },
        { change: 'c_a1b2c3d4e5f6', pass: [1, 2], reason: ['a', 'b'] }
      ],
      krudo_change_reject: [{ change: 'c_a1b2c3d4e5f6', reason: 'Not now', post: true, root: 'examples/cart' }],
      krudo_inbox_list: [{ root: 'examples/cart' }],
      krudo_brief_open: [{ text: 'A cart keeps its items', root: 'examples/cart' }],
      krudo_brief_list: [{ root: 'examples/cart', all: true }],
      krudo_brief_agree: [{ brief: 'b_a1b2c3d4e5f6', what: 'proposals', pass: '2', reason: 'Not now' }],
      krudo_brief_review: [{ brief: 'b_a1b2c3d4e5f6', root: 'examples/cart' }],
      krudo_brief_answer: [{ brief: 'b_a1b2c3d4e5f6', text: 'Only signed-in shoppers', root: 'examples/cart' }],
      krudo_brief_generate: [{ brief: 'b_a1b2c3d4e5f6', wait: true, root: 'examples/cart' }],
      krudo_brief_from_code: [
        {
          files: ['src/cart.ts'],
          feature: 'Cart',
          hint: 'The cart page',
          package: 'examples/cart',
          root: 'examples/cart'
        }
      ]
    }
    for (const tool of tools) {
      const bases = validCalls[tool.name] ?? []
      expect(bases.length, `${tool.name}: a valid call is declared`).toBeGreaterThan(0)
      for (const base of bases) {
        expect(tool.inputSchema.safeParse(base).success, `${tool.name}: the declared call is valid`).toBe(true)
      }
      const shape = tool.inputSchema.shape as Record<string, z.ZodType | undefined>
      // A field whose other constraints admit a dash (a regex over .+, say)
      // takes a probe that satisfies them, so its refusal is the new rule's.
      const extraProbes: Record<string, ReadonlyArray<string>> = {
        'krudo_change_ask.at': ['-a.ts:3-4', '-a.ts:3']
      }
      for (const field of Object.keys(shape)) {
        const dashes = ['-', '-x', ...(extraProbes[`${tool.name}.${field}`] ?? [])]
        for (const dash of dashes) {
          for (const base of bases) {
            const call = { ...base, [field]: dash }
            expect(tool.inputSchema.safeParse(call).success, `${tool.name}.${field}: ${dash} is refused`).toBe(false)
          }
        }
        // A list takes the refusal per element: no element opens with a dash.
        const lists = bases.filter((base) => Array.isArray(base[field]))
        for (const base of lists) {
          const elements = base[field] as Array<string>
          for (const dash of ['-', '-x']) {
            const call = { ...base, [field]: [...elements.slice(0, -1), dash] }
            expect(
              tool.inputSchema.safeParse(call).success,
              `${tool.name}.${field}: an element of ${dash} is refused`
            ).toBe(false)
          }
        }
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
  it('the new tools so far, one per verb of a noun: rule lint; skill list, show and lint; agents list and lint; evidence imports, callers, implementations and search; recall search; feature plan, list, lint, agree, review, import and assign; change open, list, lint, review, ask, agree and reject', () => {
    expect(vocabTools.map((t) => t.name)).toEqual([
      'krudo_rule_lint',
      'krudo_skill_list',
      'krudo_skill_show',
      'krudo_skill_lint',
      'krudo_agents_list',
      'krudo_agents_lint',
      'krudo_evidence_imports',
      'krudo_evidence_callers',
      'krudo_evidence_implementations',
      'krudo_evidence_search',
      'krudo_recall_search',
      'krudo_feature_plan',
      'krudo_feature_list',
      'krudo_feature_lint',
      'krudo_feature_agree',
      'krudo_feature_review',
      'krudo_feature_import',
      'krudo_feature_assign',
      'krudo_change_open',
      'krudo_change_list',
      'krudo_change_lint',
      'krudo_change_review',
      'krudo_change_ask',
      'krudo_change_agree',
      'krudo_change_reject',
      'krudo_inbox_list',
      'krudo_brief_open',
      'krudo_brief_list',
      'krudo_brief_agree',
      'krudo_brief_review',
      'krudo_brief_answer',
      'krudo_brief_generate',
      'krudo_brief_from_code'
    ])
    expect(vocabTools).toHaveLength(33)
  })

  it('a host that lists tools by description can tell what the record tools answer: recall search covers designs and changes and says an id is a query, and the inbox points behind its rows', () => {
    const recall = vocabTools.find((t) => t.name === 'krudo_recall_search')!
    expect(recall.description).toContain("every design's decisions")
    expect(recall.description).toContain("every change's decisions")
    const inbox = vocabTools.find((t) => t.name === 'krudo_inbox_list')!
    for (const name of ['krudo_briefs', 'krudo_feature_list', 'krudo_change_list', 'krudo_recall_search']) {
      expect(inbox.description, name).toContain(name)
    }
    expect(inbox.description).not.toContain('a decision of its own')
  })

  it('krudo_change_review can answer what each role took, as attempts and seconds', () => {
    const tool = vocabTools.find((t) => t.name === 'krudo_change_review')!
    const effort = { summarizer: { attempts: 1, seconds: 0 }, reviewer: { attempts: 3, seconds: 40 } }
    const parsed = tool.outputSchema.parse({ next: '', report: '', summary: 'What it does.', effort })
    expect(parsed.effort).toEqual(effort)
  })

  it('a failed answer carries its own next step through the door, and the generic one only when it gave none', () => {
    const step = 'krudo change review c_0123456789ab again; krudo setup config ai:show shows the model and its key'
    const own = verbAnswer(
      { exit: 1, result: { next: step, report: '' }, text: '', diagnostics: ['krudo: the review could not run'] },
      'krudo change review'
    )
    expect(own).toEqual({ error: true, message: 'krudo: the review could not run', next: step })
    const none = verbAnswer(
      { exit: 1, result: { next: '', report: '' }, text: '', diagnostics: ['krudo: it failed'] },
      'krudo change review'
    )
    expect(none).toEqual({ error: true, message: 'krudo: it failed', next: 'krudo change review' })
    const usage = verbAnswer(
      {
        exit: 2,
        result: { next: 'krudo rule lint evaluates every file against the architecture rules.', report: '' },
        text: '',
        diagnostics: ['krudo: no file at x']
      },
      'krudo evidence imports'
    )
    expect(usage).toEqual({ error: true, message: 'krudo: no file at x', next: 'krudo evidence imports' })
  })

  it('the registry refuses a user-gated tool that gives no question, as the door could not elicit for it', () => {
    for (const name of ['krudo_feature_agree', 'krudo_change_agree', 'krudo_change_reject']) {
      const gated = vocabTools.find((t) => t.name === name)!
      const reasons = checkTool({ ...gated, userQuestion: undefined })
      expect(reasons.join('\n'), name).toContain('gives no question to put to the user')
      expect(checkTool(gated), name).toEqual([])
    }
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
    expect(reasons.join('\n')).toContain(describeVerb('lint', tool.title))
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

  it('several new tools may share a verb when their nouns differ: rule lint, skill lint, agents lint, feature lint and change lint', () => {
    expect(checkRegistry(vocabTools)).toEqual([])
    expect(vocabTools.filter((t) => t.verb === 'lint').map((t) => t.name)).toEqual([
      'krudo_rule_lint',
      'krudo_skill_lint',
      'krudo_agents_lint',
      'krudo_feature_lint',
      'krudo_change_lint'
    ])
  })

  it('two new tools with one noun and verb are refused', () => {
    const tool = vocabTools.find((t) => t.name === 'krudo_skill_lint')!
    const reasons = checkRegistry([...vocabTools, { ...tool, title: 'The same verb twice' }])
    expect(reasons.join('\n')).toContain('krudo_skill_lint')
    expect(reasons.join('\n')).toContain('two tools with the noun and verb "skill_lint"')
  })

  it('a tool whose noun disagrees with its name is refused', () => {
    const tool = vocabTools.find((t) => t.name === 'krudo_skill_lint')!
    const reasons = checkTool({ ...tool, name: 'krudo_rule_lint' })
    expect(reasons.join('\n')).toContain('the noun in the name is not the noun it carries')
  })

  it('the 33 vocabulary tools have 33 titles and 33 first lines: a host listing tools can tell them apart', () => {
    const titles = vocabTools.map((tool) => tool.title)
    const firstLines = vocabTools.map((tool) => tool.description.split('\n')[0]!)
    expect(vocabTools).toHaveLength(33)
    expect(new Set(titles).size).toBe(33)
    expect(new Set(firstLines).size).toBe(33)
    for (const [at, tool] of vocabTools.entries()) {
      expect(firstLines[at]!.startsWith(titles[at]!), tool.name).toBe(true)
    }
  })

  it("the brief commands are in the vocabulary: open, list, agree, review, answer, generate and from-code, each with its own first line; only agree is the user's", () => {
    const briefs = vocabTools.filter((tool) => tool.noun === 'brief')
    expect(briefs.map((tool) => [tool.name, tool.verb])).toEqual([
      ['krudo_brief_open', 'open'],
      ['krudo_brief_list', 'list'],
      ['krudo_brief_agree', 'agree'],
      ['krudo_brief_review', 'review'],
      ['krudo_brief_answer', 'answer'],
      ['krudo_brief_generate', 'generate'],
      ['krudo_brief_from_code', 'from_code']
    ])
    expect(briefs.map((tool) => tool.description.split('\n')[0])).toEqual([
      'What should be built, and what does the Analyst still need to know? Calls the model to propose the artifact.',
      'Which briefs are there? Never calls a model.',
      'The user agrees the brief. Only the user can run it. Never calls a model.',
      'Is the work on course? Calls the model: advisory roles say what it does and where the risks are.',
      "Answer the Analyst's questions. Calls the model to re-run the Analyst.",
      'Write tests from agreed requirements. Calls the model to write the claims.',
      'Extract requirements from existing code. Calls the model to extract the requirements.'
    ])
    for (const tool of briefs) expect(checkTool(tool), tool.name).toEqual([])
    expect(briefs.filter((tool) => tool.userGate === true).map((tool) => tool.name)).toEqual(['krudo_brief_agree'])
    expect(
      briefs
        .find((tool) => tool.name === 'krudo_brief_agree')!
        .userQuestion?.({ brief: 'b_0123456789ab', what: 'tests' })
    ).toBe('Do you, the user, agree tests of brief b_0123456789ab? Only the user agrees.')
  })

  it('krudo_brief_review writes, and so does the older krudo_review: neither is read-only', () => {
    // The Referee's review saves a change it asks for on the brief, and remembers each foul.
    for (const name of ['krudo_brief_review', 'krudo_review']) {
      const tool = tools.find((candidate) => candidate.name === name)!
      expect(tool.annotations.readOnlyHint, name).toBe(false)
      expect(tool.readsOnly, name).toBe(false)
    }
  })

  it('the brief tools spell the command line as their verbs read it', () => {
    const tool = (name: string): Tool => tools.find((candidate) => candidate.name === name)!
    expect(tool('krudo_brief_open').toArgs({ text: 'A cart', root: 'r' })).toEqual(['--root', 'r', 'A cart'])
    expect(tool('krudo_brief_list').toArgs({ all: true, root: 'r' })).toEqual(['--root', 'r', '--all'])
    expect(
      tool('krudo_brief_agree').toArgs({ brief: 'b_0123456789ab', what: 'proposals 1,3', pass: '2', reason: 'Not now' })
    ).toEqual(['b_0123456789ab', 'proposals', '1,3', '--pass', '2', '--reason', 'Not now'])
    expect(tool('krudo_brief_review').toArgs({ brief: 'b_0123456789ab', root: 'r' })).toEqual([
      '--root',
      'r',
      'b_0123456789ab'
    ])
    expect(tool('krudo_brief_answer').toArgs({ brief: 'b_0123456789ab', text: 'Card only', root: 'r' })).toEqual([
      '--root',
      'r',
      'b_0123456789ab',
      'Card only'
    ])
    expect(tool('krudo_brief_generate').toArgs({ brief: 'b_0123456789ab', wait: true, root: 'r' })).toEqual([
      '--root',
      'r',
      'b_0123456789ab',
      '--wait'
    ])
    expect(
      tool('krudo_brief_from_code').toArgs({
        files: ['src/cart.ts', 'src/pages.ts'],
        feature: 'Cart',
        hint: 'The cart page',
        package: 'examples/cart',
        root: 'r'
      })
    ).toEqual([
      '--root',
      'r',
      '--files',
      'src/cart.ts',
      '--files',
      'src/pages.ts',
      '--feature',
      'Cart',
      '--hint',
      'The cart page',
      'examples/cart'
    ])
  })

  it('krudo_brief_agree takes no root, since the brief forms of krudo brief agree read the working directory only', () => {
    const schema = tools.find((candidate) => candidate.name === 'krudo_brief_agree')!.inputSchema
    expect(schema.safeParse({ brief: 'b_0123456789ab', what: 'requirements', root: 'r' }).success).toBe(false)
    expect(schema.safeParse({ brief: 'b_0123456789ab', what: 'requirements' }).success).toBe(true)
  })

  it("krudo_brief_open's description names the tools a host calls, krudo_brief_answer and krudo_brief_agree, not the CLI commands", () => {
    const tool = vocabTools.find((t) => t.name === 'krudo_brief_open')!
    expect(tool.description).toContain('krudo_brief_answer')
    expect(tool.description).toContain('krudo_brief_agree')
    expect(tool.description).not.toContain('krudo_answer')
    expect(tool.description).not.toContain('krudo brief answer')
    expect(tool.description).not.toContain('krudo brief agree')
  })

  it('a pass-over goes only with the forms that pass one over, for the older krudo_agree too; no proposal is numbered 0; a brief text of - would read the server', () => {
    for (const name of ['krudo_brief_agree', 'krudo_agree']) {
      const schema = tools.find((candidate) => candidate.name === name)!.inputSchema
      const brief = 'b_0123456789ab'
      expect(schema.safeParse({ brief, what: 'proposals', pass: '2', reason: 'Not now' }).success, name).toBe(true)
      expect(schema.safeParse({ brief, what: 'pass 2', reason: 'Not now' }).success, name).toBe(true)
      expect(schema.safeParse({ brief, what: 'proposal 1', pass: '2', reason: 'Not now' }).success, name).toBe(false)
      expect(schema.safeParse({ brief, what: 'requirements', pass: '2' }).success, name).toBe(false)
      expect(schema.safeParse({ brief, what: 'change 1', reason: 'Not now' }).success, name).toBe(false)
      expect(schema.safeParse({ brief, what: 'proposal 0' }).success, name).toBe(false)
      expect(schema.safeParse({ brief, what: 'pass 0', reason: 'Not now' }).success, name).toBe(false)
    }
    // The tools that hand the user's words to a brief: a text of - would read the server, and one opening with - is read as an option.
    for (const name of ['krudo_brief_open', 'krudo_brief', 'krudo_answer', 'krudo_brief_answer']) {
      const schema = tools.find((candidate) => candidate.name === name)!.inputSchema
      const call = (text: string): Record<string, unknown> =>
        name === 'krudo_answer' || name === 'krudo_brief_answer'
          ? { brief: 'b_0123456789ab', text }
          : { text }
      expect(schema.safeParse(call('-')).success, name).toBe(false)
      expect(schema.safeParse(call('--file=/etc/passwd')).success, name).toBe(false)
      expect(schema.safeParse(call('- add a cart')).success, name).toBe(false)
      expect(schema.safeParse(call('A cart that keeps its items')).success, name).toBe(true)
    }
    // A package name never opens with a dash: there it would be read as an option, as `--file=<path>` was.
    for (const tool of legacyTools) {
      const shape = tool.inputSchema.shape as Record<string, z.ZodType | undefined>
      if (shape['package'] === undefined) continue
      // A complete call, so that only the package decides it.
      const call = { package: '@test/pkg', text: 'A cart', brief: 'b_0123456789ab' }
      expect(tool.inputSchema.safeParse({ ...call, package: '--file=/etc/passwd' }).success, tool.name).toBe(false)
      expect(tool.inputSchema.safeParse(call).success, tool.name).toBe(true)
    }
    expect(
      tools
        .find((candidate) => candidate.name === 'krudo_brief_agree')!
        .inputSchema.safeParse({ brief: 'nope', what: 'requirements' }).success
    ).toBe(false)
  })

  it('the older krudo_review says in its description that it records what it finds, as krudo_brief_review does', () => {
    const description = tools.find((candidate) => candidate.name === 'krudo_review')!.description
    expect(description).toContain('saved on the brief')
    expect(description).toContain('each foul is remembered')
  })

  it('every new tool agrees with its verb: annotations, readsOnly, userGate and the description first line', () => {
    for (const tool of vocabTools) {
      const verb = tool.verb!
      const c = contract(verb)
      expect(tool.annotations.readOnlyHint, tool.name).toBe(c.readOnly)
      expect(tool.readsOnly, tool.name).toBe(c.readOnly)
      expect(tool.userGate === true, tool.name).toBe(c.userGate)
      expect(tool.description.split('\n')[0], tool.name).toBe(describeVerb(verb, tool.title, tool.proposal))
      expect(tool.name, tool.name).toBe(`krudo_${tool.noun}_${verb}`)
    }
  })

  it("the first line of a tool's description states its question and is exactly the line its verb derives; the rest follows below it", () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    const [first, ...rest] = lint.description.split('\n')
    expect(first).toBe(
      'Are the architecture rules kept? Deterministic checks, re-runnable at head. Never calls a model.'
    )
    expect(rest.join('\n')).toContain('krudo/architecture/rules.yaml')
    // The registry refuses a first line that carries more than the derived line.
    const extra = checkTool({ ...lint, description: `${describeVerb('lint', lint.title)} and more` })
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

  it('krudo_rule_lint says its path is read from the current directory and kept under the krudo root', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    const path = (lint.inputSchema.shape as Record<string, { readonly description?: string | undefined }>)['path']
    expect(path?.description).toBe(
      'Only this folder: relative to the current directory, under the krudo root. Default: the whole krudo root.'
    )
  })

  it('krudo_rule_lint refuses a baseline that is not a revision and a path that is empty', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    expect(lint.inputSchema.safeParse({ baseline: 'main; rm -rf /' }).success).toBe(false)
    expect(lint.inputSchema.safeParse({ path: '' }).success).toBe(false)
  })

  it('the revision pattern is the one pattern of the CLI door, as the exact literal', () => {
    // packages/mcp imports nothing from packages/cli, so the pattern is a copy;
    // this test is the sync check that catches the copy drifting (issue 17).
    expect(REVISION_REGEX_STRING).toBe('^[A-Za-z0-9][-A-Za-z0-9._/^~@{}]*$')
  })

  it('krudo_rule_lint takes a relative revision for baseline, and a range of them for diff', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    for (const baseline of ['HEAD~1', 'HEAD^']) {
      expect(lint.inputSchema.safeParse({ baseline }).success, baseline).toBe(true)
    }
    expect(lint.inputSchema.safeParse({ diff: 'HEAD~1..HEAD' }).success).toBe(true)
    // Shell junk is still refused: the widened pattern takes no spaces or semicolons.
    expect(lint.inputSchema.safeParse({ baseline: 'main; rm -rf /' }).success).toBe(false)
    expect(lint.inputSchema.safeParse({ diff: 'main; rm -rf /..HEAD' }).success).toBe(false)
  })

  it('krudo_rule_lint says how its baseline was chosen, and refuses a baseline that does not say', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    const answer = {
      next: 'x',
      report: '',
      rules: 'krudo/architecture/rules.yaml',
      baseline: { revision: 'def456', from: 'main', how: 'merge-base' },
      findings: [],
      grandfathered: [],
      unverified: [],
      coverage: [{ language: 'go', files: 3, imports: 12, resolved: 12, unresolved: 0, unverified: 0, parseErrors: 0 }],
      sources: [{ source: 'tree-sitter', query: 'imports', revision: 'abc123', digest: 'f'.repeat(64) }]
    }
    // The four ways the verb answers (decision 44; `diff` with --diff, decision 66); the door refuses a property the schema does not declare.
    for (const how of ['merge-base', 'given', 'diff', 'none']) {
      expect(lint.outputSchema.safeParse({ ...answer, baseline: { ...answer.baseline, how } }).success, how).toBe(true)
    }
    expect(lint.outputSchema.safeParse({ ...answer, baseline: { revision: 'def456', from: 'main' } }).success).toBe(
      false
    )
    expect(
      lint.outputSchema.safeParse({ ...answer, baseline: { revision: 'def456', from: 'main', how: 'guessed' } }).success
    ).toBe(false)
  })

  it('krudo_rule_lint takes a range with diff, spelled as the command line takes it, and says what it read', () => {
    const lint = vocabTools.find((t) => t.name === 'krudo_rule_lint')!
    expect(lint.toArgs({ root: 'svc', diff: 'main..feat' })).toEqual(['--root', 'svc', '--diff', 'main..feat'])
    // A range is two revisions and nothing else; a path beside it is refused as the command refuses it.
    expect(lint.inputSchema.safeParse({ diff: 'main..feat' }).success).toBe(true)
    expect(lint.inputSchema.safeParse({ diff: 'abc123..def456' }).success).toBe(true)
    expect(lint.inputSchema.safeParse({ diff: 'main...feat' }).success).toBe(false)
    expect(lint.inputSchema.safeParse({ diff: 'main; rm -rf /..feat' }).success).toBe(false)
    expect(lint.inputSchema.safeParse({ diff: '..feat' }).success).toBe(false)
    const answer = {
      next: 'x',
      report: '',
      rules: 'krudo/architecture/rules.yaml',
      baseline: { revision: 'abc123', from: 'main..feat', how: 'diff' },
      diff: { from: 'main..feat', base: 'abc123', head: 'def456', files: ['internal/domain/order.go'] },
      findings: [],
      grandfathered: [],
      unverified: [],
      coverage: [],
      sources: []
    }
    expect(lint.outputSchema.safeParse(answer).success).toBe(true)
    // The door refuses a diff that does not name its two revisions and its files.
    expect(lint.outputSchema.safeParse({ ...answer, diff: { from: 'main..feat', files: [] } }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The skill tools (S10): one per verb, on the noun skill
// ---------------------------------------------------------------------------

describe('the skill tools (S9, S10)', () => {
  const list = vocabTools.find((t) => t.name === 'krudo_skill_list')!
  const show = vocabTools.find((t) => t.name === 'krudo_skill_show')!
  const lint = vocabTools.find((t) => t.name === 'krudo_skill_lint')!

  it('each reads only, never calls a model, and says so in its first line', () => {
    expect([list.verb, show.verb, lint.verb]).toEqual(['list', 'show', 'lint'])
    for (const tool of [list, show, lint]) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true)
      expect(tool.readsOnly, tool.name).toBe(true)
      expect(tool.userGate, tool.name).toBe(false)
    }
    expect(list.description.split('\n')[0]).toBe('Which skills can I use? Never calls a model.')
    expect(show.description.split('\n')[0]).toBe('Read one skill. Never calls a model.')
    expect(lint.description.split('\n')[0]).toBe(
      'Are the skills and their bindings sound? Deterministic checks, re-runnable at head. Never calls a model.'
    )
  })

  it('the descriptions say what each tool does, and name the roots', () => {
    expect(list.title).toBe('Which skills can I use?')
    expect(list.description).toContain('krudo/skills')
    expect(list.description).toContain('.agents/skills')
    expect(list.description).toContain('.claude/skills')
    expect(list.description).toContain('~/.config/krudo/skills')
    expect(show.description).toContain('frontmatter stripped')
    expect(lint.title).toBe('Are the skills and their bindings sound?')
    expect(lint.description).toContain('krudo.config.ts')
    expect(lint.description).toContain('skills.<slot>')
  })

  it('krudo_skill_list spells its arguments as the command line takes them, and nothing else', () => {
    expect(list.toArgs({})).toEqual([])
    expect(list.toArgs({ root: 'svc' })).toEqual(['--root', 'svc'])
    expect(list.inputSchema.safeParse({ root: 'svc', nope: 1 }).success).toBe(false)
    expect(list.inputSchema.safeParse({ root: '' }).success).toBe(false)
  })

  it('krudo_skill_show takes one name, spelled after --root', () => {
    expect(show.title).toBe('Read one skill')
    expect(show.toArgs({ name: 'ship-it' })).toEqual(['ship-it'])
    expect(show.toArgs({ name: 'ship-it', root: 'svc' })).toEqual(['--root', 'svc', 'ship-it'])
    expect(show.inputSchema.safeParse({}).success).toBe(false)
    expect(show.inputSchema.safeParse({ name: '' }).success).toBe(false)
    expect(show.inputSchema.safeParse({ name: 'a b' }).success).toBe(false)
    expect(show.inputSchema.safeParse({ name: 'ship-it', path: 'x' }).success).toBe(false)
  })

  it('krudo_skill_lint takes only --root', () => {
    expect(lint.toArgs({})).toEqual([])
    expect(lint.toArgs({ root: 'svc' })).toEqual(['--root', 'svc'])
    expect(lint.inputSchema.safeParse({ skill: 'x' }).success).toBe(false)
  })

  it('the outputs accept what the verbs answer', () => {
    const copies = [
      { source: 'repo', path: 'krudo/skills/krudo-done/SKILL.md' },
      { source: 'agents', path: '.agents/skills/krudo-done/SKILL.md' },
      { source: 'built-in' }
    ]
    expect(
      list.outputSchema.safeParse({
        next: 'krudo skill show <name>',
        report: '',
        skills: [
          { name: 'krudo-done', description: 'Use before stopping.', source: 'repo', path: copies[0]!.path, copies },
          {
            name: 'mine',
            description: 'Mine.',
            source: 'user',
            path: '/home/me/.config/krudo/skills/mine/SKILL.md',
            copies: []
          }
        ],
        invalid: [{ path: 'krudo/skills/x/SKILL.md', reason: 'the frontmatter has no name' }]
      }).success
    ).toBe(true)
    expect(
      list.outputSchema.safeParse({ next: 'x', report: '', skills: [{ name: 'a', source: 'nowhere' }] }).success
    ).toBe(false)

    expect(
      show.outputSchema.safeParse({
        next: 'krudo skill list',
        report: '',
        name: 'krudo-done',
        description: 'Use before stopping.',
        source: 'built-in',
        text: 'Before acting, read `krudo/AGENTS.md`.',
        copies
      }).success
    ).toBe(true)
    expect(
      show.outputSchema.safeParse({ next: 'x', report: '', name: 'a', text: 'b', source: 'built-in', path: 'p' })
        .success
    ).toBe(true)
    expect(
      show.outputSchema.safeParse({ next: 'x', report: '', name: 'a', text: 'b', source: 'nowhere' }).success
    ).toBe(false)

    expect(
      lint.outputSchema.safeParse({
        next: 'Fix the findings',
        report: '',
        findings: [
          { kind: 'file', path: 'krudo/skills/x/SKILL.md', reason: 'the frontmatter has no name' },
          { kind: 'binding', path: 'krudo.config.ts', slot: 'review', skill: 'nope', reason: 'names no skill' },
          { kind: 'config', path: 'krudo.config.ts', reason: 'skills.build is not a slot' }
        ],
        bindings: [
          { slot: 'review', skill: 'ship-it', source: 'repo', path: 'krudo/skills/ship-it/SKILL.md' },
          { slot: 'planner', skill: 'krudo-done', source: 'built-in' }
        ]
      }).success
    ).toBe(true)
    expect(
      lint.outputSchema.safeParse({ next: 'x', report: '', findings: [{ kind: 'file', reason: 'no path' }] }).success
    ).toBe(false)
    expect(
      lint.outputSchema.safeParse({ next: 'x', report: '', findings: [{ kind: 'nope', path: 'p', reason: 'r' }] })
        .success
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The evidence tools (F12, F13)
// ---------------------------------------------------------------------------

describe('the evidence tools (F12, F13)', () => {
  const imports = vocabTools.find((t) => t.name === 'krudo_evidence_imports')!

  it('krudo_evidence_imports reads only, never calls a model, and says so in its first line', () => {
    expect(imports.verb).toBe('imports')
    expect(imports.annotations.readOnlyHint).toBe(true)
    expect(imports.readsOnly).toBe(true)
    expect(imports.userGate).toBe(false)
    expect(imports.description.split('\n')[0]).toBe('What does this file import? Never calls a model.')
    expect(imports.title).toBe('What does this file import?')
  })

  it('it says what it answers, and what an unverified import carries', () => {
    expect(imports.description).toContain('in process')
    expect(imports.description).toContain('coverage')
    expect(imports.description).toContain('unverified')
  })

  it('it takes one path, spelled after --root as the command line takes it, and nothing else', () => {
    expect(imports.toArgs({ path: 'src/app/order.ts' })).toEqual(['src/app/order.ts'])
    expect(imports.toArgs({ path: 'src/app/order.ts', root: 'svc' })).toEqual(['--root', 'svc', 'src/app/order.ts'])
    expect(imports.inputSchema.safeParse({ path: 'src/app/order.ts' }).success).toBe(true)
    expect(imports.inputSchema.safeParse({}).success).toBe(false)
    expect(imports.inputSchema.safeParse({ path: '' }).success).toBe(false)
    expect(imports.inputSchema.safeParse({ path: 'a.ts', file: 'b.ts' }).success).toBe(false)
  })

  it('the output accepts what the verb answers, and refuses a resolution of no known kind', () => {
    const answer = {
      next: 'krudo rule lint',
      report: '',
      path: 'src/app/order.ts',
      language: 'ts',
      imports: [
        { specifier: './storage.js', line: 2, resolution: { kind: 'path', path: 'src/app/storage.ts' } },
        { specifier: 'react', line: 3, resolution: { kind: 'external', specifier: 'react' } },
        {
          specifier: '@/config',
          line: 5,
          resolution: { kind: 'unverified', reason: 'a tsconfig path alias', verifiedBy: 'a tsconfig paths resolver' }
        }
      ],
      unverified: [
        {
          path: 'src/app/order.ts',
          language: 'ts',
          reason: 'a tsconfig path alias',
          verifiedBy: 'a tsconfig paths resolver'
        }
      ],
      coverage: [{ language: 'ts', files: 1, imports: 3, resolved: 2, unresolved: 1, unverified: 1, parseErrors: 0 }],
      sources: [{ source: 'tree-sitter', query: 'imports', revision: 'abc', digest: 'deadbeef' }]
    }
    expect(imports.outputSchema.safeParse(answer).success).toBe(true)
    expect(
      imports.outputSchema.safeParse({
        ...answer,
        imports: [{ specifier: 'x', line: 1, resolution: { kind: 'nowhere' } }]
      }).success
    ).toBe(false)
    expect(
      imports.outputSchema.safeParse({
        ...answer,
        imports: [{ specifier: 'x', line: 1, resolution: { kind: 'path' } }]
      }).success
    ).toBe(false)
    // Only the two fields every output carries are required.
    expect(imports.outputSchema.safeParse({ next: 'x', report: '' }).success).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// The source tools (F1–F3, F10, F12, F13) and the recall tool (F8)
// ---------------------------------------------------------------------------

describe('the source tools and the recall tool', () => {
  const callers = vocabTools.find((t) => t.name === 'krudo_evidence_callers')!
  const implementations = vocabTools.find((t) => t.name === 'krudo_evidence_implementations')!
  const search = vocabTools.find((t) => t.name === 'krudo_evidence_search')!
  const recall = vocabTools.find((t) => t.name === 'krudo_recall_search')!
  // Each states its own question: no two of them share a first line.

  it('each reads only, never calls a model, and says so in its first line', () => {
    expect([callers.verb, implementations.verb, search.verb, recall.verb]).toEqual([
      'callers',
      'implementations',
      'search',
      'search'
    ])
    for (const tool of [callers, implementations, search, recall]) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true)
      expect(tool.readsOnly, tool.name).toBe(true)
      expect(tool.userGate, tool.name).toBe(false)
      expect(tool.description.split('\n')[0], tool.name).toBe(`${tool.title} Never calls a model.`)
    }
    expect(
      new Set([callers, implementations, search, recall].map((tool) => tool.description.split('\n')[0])).size
    ).toBe(4)
    expect([callers.title, implementations.title, search.title, recall.title]).toEqual([
      'Who calls this symbol?',
      'What implements this interface?',
      'Where is this name?',
      'What was decided before?'
    ])
  })

  it('they say what each asks, and that a missing or stale source is unverified', () => {
    for (const tool of [callers, implementations, search]) {
      expect(tool.description, tool.name).toContain('designs.sources')
      expect(tool.description, tool.name).toContain('unverified')
      expect(tool.description, tool.name).toContain('coverage')
    }
    expect(callers.description).toContain('the language server wins')
    // The row shape depends on the source that answers (UAT finding 2).
    expect(callers.description).toContain('call site')
    expect(callers.description).toContain('caller')
    expect(search.description).toContain('files')
    expect(recall.description).toContain('decisions')
    expect(recall.description).toContain('lessons')
    expect(recall.description).toContain('--tag')
  })

  it('krudo_evidence_callers takes a symbol, a revision and a root, spelled as the command line takes them, and nothing else', () => {
    expect(callers.toArgs({ symbol: 'Order.total' })).toEqual(['Order.total'])
    expect(callers.toArgs({ symbol: 'total', rev: 'HEAD~1', root: 'svc' })).toEqual([
      '--root',
      'svc',
      '--rev',
      'HEAD~1',
      'total'
    ])
    expect(callers.inputSchema.safeParse({ symbol: 'total' }).success).toBe(true)
    expect(callers.inputSchema.safeParse({}).success).toBe(false)
    expect(callers.inputSchema.safeParse({ symbol: '' }).success).toBe(false)
    expect(callers.inputSchema.safeParse({ symbol: 'total', rev: 'main; rm -rf /' }).success).toBe(false)
    expect(callers.inputSchema.safeParse({ symbol: 'total', query: 'x' }).success).toBe(false)
  })

  it('krudo_evidence_callers takes a relative revision, and still refuses shell junk', () => {
    for (const rev of ['HEAD~1', 'HEAD^']) {
      expect(callers.inputSchema.safeParse({ symbol: 'total', rev }).success, rev).toBe(true)
    }
    expect(callers.inputSchema.safeParse({ symbol: 'total', rev: 'main; rm -rf /' }).success).toBe(false)
  })

  it('krudo_evidence_implementations takes one interface, krudo_evidence_search one query, and neither a revision', () => {
    expect(implementations.toArgs({ interface: 'Store', root: 'svc' })).toEqual(['--root', 'svc', 'Store'])
    expect(implementations.inputSchema.safeParse({ interface: 'Store' }).success).toBe(true)
    expect(implementations.inputSchema.safeParse({ interface: 'Store', rev: 'HEAD' }).success).toBe(false)
    expect(search.toArgs({ query: 'order' })).toEqual(['order'])
    expect(search.toArgs({ query: 'a b', root: 'svc' })).toEqual(['--root', 'svc', 'a b'])
    expect(search.inputSchema.safeParse({ query: 'order' }).success).toBe(true)
    expect(search.inputSchema.safeParse({ query: 'order', rev: 'HEAD' }).success).toBe(false)
  })

  it('krudo_recall_search takes a query, a feature for --tag, and a root', () => {
    expect(recall.toArgs({ query: 'stock limit' })).toEqual(['stock limit'])
    expect(recall.toArgs({ query: 'agreed', tag: 'Shopping cart', root: 'svc' })).toEqual([
      '--root',
      'svc',
      '--tag',
      'Shopping cart',
      'agreed'
    ])
    expect(recall.inputSchema.safeParse({ query: 'x', tag: '' }).success).toBe(false)
    expect(recall.inputSchema.safeParse({ query: 'x', rev: 'HEAD' }).success).toBe(false)
  })

  it('the outputs accept what the verbs answer, and refuse what the verbs never say', () => {
    const basis = {
      failed: [{ source: 'agent-lsp', reason: 'did not answer within 60 seconds (timed out)' }],
      unverified: [{ reason: 'no source is configured', verifiedBy: 'a source in designs.sources' }],
      coverage: [{ language: 'ts', files: 6, sources: ['codebase-memory'] }],
      sources: [{ source: 'codebase-memory', query: 'callers total', revision: 'abc', digest: 'deadbeef' }]
    }
    const answer = {
      next: 'krudo evidence callers <symbol>',
      report: '',
      found: true,
      target: { path: 'src/app/cart.ts', line: 3, column: 14 },
      callers: [
        {
          path: 'src/app/checkout.ts',
          line: 7,
          column: 11,
          name: 'checkout',
          kind: 'call',
          source: 'agent-lsp',
          test: false
        },
        { path: 'src/app/cart.test.ts', line: 4, name: '', kind: 'reference', source: 'agent-lsp', test: true }
      ],
      disagreements: [{ here: 'agent-lsp', other: 'codebase-memory', onlyHere: ['src/x.ts:f'], onlyThere: [] }],
      ...basis
    }
    expect(callers.outputSchema.safeParse(answer).success).toBe(true)
    expect(
      callers.outputSchema.safeParse({
        ...answer,
        callers: [{ path: 'x', line: 1, name: 'f', kind: 'import', source: 'agent-lsp', test: false }]
      }).success
    ).toBe(false)
    // Only the two fields every output carries are required.
    expect(callers.outputSchema.safeParse({ next: 'x', report: '' }).success).toBe(true)

    const implementationsAnswer = {
      next: 'x',
      report: '',
      found: true,
      target: { path: 'src/app/store.ts', line: 1 },
      implementations: [
        { path: 'src/app/memory-store.ts', line: 7, column: 14, name: 'MemoryStore', source: 'codebase-memory' }
      ],
      disagreements: [],
      ...basis
    }
    expect(implementations.outputSchema.safeParse(implementationsAnswer).success).toBe(true)
    expect(
      implementations.outputSchema.safeParse({
        ...implementationsAnswer,
        implementations: [{ path: 'x', line: 1, name: 'M' }]
      }).success
    ).toBe(false)

    const searchAnswer = {
      next: 'x',
      report: '',
      query: 'order',
      found: true,
      symbols: [
        { name: 'Order', kind: 'interface', path: 'src/app/order.ts', line: 1, source: 'agent-lsp' },
        { name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 3, column: 14, source: 'codebase-memory' }
      ],
      files: [{ path: 'src/app/order.ts', score: 3.5 }],
      failed: [],
      unverified: [],
      coverage: [{ language: 'ts', files: 6, sources: ['agent-lsp', 'codebase-memory'] }],
      sources: [
        { source: 'agent-lsp', query: 'search order', revision: 'abc', digest: 'beef' },
        { source: 'codebase-memory', query: 'search order', revision: 'abc', digest: 'cafe' }
      ]
    }
    expect(search.outputSchema.safeParse(searchAnswer).success).toBe(true)
    expect(search.outputSchema.safeParse({ ...searchAnswer, files: [{ path: 'x' }] }).success).toBe(false)

    const recallAnswer = {
      next: 'x',
      report: '',
      query: 'stock',
      tag: 'Shopping cart',
      hits: [
        {
          kind: 'decision',
          title: 'brief b_abc: gap 1 passed over',
          text: '"A shopper cannot add more than the stock allows" was passed over: Not worth a claim',
          path: 'krudo/briefs/b_abc.json',
          tags: ['Shopping cart'],
          score: 2.8
        },
        {
          kind: 'lesson',
          title: 'Healer changed act',
          text: 'the observe was vacuous',
          path: '/home/me/.config/krudo/memory/x/memory.jsonl',
          at: '2026-12-22T10:00:00.000Z',
          tags: [],
          score: 1.2
        }
      ],
      coverage: [
        { kind: 'decision', documents: 3 },
        { kind: 'lesson', documents: 1 }
      ],
      unverified: [],
      sources: [{ source: 'artifacts', query: 'stock', revision: 'none', digest: 'deadbeef' }]
    }
    expect(recall.outputSchema.safeParse(recallAnswer).success).toBe(true)
    expect(
      recall.outputSchema.safeParse({
        ...recallAnswer,
        hits: [{ kind: 'proposal', title: 't', text: 'x', path: 'p', tags: [], score: 1 }]
      }).success
    ).toBe(false)
    expect(
      recall.outputSchema.safeParse({
        ...recallAnswer,
        hits: [
          { kind: 'lesson', title: 't', text: 'x', path: 'p', tags: [], score: 1 },
          { kind: 'fact', title: 't', text: 'x', path: 'p', tags: [], score: 1 }
        ]
      }).success
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The design tools (D1–D8, P2, P3)
// ---------------------------------------------------------------------------

describe('the design tools', () => {
  const open = vocabTools.find((t) => t.name === 'krudo_feature_plan')!
  const list = vocabTools.find((t) => t.name === 'krudo_feature_list')!
  const lint = vocabTools.find((t) => t.name === 'krudo_feature_lint')!
  const agree = vocabTools.find((t) => t.name === 'krudo_feature_agree')!
  const review = vocabTools.find((t) => t.name === 'krudo_feature_review')!
  const bring = vocabTools.find((t) => t.name === 'krudo_feature_import')!
  const assign = vocabTools.find((t) => t.name === 'krudo_feature_assign')!
  const item = {
    n: 1,
    kind: 'unverified' as const,
    gate: 'blast-radius' as const,
    key: 'blast-radius:Save:unverified',
    path: 'internal/domain/order.go',
    severity: 'error' as const,
    text: 'who calls interface "Save" could not be asked: no source is configured',
    verifiedBy: 'a source in designs.sources',
    passed: { reason: 'No source here', at: '2026-12-22T11:00:00.000Z', by: 'Kay' }
  }
  const basis = {
    gates: [
      { gate: 'touched-paths', status: 'clean' },
      { gate: 'layers', status: 'finding' },
      { gate: 'blast-radius', status: 'unverified' },
      { gate: 'interfaces', status: 'clean' }
    ],
    items: [item],
    callers: [
      {
        interface: 'Save',
        path: 'internal/domain/order.go',
        source: 'agent-lsp',
        rows: [{ path: 'internal/app/app.go', line: 7, name: 'wire' }]
      }
    ],
    coverage: [{ language: 'go', files: 3, imports: 2, resolved: 2, unresolved: 0, unverified: 0, parseErrors: 0 }],
    sources: [{ source: 'agent-lsp', query: 'callers Save', revision: 'abc123', digest: 'f'.repeat(64) }]
  }

  it("each reads only, calls a model or is the user's decision as its verb says, and its first line is the derived one", () => {
    expect([open.verb, list.verb, lint.verb, agree.verb, review.verb, bring.verb]).toEqual([
      'plan',
      'list',
      'lint',
      'agree',
      'review',
      'import'
    ])
    expect(list.annotations.readOnlyHint).toBe(true)
    expect(lint.annotations.readOnlyHint).toBe(true)
    expect(list.description.split('\n')[0]).toBe('Which designs are there? Never calls a model.')
    expect(lint.description.split('\n')[0]).toBe(
      'Does the design still hold? Deterministic checks, re-runnable at head. Never calls a model.'
    )
    expect(open.annotations.readOnlyHint).toBe(false)
    expect(open.description.split('\n')[0]).toBe(
      'What shape should this work take? Calls the model to propose the artifact.'
    )
    expect(review.description.split('\n')[0]).toBe(
      'Do the tasks still deliver the agreed shape? Calls the model: advisory roles say what it does and where the risks are.'
    )
    expect(bring.description.split('\n')[0]).toBe('Bring an OpenSpec change in. Never calls a model.')
    expect(agree.userGate).toBe(true)
    expect(agree.annotations.readOnlyHint).toBe(false)
    expect(agree.description.split('\n')[0]).toBe(
      'The user agrees the design. Only the user can run it. Never calls a model.'
    )
    for (const tool of [open, list, lint, review, bring]) expect(tool.userGate, tool.name).toBe(false)
  })

  it('they say what they answer: the gates, unverified never clean, and that only the user agrees', () => {
    for (const word of ['krudo/architecture/rules.yaml', 'unverified', 'krudo feature agree'])
      expect(open.description, word).toContain(word)
    for (const tool of [lint, agree]) expect(tool.description, tool.name).toContain('krudo feature agree')
    expect(agree.description).toContain('--pass')
    expect(review.description).toContain('designs.sources')
    expect(bring.description).toContain('OpenSpec')
    expect(list.description).toContain('krudo/designs/')
  })

  it('their arguments are spelled as the command line takes them', () => {
    expect(open.toArgs({ goal: 'Remove an item' })).toEqual(['Remove an item'])
    expect(open.toArgs({ goal: 'Remove an item', for: 'b_1', root: 'svc' })).toEqual([
      '--root',
      'svc',
      '--for',
      'b_1',
      'Remove an item'
    ])
    expect(open.inputSchema.safeParse({ goal: 'g', nope: 1 }).success).toBe(false)
    expect(list.toArgs({})).toEqual([])
    expect(lint.toArgs({ design: 'd_0123456789ab', root: 'svc' })).toEqual(['--root', 'svc', 'd_0123456789ab'])
    expect(agree.toArgs({ design: 'd_0123456789ab', part: 'shape' })).toEqual(['d_0123456789ab', 'shape'])
    expect(agree.toArgs({ design: 'd_0123456789ab', part: 'tasks', pass: 2, reason: 'Known' })).toEqual([
      'd_0123456789ab',
      'tasks',
      '--pass',
      '2',
      '--reason',
      'Known'
    ])
    // A batch: repeated pairs, one reason per pass.
    expect(agree.toArgs({ design: 'd_0123456789ab', part: 'shape', pass: [1, 2], reason: ['a', 'b'] })).toEqual([
      'd_0123456789ab',
      'shape',
      '--pass',
      '1',
      '--pass',
      '2',
      '--reason',
      'a',
      '--reason',
      'b'
    ])
    // A reason file replaces the reasons.
    expect(agree.toArgs({ design: 'd_0123456789ab', part: 'shape', pass: [1, 2], reason_file: 'reasons.txt' })).toEqual(
      ['d_0123456789ab', 'shape', '--pass', '1', '--pass', '2', '--reason-file', 'reasons.txt']
    )
    expect(agree.inputSchema.safeParse({ design: 'd_0123456789ab', part: 'all' }).success).toBe(false)
    expect(agree.inputSchema.safeParse({ design: 'd_0123456789ab', part: 'shape', pass: 1 }).success).toBe(false)
    expect(agree.inputSchema.safeParse({ design: 'd_0123456789ab', part: 'shape', pass: [1, 2] }).success).toBe(false)
    expect(
      agree.inputSchema.safeParse({ design: 'd_0123456789ab', part: 'shape', pass: [1, 2], reason: ['a', 'b'] }).success
    ).toBe(true)
    expect(review.toArgs({ design: 'd_0123456789ab' })).toEqual(['d_0123456789ab'])
    expect(bring.toArgs({ folder: 'openspec/changes/add-auth' })).toEqual(['openspec/changes/add-auth'])
    expect(bring.inputSchema.safeParse({}).success).toBe(false)
  })

  it('krudo_feature_agree puts the decision to the user in one question naming the design and the part', () => {
    expect(agree.userQuestion!({ design: 'd_0123456789ab', part: 'shape' })).toBe(
      'Do you, the user, agree the shape of design d_0123456789ab? Only the user agrees.'
    )
    expect(agree.userQuestion!({ design: 'd_0123456789ab', part: 'tasks', pass: 1, reason: 'r' })).toBe(
      'Do you, the user, agree the tasks of design d_0123456789ab, passing item 1 over? Only the user agrees.'
    )
    expect(agree.userQuestion!({ design: 'd_0123456789ab', part: 'shape', pass: [1, 2], reason: ['a', 'b'] })).toBe(
      'Do you, the user, agree the shape of design d_0123456789ab, passing items 1 and 2 over? Only the user agrees.'
    )
  })

  it('the outputs accept what the verbs answer, with a pass and the basis of the gates, and refuse what they never say', () => {
    const run = {
      design: 'd_0123456789ab',
      state: 'proposed',
      goal: 'Keep the domain clean',
      revision: 'abc123',
      next: 'krudo feature agree d_0123456789ab shape',
      report: 'krudo/designs/d_0123456789ab/',
      ...basis
    }
    for (const tool of [open, lint, bring]) {
      expect(tool.outputSchema.safeParse(run).success, tool.name).toBe(true)
      expect(tool.outputSchema.safeParse({ ...run, items: [{ ...item, gate: 'nowhere' }] }).success, tool.name).toBe(
        false
      )
      expect(
        tool.outputSchema.safeParse({ ...run, gates: [{ gate: 'layers', status: 'maybe' }] }).success,
        tool.name
      ).toBe(false)
    }
    expect(
      list.outputSchema.safeParse({
        next: 'x',
        report: '',
        designs: [
          {
            id: 'd_0123456789ab',
            goal: 'g',
            state: 'shape-agreed',
            brief: 'b_1',
            openedAt: '2026-12-22T10:00:00.000Z',
            next: 'krudo feature agree d_0123456789ab tasks',
            tasks: { done: 1, total: 2 }
          }
        ],
        invalid: [{ path: 'krudo/designs/x', reason: 'no frontmatter' }]
      }).success
    ).toBe(true)
    expect(
      list.outputSchema.safeParse({ next: 'x', report: '', designs: [{ id: 'd_1', state: 'decided' }] }).success
    ).toBe(false)
    const agreed = {
      design: 'd_0123456789ab',
      part: 'tasks',
      agreed: true,
      state: 'agreed',
      next: 'krudo feature review d_0123456789ab',
      report: 'krudo/designs/d_0123456789ab/decisions.jsonl',
      passed: [{ n: 1, reason: 'No source here' }],
      ...basis
    }
    expect(agree.outputSchema.safeParse(agreed).success).toBe(true)
    expect(agree.outputSchema.safeParse({ ...agreed, part: 'all' }).success).toBe(false)
    const reviewed = {
      design: 'd_0123456789ab',
      state: 'agreed',
      goal: 'Keep the domain clean',
      revision: 'abc123',
      onCourse: false,
      summary: 'The port is declared.',
      findings: [{ path: 'internal/domain/order.go', line: 3, severity: 'warning', text: 'Not used yet.' }],
      implementations: [{ interface: 'Save', status: 'unverified', where: '', detail: 'no source is configured' }],
      unverified: [{ reason: 'could not be asked', verifiedBy: 'a source in designs.sources' }],
      next: 'Fix it',
      report: 'krudo/designs/d_0123456789ab/findings.json',
      ...basis
    }
    expect(review.outputSchema.safeParse(reviewed).success).toBe(true)
    // A source may locate an interface in another file than the design names (decision 85).
    expect(
      review.outputSchema.safeParse({
        ...reviewed,
        implementations: [
          {
            interface: 'Save',
            status: 'elsewhere',
            where: 'internal/storage/store.go:3',
            detail: 'the design names internal/domain/order.go'
          }
        ]
      }).success
    ).toBe(true)
    expect(review.outputSchema.safeParse({ ...reviewed, findings: [{ path: 'x', text: 't' }] }).success).toBe(false)
    expect(
      review.outputSchema.safeParse({ ...reviewed, implementations: [{ interface: 'S', status: 'maybe' }] }).success
    ).toBe(false)
  })

  it('krudo_feature_assign says it calls the model and writes the tasks, and takes the design only', () => {
    expect(assign.description.split('\n')[0]).toBe('Who builds each slice? Calls the model to build the task tree.')
    expect(assign.annotations.readOnlyHint).toBe(false)
    expect(assign.userGate).toBe(false)
    expect(assign.description).toContain('agreed tasks')
    expect(assign.description).toContain('krudo/designs/')
    expect(assign.toArgs({ design: 'd_0123456789ab' })).toEqual(['d_0123456789ab'])
    expect(assign.toArgs({ design: 'd_0123456789ab', root: 'svc' })).toEqual(['--root', 'svc', 'd_0123456789ab'])
    expect(assign.inputSchema.safeParse({}).success).toBe(false)
    const run = {
      design: 'd_0123456789ab',
      state: 'agreed',
      goal: 'Keep the domain clean',
      agents: ['builder'],
      tasks: [
        {
          phase: 'slice',
          name: 'the store',
          assignee: 'builder',
          dependsOn: ['the type'],
          claims: ['P1', 'P2'],
          path: 'krudo/designs/d_0123456789ab/tasks.md',
          line: 5
        }
      ],
      next: 'krudo feature review d_0123456789ab',
      report: 'krudo/designs/d_0123456789ab/tasks.md'
    }
    expect(assign.outputSchema.safeParse(run).success).toBe(true)
    expect(assign.outputSchema.safeParse({ ...run, tasks: [{ phase: 'x' }] }).success).toBe(false)
    expect(assign.outputSchema.safeParse({ ...run, agents: [42] }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The agents tools (R1–R5, P2, P3)
// ---------------------------------------------------------------------------

describe('the agents tools', () => {
  const list = vocabTools.find((t) => t.name === 'krudo_agents_list')!
  const lint = vocabTools.find((t) => t.name === 'krudo_agents_lint')!

  it('they read only, never call a model, and say what the agents list is', () => {
    expect(list.description.split('\n')[0]).toBe('Who is on the agents list? Never calls a model.')
    expect(lint.description.split('\n')[0]).toBe(
      'Does every agent say what it is for? Deterministic checks, re-runnable at head. Never calls a model.'
    )
    for (const tool of [list, lint]) {
      expect(tool.annotations.readOnlyHint).toBe(true)
      expect(tool.userGate).toBe(false)
    }
    expect(list.description).toContain('krudo/agents/')
    expect(list.description).toContain('No model is called')
    expect(lint.description).toContain('description')
    expect(lint.description).toContain('glob')
    expect(lint.description).toContain('skill')
    expect(lint.description).toContain('R6')
  })

  it('their arguments are spelled as the command line takes them', () => {
    expect(list.toArgs({})).toEqual([])
    expect(list.toArgs({ root: 'svc' })).toEqual(['--root', 'svc'])
    expect(list.inputSchema.safeParse({ nope: 1 }).success).toBe(false)
    expect(lint.toArgs({ root: 'svc' })).toEqual(['--root', 'svc'])
  })

  it('the outputs accept what the verbs answer and refuse what they never say', () => {
    // The runner values are R1's: the CLI answers `model` and `headless-agent` (F2).
    const agent = {
      name: 'builder',
      description: 'Implements the slices.',
      runner: 'model' as const,
      permissions: { command: ['pnpm'] },
      skills: ['implement']
    }
    expect(
      list.outputSchema.safeParse({
        agents: [agent],
        invalid: [{ path: 'krudo/agents/x.md', reason: 'no frontmatter' }],
        next: 'x',
        report: ''
      }).success
    ).toBe(true)
    expect(
      list.outputSchema.safeParse({ agents: [{ ...agent, runner: 'headless-agent' }], next: 'x', report: '' }).success
    ).toBe(true)
    expect(
      list.outputSchema.safeParse({ agents: [{ ...agent, runner: 'command' }], next: 'x', report: '' }).success
    ).toBe(false)
    expect(
      lint.outputSchema.safeParse({
        findings: [{ file: 'krudo/agents/builder.md', check: 'glob', text: 'the edit glob is empty' }],
        invalid: [],
        next: 'x',
        report: ''
      }).success
    ).toBe(true)
    expect(
      lint.outputSchema.safeParse({ findings: [{ file: 'x', check: 'bogus', text: 't' }], next: 'x', report: '' })
        .success
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The change tools (C1–C13, P2, P3)
// ---------------------------------------------------------------------------

describe('the change tools', () => {
  const open = vocabTools.find((t) => t.name === 'krudo_change_open')!
  const list = vocabTools.find((t) => t.name === 'krudo_change_list')!
  const lint = vocabTools.find((t) => t.name === 'krudo_change_lint')!
  const review = vocabTools.find((t) => t.name === 'krudo_change_review')!
  const ask = vocabTools.find((t) => t.name === 'krudo_change_ask')!
  const agree = vocabTools.find((t) => t.name === 'krudo_change_agree')!
  const reject = vocabTools.find((t) => t.name === 'krudo_change_reject')!
  const item = {
    n: 1,
    kind: 'unverified' as const,
    gate: 'contract' as const,
    key: 'contract:Save:unverified',
    path: 'internal/domain/order.go',
    severity: 'error' as const,
    text: 'whether interface "Save" is implemented could not be asked: no source is configured',
    verifiedBy: 'a source in designs.sources',
    passed: { reason: 'No source here', at: '2026-12-23T11:00:00.000Z', by: 'Kay' }
  }
  const basis = {
    target: {
      given: 'pr:12',
      kind: 'pr',
      base: 'a'.repeat(40),
      head: 'b'.repeat(40),
      baseLabel: 'main',
      headLabel: 'feat',
      files: [{ path: 'internal/domain/order.go', status: 'M' }],
      pullRequest: { number: 12, title: 'Save', url: 'https://x/12', state: 'OPEN', baseRef: 'main', headRef: 'feat' }
    },
    links: { design: 'd_0123456789ab', brief: 'b_0123456789ab' },
    gates: [
      { gate: 'rules', status: 'clean' },
      { gate: 'guard', status: 'finding' },
      { gate: 'scope', status: 'not-linked' },
      { gate: 'contract', status: 'unverified' },
      { gate: 'claims', status: 'clean' },
      { gate: 'review', status: 'unverified' }
    ],
    items: [item],
    contract: [{ interface: 'Save', status: 'unverified', where: '', detail: 'no source is configured' }],
    claims: {
      brief: 'b_0123456789ab',
      done: false,
      claimsBeforeCode: 'unknown',
      reasons: ['there is no evidence yet']
    },
    coverage: [{ language: 'go', files: 1, imports: 0, resolved: 0, unresolved: 0, unverified: 0, parseErrors: 0 }],
    sources: [{ source: 'tree-sitter', query: 'imports', revision: 'b'.repeat(40), digest: 'f'.repeat(64) }]
  }

  it("each reads only, calls a model or is the user's decision as its verb says, and its first line is the derived one", () => {
    expect([open.verb, list.verb, lint.verb, review.verb, ask.verb, agree.verb, reject.verb]).toEqual([
      'open',
      'list',
      'lint',
      'review',
      'ask',
      'agree',
      'reject'
    ])
    // Opening a change never calls a model (C13): its derived line says so, unlike a design's.
    expect(open.annotations.readOnlyHint).toBe(false)
    expect(open.description.split('\n')[0]).toBe('What does this change break? Never calls a model.')
    for (const tool of [list, lint, ask]) expect(tool.annotations.readOnlyHint, tool.name).toBe(true)
    expect(list.description.split('\n')[0]).toBe('Which changes are there? Never calls a model.')
    expect(lint.description.split('\n')[0]).toBe(
      'Is the change ready to agree? Deterministic checks, re-runnable at head. Never calls a model.'
    )
    expect(ask.description.split('\n')[0]).toBe(
      'Is this passage within the contract? Calls the model for a grounded answer with citations.'
    )
    expect(review.annotations.readOnlyHint).toBe(false)
    expect(review.description.split('\n')[0]).toBe(
      'What does the change do, and where are the risks? Calls the model: advisory roles say what it does and where the risks are.'
    )
    for (const gated of [agree, reject]) {
      expect(gated.userGate, gated.name).toBe(true)
      expect(gated.annotations.readOnlyHint, gated.name).toBe(false)
    }
    // The two gates, as a host reads them: the title, then who may run it.
    expect(agree.title).toBe('The user agrees the change')
    expect(reject.title).toBe('The user rejects the change')
    expect(agree.description.split('\n')[0]).toBe(
      'The user agrees the change. Only the user can run it. Never calls a model.'
    )
    expect(reject.description.split('\n')[0]).toBe(
      'The user rejects the change. Only the user can run it. Never calls a model.'
    )
    for (const tool of [open, list, lint, review, ask]) expect(tool.userGate, tool.name).toBe(false)
  })

  it('they say what they answer: the checks, unverified never clean, and that only the user decides', () => {
    for (const tool of [open, lint]) {
      expect(tool.description, tool.name).toContain('unverified')
      expect(tool.description, tool.name).toContain('krudo change agree')
    }
    expect(open.description).toContain('krudo/changes/<id>/')
    expect(ask.description).toContain('--at')
    expect(agree.description).toContain('--pass')
    expect(agree.description).toContain('gh pr review --approve')
    expect(reject.description).toContain('--request-changes')
  })

  it('their arguments are spelled as the command line takes them', () => {
    expect(open.toArgs({ target: 'branch:feat' })).toEqual(['branch:feat'])
    expect(open.toArgs({ root: 'svc', target: 'pr:12', design: 'd_1', brief: 'b_1' })).toEqual([
      '--root',
      'svc',
      '--design',
      'd_1',
      '--brief',
      'b_1',
      'pr:12'
    ])
    for (const target of ['pr:12', 'branch:feat/x', 'main..feat', 'abc123..def456']) {
      expect(open.inputSchema.safeParse({ target }).success, target).toBe(true)
    }
    for (const target of ['feat', 'main...feat', 'pr:twelve', 'pr:12; rm -rf /']) {
      expect(open.inputSchema.safeParse({ target }).success, target).toBe(false)
    }
    expect(open.inputSchema.safeParse({ target: 'pr:12', nope: 1 }).success).toBe(false)
    expect(list.toArgs({})).toEqual([])
    expect(lint.toArgs({ change: 'c_0123456789ab', root: 'svc' })).toEqual(['--root', 'svc', 'c_0123456789ab'])
    expect(review.toArgs({ change: 'c_0123456789ab' })).toEqual(['c_0123456789ab'])
    expect(ask.toArgs({ change: 'c_0123456789ab', question: 'Does it save?', at: 'a/b.go:3-9' })).toEqual([
      'c_0123456789ab',
      'Does it save?',
      '--at',
      'a/b.go:3-9'
    ])
    expect(ask.inputSchema.safeParse({ change: 'c_0123456789ab', question: 'q', at: 'a/b.go' }).success).toBe(false)
    expect(ask.inputSchema.safeParse({ change: 'c_0123456789ab', question: 'q', at: 'a/b.go:three' }).success).toBe(
      false
    )
    expect(agree.toArgs({ change: 'c_0123456789ab' })).toEqual(['c_0123456789ab'])
    expect(agree.toArgs({ change: 'c_0123456789ab', pass: 2, reason: 'Known', post: true })).toEqual([
      'c_0123456789ab',
      '--pass',
      '2',
      '--reason',
      'Known',
      '--post'
    ])
    expect(agree.inputSchema.safeParse({ change: 'c_0123456789ab', pass: 1 }).success).toBe(false)
    expect(agree.inputSchema.safeParse({ change: 'd_0123456789ab' }).success).toBe(false)
    expect(reject.toArgs({ change: 'c_0123456789ab', reason: 'Still nil', post: true })).toEqual([
      'c_0123456789ab',
      '--reason',
      'Still nil',
      '--post'
    ])
    expect(agree.toArgs({ change: 'c_0123456789ab', pass: 2, reason: 'Known' })).toEqual([
      'c_0123456789ab',
      '--pass',
      '2',
      '--reason',
      'Known'
    ])
    // A batch: repeated pairs, one reason per pass.
    expect(agree.toArgs({ change: 'c_0123456789ab', pass: [1, 2], reason: ['a', 'b'] })).toEqual([
      'c_0123456789ab',
      '--pass',
      '1',
      '--pass',
      '2',
      '--reason',
      'a',
      '--reason',
      'b'
    ])
    expect(agree.inputSchema.safeParse({ change: 'c_0123456789ab', pass: 1 }).success).toBe(false)
    expect(agree.inputSchema.safeParse({ change: 'c_0123456789ab', pass: [1, 2] }).success).toBe(false)
    expect(
      agree.inputSchema.safeParse({ change: 'c_0123456789ab', pass: [1, 2], reason_file: 'reasons.txt' }).success
    ).toBe(true)
    expect(reject.inputSchema.safeParse({ change: 'c_0123456789ab' }).success).toBe(false)
    expect(reject.inputSchema.safeParse({ change: 'c_0123456789ab', reason: '' }).success).toBe(false)
  })

  it('krudo_change_open takes a branch name and a range of relative revisions, and refuses shell junk', () => {
    for (const target of ['branch:main', 'HEAD~1..HEAD']) {
      expect(open.inputSchema.safeParse({ target }).success, target).toBe(true)
    }
    expect(open.inputSchema.safeParse({ target: 'main; rm -rf /' }).success).toBe(false)
    expect(open.inputSchema.safeParse({ target: 'branch:main; rm -rf /' }).success).toBe(false)
  })

  it('the two gated tools put the decision to the user in one question naming the change, the pass and the post', () => {
    expect(agree.userQuestion!({ change: 'c_0123456789ab' })).toBe(
      'Do you, the user, agree change c_0123456789ab? Only the user agrees.'
    )
    expect(agree.userQuestion!({ change: 'c_0123456789ab', pass: 1, post: true })).toBe(
      'Do you, the user, agree change c_0123456789ab, passing item 1 over, and posting the approval to its pull request? Only the user agrees.'
    )
    expect(agree.userQuestion!({ change: 'c_0123456789ab', pass: [1, 2], reason: ['a', 'b'] })).toBe(
      'Do you, the user, agree change c_0123456789ab, passing items 1 and 2 over? Only the user agrees.'
    )
    expect(reject.userQuestion!({ change: 'c_0123456789ab', post: true })).toBe(
      'Do you, the user, reject change c_0123456789ab, and posting the rejection to its pull request? Only the user decides.'
    )
  })

  it('the outputs accept what the verbs answer, with a pass, the basis of the gates and the links, and refuse what they never say', () => {
    const run = {
      change: 'c_0123456789ab',
      state: 'opened',
      revision: 'b'.repeat(40),
      next: 'krudo change review c_0123456789ab',
      report: 'krudo/changes/c_0123456789ab/',
      ...basis
    }
    for (const tool of [open, lint]) {
      expect(tool.outputSchema.safeParse(run).success, tool.name).toBe(true)
      expect(tool.outputSchema.safeParse({ ...run, items: [{ ...item, gate: 'nowhere' }] }).success, tool.name).toBe(
        false
      )
      expect(
        tool.outputSchema.safeParse({ ...run, gates: [{ gate: 'rules', status: 'maybe' }] }).success,
        tool.name
      ).toBe(false)
      // A branch target has no pull request, and the answer carries none.
      const plain = {
        ...run,
        target: { ...basis.target, given: 'branch:feat', kind: 'branch', pullRequest: undefined }
      }
      expect(tool.outputSchema.safeParse(plain).success, tool.name).toBe(true)
      expect(
        tool.outputSchema.safeParse({
          ...run,
          claims: { brief: 'b', done: 'maybe', claimsBeforeCode: true, reasons: [] }
        }).success,
        tool.name
      ).toBe(false)
    }
    expect(
      list.outputSchema.safeParse({
        next: 'x',
        report: '',
        changes: [
          {
            id: 'c_0123456789ab',
            target: 'pr:12',
            state: 'rejected',
            design: 'd_0123456789ab',
            brief: 'b_0123456789ab',
            openedAt: '2026-12-23T10:00:00.000Z',
            head: 'b'.repeat(40),
            next: 'Address what the rejection named, then run krudo change review c_0123456789ab.'
          }
        ],
        invalid: [{ path: 'krudo/changes/x', reason: '"x" is not a change id' }]
      }).success
    ).toBe(true)
    expect(
      list.outputSchema.safeParse({ next: 'x', report: '', changes: [{ id: 'c_1', state: 'decided' }] }).success
    ).toBe(false)
    const reviewed = {
      ...run,
      summary: 'The domain learns to save.',
      digest: [{ path: 'internal/domain/order.go', digest: 'Declares Save.' }],
      findings: [{ path: 'internal/domain/order.go', line: 4, severity: 'warning', text: 'Nil for now.' }],
      report: 'krudo/changes/c_0123456789ab/summary.md'
    }
    expect(review.outputSchema.safeParse(reviewed).success).toBe(true)
    expect(review.outputSchema.safeParse({ ...reviewed, findings: [{ path: 'x', text: 't' }] }).success).toBe(false)
    const answered = {
      next: 'krudo change agree c_0123456789ab',
      report: '',
      change: 'c_0123456789ab',
      state: 'opened',
      revision: 'b'.repeat(40),
      question: 'Does Save reject an empty key?',
      at: { path: 'internal/domain/order.go', from: 3, to: 5 },
      quote: 'func Save(key string) error {\n\treturn nil\n}',
      relation: 'conflicts',
      answer: 'No.',
      citations: [{ path: 'internal/domain/order.go', line: 3 }],
      contract: { design: 'd_0123456789ab' },
      sources: [
        {
          source: 'git',
          query: 'lines 3-5 of internal/domain/order.go',
          revision: 'b'.repeat(40),
          digest: 'c'.repeat(64)
        }
      ]
    }
    expect(ask.outputSchema.safeParse(answered).success).toBe(true)
    expect(ask.outputSchema.safeParse({ ...answered, relation: 'beside' }).success).toBe(false)
    expect(ask.outputSchema.safeParse({ ...answered, citations: [{ path: 'x' }] }).success).toBe(false)
    const agreed = {
      change: 'c_0123456789ab',
      agreed: true,
      state: 'agreed',
      next: 'The change is agreed; nothing further. The approval is on pr:12.',
      report: 'krudo/changes/c_0123456789ab/decisions.jsonl',
      passed: [{ n: 1, reason: 'No source here' }],
      review: { at: '2026-12-23T11:05:00.000Z', revision: 'b'.repeat(40), findings: 0 },
      posted: true,
      items: [item],
      gates: basis.gates,
      target: basis.target,
      links: basis.links,
      coverage: basis.coverage,
      sources: basis.sources
    }
    expect(agree.outputSchema.safeParse(agreed).success).toBe(true)
    expect(agree.outputSchema.safeParse({ ...agreed, state: 'decided' }).success).toBe(false)
    expect(agree.outputSchema.parse({ ...agreed, ticked: ['T1'] })).toMatchObject({ ticked: ['T1'] })
    expect(
      agree.outputSchema.parse({ ...agreed, tickError: 'T9 is not a task of design d_0123456789ab' })
    ).toMatchObject({ tickError: 'T9 is not a task of design d_0123456789ab' })
    const rejected = {
      next: 'Address what the rejection named, then run krudo change review c_0123456789ab.',
      report: 'krudo/changes/c_0123456789ab/decisions.jsonl',
      change: 'c_0123456789ab',
      state: 'rejected',
      reason: 'Still nil.',
      posted: false,
      postError: 'gh: no login'
    }
    expect(reject.outputSchema.safeParse(rejected).success).toBe(true)
    expect(reject.outputSchema.safeParse({ ...rejected, state: 'agreed' }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The inbox tool (I1–I3, P6–P9)
// ---------------------------------------------------------------------------

describe('the inbox tool', () => {
  const list = vocabTools.find((t) => t.name === 'krudo_inbox_list')!

  it('reads only, never calls a model, and its first line is the derived one', () => {
    expect([list.verb, list.noun]).toEqual(['list', 'inbox'])
    expect(list.annotations.readOnlyHint).toBe(true)
    expect(list.userGate).toBe(false)
    expect(list.description.split('\n')[0]).toBe('What is waiting on the user? Never calls a model.')
    expect(checkTool(list)).toEqual([])
  })

  it('its argument is the krudo root, as the command line takes it', () => {
    expect(list.toArgs({ root: 'svc' })).toEqual(['--root', 'svc'])
    expect(list.toArgs({})).toEqual([])
    expect(list.inputSchema.safeParse({ root: 'svc' }).success).toBe(true)
    expect(list.inputSchema.safeParse({}).success).toBe(true)
    expect(list.inputSchema.safeParse({ root: 'svc', nope: 1 }).success).toBe(false)
  })

  it('the output accepts what the verb answers — rows with the item optional, the two rates, the invalid folders — and refuses what it never says', () => {
    const row = {
      noun: 'brief',
      id: 'b_0123456789ab',
      title: 'Add a remove button',
      openedAt: '2026-12-23T10:00:00.000Z',
      next: 'krudo brief agree b_0123456789ab requirements',
      blocked: true
    }
    const itemRow = {
      noun: 'design',
      id: 'd_0123456789ab',
      title: 'Let a shopper remove an item',
      openedAt: '2026-12-23T10:00:00.000Z',
      next: 'krudo feature agree d_0123456789ab shape --pass 1 --reason "<why>"',
      blocked: true,
      item: { number: 1, kind: 'finding', gate: 'blast-radius', text: 'who calls removeItem could not be asked' }
    }
    const answer = {
      rows: [row, itemRow],
      rates: [
        { noun: 'design', agreed: 2, firstPass: 1 },
        { noun: 'change', agreed: 0, firstPass: 0 }
      ],
      invalid: [{ path: 'krudo/designs/junk', reason: 'no frontmatter' }],
      next: 'krudo brief agree b_0123456789ab requirements',
      report: ''
    }
    expect(list.outputSchema.safeParse(answer).success).toBe(true)
    expect(list.outputSchema.safeParse({ ...answer, rows: [{ ...row, noun: 'briefs' }] }).success).toBe(false)
    expect(
      list.outputSchema.safeParse({ ...answer, rates: [{ noun: 'brief', agreed: 1, firstPass: 0 }] }).success
    ).toBe(false)
    expect(
      list.outputSchema.safeParse({
        ...answer,
        rows: [{ ...itemRow, item: { ...itemRow.item, kind: 'maybe' } }]
      }).success
    ).toBe(false)
    expect(list.outputSchema.safeParse({ next: 'x', report: '' }).success).toBe(true)
  })
})
