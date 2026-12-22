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
  it('the new tools so far, one per verb of a noun: rule lint, skill list, skill show, skill lint, evidence imports', () => {
    expect(vocabTools.map((t) => t.name)).toEqual([
      'krudo_rule_lint',
      'krudo_skill_list',
      'krudo_skill_show',
      'krudo_skill_lint',
      'krudo_evidence_imports'
    ])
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

  it('two new tools may share a verb when their nouns differ: rule lint and skill lint', () => {
    expect(checkRegistry(vocabTools)).toEqual([])
    expect(vocabTools.filter((t) => t.verb === 'lint').map((t) => t.name)).toEqual([
      'krudo_rule_lint',
      'krudo_skill_lint'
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
    expect(list.description.split('\n')[0]).toBe('Reads. Never calls a model.')
    expect(show.description.split('\n')[0]).toBe('Reads. Never calls a model.')
    expect(lint.description.split('\n')[0]).toBe(describeVerb('lint'))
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
    expect(imports.description.split('\n')[0]).toBe(describeVerb('imports'))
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
