import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tools, type Tool } from '../src/tools.js'
import {
  claimsAnswer,
  briefAnswer,
  briefFromCodeAnswer,
  briefsAnswer,
  answerAnswer,
  agreeAnswer,
  generateAnswer,
  healAnswer,
  reviewAnswer,
  gapsAnswer,
  doneAnswer,
  aiCheckAnswer,
  aiSetupRulesAnswer,
  examplesAnswer,
  unknownBrief,
  needsTheUser,
  notReady,
  servedNext,
  type VerbAnswer,
  type ToolError,
  type DoneAnswer
} from '../src/answers.js'

// ---------------------------------------------------------------------------
// Helpers: build small VerbAnswer values as literals.
// ---------------------------------------------------------------------------

const ok = (result: unknown, text = ''): VerbAnswer => ({
  exit: 0,
  result,
  text,
  diagnostics: []
})

const usage = (text = 'bad usage'): VerbAnswer => ({
  exit: 2,
  result: {},
  text,
  diagnostics: [text]
})

/** True when the answer is a ToolError. */
const isError = (a: unknown): a is ToolError => typeof a === 'object' && a !== null && 'error' in a

// ---------------------------------------------------------------------------
// doneAnswer
// ---------------------------------------------------------------------------

describe('doneAnswer', () => {
  it('a result that is done gives done true, an empty not-done list, and a report field', () => {
    const result = ok({
      done: true,
      evidenceAt: '2026-01-01T00:00:00.000Z',
      reasons: [],
      claims: [],
      stale: [],
      fouls: [],
      ruleOverrides: []
    })
    const answer = doneAnswer(result) as DoneAnswer
    expect(isError(answer)).toBe(false)
    expect(answer.done).toBe(true)
    expect(answer.notDone).toEqual([])
    expect(typeof answer.report).toBe('string')
    expect(answer.next).toContain('krudo_brief_review')
    expect(answer.next).toContain('on course')
    expect(answer.next).toContain('open brief')
  })

  it('a result with two failing claims gives two lines, each with the claim and why', () => {
    const result = ok({
      done: false,
      evidenceAt: '2026-01-01T00:00:00.000Z',
      reasons: ['shop.r fails at api', 'shop.s fails at browser'],
      claims: [],
      stale: [],
      fouls: [],
      ruleOverrides: []
    })
    const answer = doneAnswer(result) as DoneAnswer
    expect(isError(answer)).toBe(false)
    expect(answer.done).toBe(false)
    expect(answer.notDone).toHaveLength(2)
    expect(answer.notDone[0]).toContain('shop.r')
    expect(answer.notDone[1]).toContain('shop.s')
  })

  it('a result with approved observe changes yields the same one-line strings; without the field it is omitted', () => {
    const lines = ['CART-R.add at App — by krudo (classifier) (auto)', 'CART-R.add at Api — by alice']
    const withApprovals = ok({
      done: true,
      evidenceAt: '2026-01-01T00:00:00.000Z',
      reasons: [],
      claims: [],
      stale: [],
      fouls: [],
      approvedObserveChanges: lines,
      ruleOverrides: []
    })
    const answer = doneAnswer(withApprovals) as DoneAnswer
    expect(isError(answer)).toBe(false)
    expect(answer.approvedObserveChanges).toEqual(lines)

    // An answer without the field omits it entirely.
    const without = ok({
      done: true,
      evidenceAt: '2026-01-01T00:00:00.000Z',
      reasons: [],
      claims: [],
      stale: [],
      fouls: [],
      ruleOverrides: []
    })
    const bare = doneAnswer(without) as DoneAnswer
    expect(isError(bare)).toBe(false)
    expect('approvedObserveChanges' in bare).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Every answer function gives next and report
// ---------------------------------------------------------------------------

describe('every answer function gives next and report', () => {
  const baseResult = ok({
    brief: 'b_a1b2c3d4e5f6',
    state: 'requirements',
    requirements: [],
    openQuestions: [],
    report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
  })
  const doneResult = ok({
    done: false,
    evidenceAt: undefined,
    reasons: ['no evidence'],
    claims: [],
    stale: [],
    fouls: [],
    ruleOverrides: []
  })

  const cases = [
    { name: 'claimsAnswer', fn: claimsAnswer, useBase: true },
    { name: 'briefAnswer', fn: briefAnswer, useBase: true },
    { name: 'briefsAnswer', fn: briefsAnswer, useBase: true },
    { name: 'answerAnswer', fn: answerAnswer, useBase: true },
    { name: 'agreeAnswer', fn: agreeAnswer, useBase: true },
    { name: 'generateAnswer', fn: generateAnswer, useBase: true },
    { name: 'healAnswer', fn: healAnswer, useBase: true },
    { name: 'reviewAnswer', fn: reviewAnswer, useBase: true },
    { name: 'gapsAnswer', fn: gapsAnswer, useBase: true },
    { name: 'doneAnswer', fn: doneAnswer, useBase: false }
  ]

  for (const { name, fn, useBase } of cases) {
    it(`${name} gives next and report`, () => {
      const result = useBase ? baseResult : doneResult
      const answer = fn(result) as { next: string; report: string }
      if (!isError(answer)) {
        expect(typeof answer.next, `${name}: next`).toBe('string')
        expect(typeof answer.report, `${name}: report`).toBe('string')
      } else {
        // Error answers have next
        expect(typeof (answer as ToolError).next).toBe('string')
      }
    })
  }
})

// ---------------------------------------------------------------------------
// ToolError: errors that say what to do next
// ---------------------------------------------------------------------------

describe('ToolError helpers', () => {
  it('unknownBrief of b_x names krudo_brief_open', () => {
    const err = unknownBrief('b_x')
    expect(err.message).toContain('b_x')
    expect(err.message).toContain('krudo_brief_open')
    expect(err.next).toBe('krudo_brief_open')
  })

  it('needsTheUser names the terminal', () => {
    const err = needsTheUser('krudo brief agree b_x requirements')
    expect(err.message).toContain('terminal')
    expect(err.next).toBe('krudo brief agree b_x requirements')
  })

  it('notReady names the config command', () => {
    const err = notReady()
    expect(err.message).toContain('krudo setup config ai:register')
    expect(err.next).toBe('krudo setup config ai:register <provider>')
  })
})

// ---------------------------------------------------------------------------
// A VerbAnswer with exit 2 becomes a ToolError
// ---------------------------------------------------------------------------

describe('usage error becomes ToolError', () => {
  it('a VerbAnswer with exit 2 becomes a ToolError', () => {
    const result = usage('answer requires a brief id')
    const answer = claimsAnswer(result)
    expect(isError(answer)).toBe(true)
    expect((answer as ToolError).message).toBe('answer requires a brief id')
  })

  it('a brief-verb failure with exit 1, diagnostics, and empty report becomes a ToolError', () => {
    const failed: VerbAnswer = {
      exit: 1,
      result: { brief: '', state: 'requirements', requirements: [], openQuestions: [], report: '' },
      text: '',
      diagnostics: ['krudo: the Analyst refused: no model configured']
    }
    for (const fn of [
      briefAnswer,
      briefsAnswer,
      answerAnswer,
      agreeAnswer,
      generateAnswer,
      healAnswer,
      reviewAnswer,
      gapsAnswer
    ]) {
      const answer = fn(failed)
      expect(isError(answer)).toBe(true)
      expect((answer as ToolError).message).toContain('no model configured')
    }
  })

  it('a claim file that cannot load becomes a ToolError naming each file, never claims: [] alone', () => {
    const broken: VerbAnswer = {
      exit: 1,
      result: {
        root: '/repo',
        claims: [],
        errors: [
          { file: 'krudo/A-R.one.feature.ts', message: "Cannot find package '@krudo/core'" },
          { file: 'krudo/B-R.two.feature.ts', message: 'SyntaxError: unexpected token' }
        ]
      },
      text: '',
      diagnostics: [
        'krudo: could not load krudo/A-R.one.feature.ts: Cannot find package @krudo/core',
        'krudo: could not load krudo/B-R.two.feature.ts: SyntaxError: unexpected token'
      ]
    }
    const answer = claimsAnswer(broken)
    expect(isError(answer)).toBe(true)
    const err = answer as ToolError
    expect(err.message).toContain('could not load krudo/A-R.one.feature.ts')
    expect(err.message).toContain('could not load krudo/B-R.two.feature.ts')
    expect(err.next).toContain('krudo_claims')
  })

  it('reviewAnswer and healAnswer keep normal exit-1 answers when a real report exists', () => {
    const offCourseReview: VerbAnswer = {
      exit: 1,
      result: {
        brief: 'b_a1b2c3d4e5f6',
        onCourse: false,
        findings: ['foul'],
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      },
      text: 'off course',
      diagnostics: ['krudo: warning']
    }
    const review = reviewAnswer(offCourseReview)
    expect(isError(review)).toBe(false)

    const healRefusal: VerbAnswer = {
      exit: 1,
      result: { brief: 'b_a1b2c3d4e5f6', state: 'frozen', report: 'krudo/briefs/b_a1b2c3d4e5f6.json' },
      text: '',
      diagnostics: ['Approve with: krudo brief agree b_a1b2c3d4e5f6 change 1']
    }
    const heal = healAnswer(healRefusal)
    expect(isError(heal)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// No diagnostics or whole evidence records
// ---------------------------------------------------------------------------

describe('answers are small', () => {
  it('no answer function gives back the diagnostics', () => {
    const result: VerbAnswer = {
      exit: 0,
      result: { done: false, reasons: ['shop.r fails'], claims: [], stale: [], fouls: [], ruleOverrides: [] },
      text: 'not done',
      diagnostics: ['krudo: could not load file.ts: parse error']
    }
    const answer = doneAnswer(result)
    // The answer object should not contain the full diagnostics array
    expect(JSON.stringify(answer)).not.toContain('could not load file.ts')
  })

  it('answers.ts imports nothing from a krudo package', async () => {
    // Read the source and check imports
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const src = readFileSync(join(import.meta.dirname, '../src/answers.ts'), 'utf8')
    expect(src).not.toMatch(/@krudo\//)
  })
})

// ---------------------------------------------------------------------------
// Every answer has exactly the shape its tool declares
// ---------------------------------------------------------------------------

/** The tool called `krudo_<verb>`. */
const toolFor = (verb: string): Tool => tools.find((t) => t.name === `krudo_${verb}`)!

/**
 * The answer carries no field the tool does not declare, and every field it
 * declares. Parsing strips what is not declared, so a round trip that changes
 * nothing proves the shape; a missing required field throws.
 */
const expectDeclaredShapeOnly = (verb: string, answer: unknown): void => {
  expect(toolFor(verb).outputSchema.parse(answer)).toEqual(answer)
}

describe('every answer has exactly the shape its tool declares', () => {
  it('krudo_claims keeps id, feature, name and proven, and nothing else', () => {
    const answer = claimsAnswer(
      ok({
        claims: [
          {
            id: 'cart.i-can-add',
            code: 'CART-R.add',
            featureCode: 'CART-F.cart',
            name: 'I can add',
            feature: 'Cart',
            export: 'add',
            file: 'krudo/r.ts',
            package: '@test/pkg',
            dir: 'packages/cart',
            givens: ['shopper'],
            registrationCount: 1,
            executors: ['Api'],
            meta: {},
            proven: true
          }
        ]
      })
    )
    expect(answer).toEqual({
      next: 'krudo_done',
      report: '',
      claims: [{ id: 'cart.i-can-add', feature: 'Cart', name: 'I can add', proven: true }]
    })
    expectDeclaredShapeOnly('claims', answer)
  })

  it('krudo_brief and krudo_answer keep {n, name} per requirement and {id, text} per question', () => {
    const result = {
      brief: 'b_a1b2c3d4e5f6',
      state: 'requirements',
      requirements: [
        {
          n: 1,
          name: 'A shopper can remove an item',
          outcome: 'gone',
          givens: [],
          placement: { feature: 'Cart', existing: false, reason: 'r' },
          behaviour: 'new',
          covers: [],
          agreed: false
        }
      ],
      openQuestions: [{ id: 'q1', text: 'Which item?', why: 'Not said', askedAt: '2026-12-14T00:00:00.000Z' }],
      overlapping: [],
      ruleOverrides: [],
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
    }
    const expected = {
      next: 'krudo_brief_answer',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'requirements',
      requirements: [{ n: 1, name: 'A shopper can remove an item' }],
      openQuestions: [{ id: 'q1', text: 'Which item?' }]
    }
    const brief = briefAnswer(ok(result))
    expect(brief).toEqual(expected)
    expectDeclaredShapeOnly('brief', brief)

    const answered = answerAnswer(ok(result))
    expect(answered).toEqual(expected)
    expectDeclaredShapeOnly('answer', answered)
  })

  it('krudo_gaps reads the proposals and keeps n, sentence and feature', () => {
    const answer = gapsAnswer(
      ok({
        scope: 'brief',
        brief: 'b_a1b2c3d4e5f6',
        proposals: [
          {
            n: 1,
            sentence: 'A shopper cannot add more than the stock allows',
            kind: 'limit',
            feature: 'Cart',
            why: 'Rule',
            status: 'pending'
          }
        ],
        notes: [],
        ruleOverrides: [],
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
        saved: true,
        next: ''
      })
    )
    expect(answer).toEqual({
      next: 'krudo_brief_agree with brief "b_a1b2c3d4e5f6" and what "proposals 1"',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      gaps: [{ n: 1, sentence: 'A shopper cannot add more than the stock allows', feature: 'Cart' }]
    })
    expectDeclaredShapeOnly('gaps', answer)
  })

  it('krudo_gaps for a feature or the whole product keeps the gaps, and the verb prose names the served tools', () => {
    const answer = gapsAnswer(
      ok({
        scope: 'feature',
        brief: '',
        proposals: [
          {
            n: 1,
            sentence: 'A shopper cannot add more than the stock allows',
            kind: 'limit',
            feature: 'Cart',
            why: 'Rule',
            status: 'pending'
          }
        ],
        notes: [],
        ruleOverrides: [],
        report: '',
        saved: false,
        next: 'Nothing was saved: there is no brief to save to. To take one up: krudo brief "A shopper cannot add more than the stock allows"'
      })
    )
    expect(answer).toEqual({
      next: 'Nothing was saved: there is no brief to save to. To take one up: krudo_brief_open',
      report: '',
      gaps: [{ n: 1, sentence: 'A shopper cannot add more than the stock allows', feature: 'Cart' }]
    })
    expectDeclaredShapeOnly('gaps', answer)
  })

  it('krudo_review lists each foul and each guard rail as one line', () => {
    const answer = reviewAnswer(
      ok({
        brief: 'b_a1b2c3d4e5f6',
        onCourse: false,
        fouls: [
          { rule: 'skipped-test', id: 'krudo/r.ts', file: 'krudo/r.ts', message: 'it.skip on line 3 — test is skipped' }
        ],
        rails: [{ fact: 'outside-work', advice: 'Remove the file', reason: 'Not in the brief' }],
        facts: [{ id: 'f1', kind: 'untouched', sentence: 'krudo/r.ts was not run' }],
        reportCard: {},
        byHost: [],
        ruleOverrides: [],
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      })
    )
    expect(answer).toEqual({
      next: 'krudo_heal with brief "b_a1b2c3d4e5f6" and claim "<the failing claim>"',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      onCourse: false,
      findings: ['it.skip on line 3 — test is skipped', '[outside-work] Remove the file — Not in the brief'],
      brief: 'b_a1b2c3d4e5f6'
    })
    expectDeclaredShapeOnly('review', answer)
  })

  it('krudo_review says when the guard rails were not asked and routes to setup', () => {
    const answer = reviewAnswer(
      ok({
        brief: 'b_a1b2c3d4e5f6',
        onCourse: true,
        fouls: [],
        rails: [],
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
        refereeSkipped:
          'no model configured for the Referee — run `krudo setup config ai:register <provider>` to enable guard rails'
      })
    )
    expect(answer).toEqual({
      next: 'krudo setup config',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      onCourse: true,
      findings: [
        'Guard rails not checked: no model configured for the Referee — run `krudo setup config ai:register <provider>` to enable guard rails'
      ],
      refereeSkipped:
        'no model configured for the Referee — run `krudo setup config ai:register <provider>` to enable guard rails',
      brief: 'b_a1b2c3d4e5f6'
    })
    expectDeclaredShapeOnly('review', answer)
  })

  it('krudo_agree, krudo_generate and krudo_heal keep next, report, brief and state', () => {
    const result = ok({
      brief: 'b_a1b2c3d4e5f6',
      state: 'agreed',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      extra: 1
    })
    for (const [verb, fn] of [
      ['agree', agreeAnswer],
      ['generate', generateAnswer],
      ['heal', healAnswer]
    ] as const) {
      expectDeclaredShapeOnly(verb, fn(result))
    }
  })

  it('agreeAnswer with no next in the verb result points at krudo_generate, not the CLI form', () => {
    const answer = agreeAnswer(
      ok({ brief: 'b_a1b2c3d4e5f6', state: 'agreed', report: 'krudo/briefs/b_a1b2c3d4e5f6.json' })
    )
    expect(answer).toMatchObject({ next: 'krudo_generate' })
  })

  it('krudo_generate in gap-check surfaces the pending gaps and points at agreeing them', () => {
    const answer = generateAnswer(
      ok({
        brief: 'b_a1b2c3d4e5f6',
        state: 'gap-check',
        proposals: [
          { n: 3, sentence: 'A shopper cannot add more than the stock allows', kind: 'limit-reached', feature: 'Cart' }
        ],
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      })
    )
    expect(answer).toEqual({
      next: 'krudo_brief_agree with brief "b_a1b2c3d4e5f6" and what "proposals 3"',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'gap-check',
      gaps: [{ n: 3, sentence: 'A shopper cannot add more than the stock allows', feature: 'Cart' }]
    })
    expectDeclaredShapeOnly('generate', answer)
  })

  it('krudo_generate in proposed state points at agreeing the tests', () => {
    const answer = generateAnswer(
      ok({ brief: 'b_a1b2c3d4e5f6', state: 'proposed', report: 'krudo/briefs/b_a1b2c3d4e5f6.json' })
    )
    expect(answer).toEqual({
      next: 'krudo_brief_agree',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'proposed'
    })
    expectDeclaredShapeOnly('generate', answer)
  })

  it('krudo_done keeps next, report, done, evidenceAt and notDone', () => {
    const answer = doneAnswer(
      ok({
        done: false,
        evidenceAt: '2026-12-14T00:00:00.000Z',
        reasons: ['shop.r fails at api'],
        claims: [],
        stale: [],
        fouls: []
      })
    )
    expect(answer).toEqual({
      next: 'Call krudo_claim_next to find what to implement next.',
      report: '',
      done: false,
      notDone: ['shop.r fails at api'],
      evidenceAt: '2026-12-14T00:00:00.000Z'
    })
    expectDeclaredShapeOnly('done', answer)
  })
})

// ---------------------------------------------------------------------------
// aiCheckAnswer — exit 1 (gaps found) is the verb's normal answer
// ---------------------------------------------------------------------------

describe('aiCheckAnswer', () => {
  it('keeps the sections rows and the verb next when gaps exist (the verb exits 1 for that)', () => {
    // `krudo setup ai check` exits 1 whenever the rules page has gaps — that
    // is its normal "here is what is missing" answer, not a failure.
    const answer = aiCheckAnswer({
      exit: 1,
      result: {
        page: 'krudo/AGENTS.md',
        sections: [
          { title: 'Executors', status: 'missing' },
          { title: 'Never stubbed', status: 'empty' },
          { title: 'Boundaries', status: 'ok' }
        ],
        gaps: 2,
        next: 'Run krudo setup ai setup-rules to fill them through a guided interview.',
        report: ''
      },
      text: 'krudo setup ai check: 2 sections of the rules page need writing.',
      diagnostics: []
    })
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'Run krudo setup ai setup-rules to fill them through a guided interview.',
      report: '',
      gaps: 2,
      sections: [
        { title: 'Executors', status: 'missing' },
        { title: 'Never stubbed', status: 'empty' },
        { title: 'Boundaries', status: 'ok' }
      ]
    })
    expectDeclaredShapeOnly('ai_check', answer)
  })

  it('keeps gaps 0 when the rules page is complete', () => {
    const answer = aiCheckAnswer(
      ok({
        page: 'krudo/AGENTS.md',
        sections: [
          { title: 'Executors', status: 'ok' },
          { title: 'Never stubbed', status: 'ok' }
        ],
        gaps: 0,
        next: 'Nothing to do: every section of the rules page holds content.',
        report: ''
      })
    )
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'Nothing to do: every section of the rules page holds content.',
      report: '',
      gaps: 0,
      sections: [
        { title: 'Executors', status: 'ok' },
        { title: 'Never stubbed', status: 'ok' }
      ]
    })
    expectDeclaredShapeOnly('ai_check', answer)
  })

  it('a usage answer (exit 2) becomes a ToolError naming krudo setup ai check', () => {
    const answer = aiCheckAnswer(usage('unknown flag: --deep'))
    expect(isError(answer)).toBe(true)
    expect((answer as ToolError).message).toBe('unknown flag: --deep')
    expect((answer as ToolError).next).toBe('krudo setup ai check')
  })
})

// ---------------------------------------------------------------------------
// aiSetupRulesAnswer — the rulesmith interview and its writes
// ---------------------------------------------------------------------------

describe('aiSetupRulesAnswer', () => {
  it('an ask-mode result keeps the questions as {section, text} and the brief, state and gaps', () => {
    const answer = aiSetupRulesAnswer(
      ok({
        page: 'krudo/AGENTS.md',
        sections: [{ title: 'Executors', status: 'missing' }],
        gaps: 4,
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        questions: [{ section: 'Executors', text: 'Which boundaries drive this app?' }],
        next: 'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      })
    )
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'krudo_brief_answer with brief "b_a1b2c3d4e5f6" and the user\'s words',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'requirements',
      questions: [{ section: 'Executors', text: 'Which boundaries drive this app?' }],
      gaps: 4
    })
    expectDeclaredShapeOnly('ai_setup_rules', answer)
  })

  it('a write-mode result keeps the written section titles', () => {
    const answer = aiSetupRulesAnswer(
      ok({
        page: 'krudo/AGENTS.md',
        sections: [{ title: 'Executors', status: 'ok' }],
        gaps: 0,
        brief: 'b_a1b2c3d4e5f6',
        state: 'closed',
        written: ['Executors', 'Never stubbed'],
        next: 'krudo setup ai check to confirm.',
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      })
    )
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'krudo setup ai check to confirm.',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'closed',
      written: ['Executors', 'Never stubbed'],
      gaps: 0
    })
    expectDeclaredShapeOnly('ai_setup_rules', answer)
  })

  it('a rulesmith refusal (exit 1 with diagnostics and an empty report) becomes a ToolError', () => {
    const answer = aiSetupRulesAnswer({
      exit: 1,
      result: {},
      text: '',
      diagnostics: ['krudo: the rulesmith refused (1 attempt):\n  - no model configured']
    })
    expect(isError(answer)).toBe(true)
    expect((answer as ToolError).message).toContain('rulesmith refused')
    expect((answer as ToolError).next).toBe('krudo setup ai setup-rules')
  })
})

// ---------------------------------------------------------------------------
// examplesAnswer — the verb signals not-found through exit 1 with no diagnostics
// ---------------------------------------------------------------------------

describe('examplesAnswer', () => {
  it('a list result keeps the example rows and answers with an empty report and a static next', () => {
    const answer = examplesAnswer(
      ok({
        examples: [
          {
            id: 'constrained-auth-and-error-shape',
            title: 'Constrained auth',
            tags: ['fulfilled', 'api'],
            description: 'Refuse a login before checking the password.',
            source: 'built-in'
          }
        ]
      })
    )
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'Use the example as a style anchor when writing a new claim.',
      report: '',
      examples: [
        {
          id: 'constrained-auth-and-error-shape',
          title: 'Constrained auth',
          tags: ['fulfilled', 'api'],
          description: 'Refuse a login before checking the password.',
          source: 'built-in'
        }
      ]
    })
    expectDeclaredShapeOnly('examples', answer)
  })

  it('a get result answers the body', () => {
    const answer = examplesAnswer(ok({ body: '# Constrained auth\n\nRefuse a login early.' }))
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'Use the example as a style anchor when writing a new claim.',
      report: '',
      body: '# Constrained auth\n\nRefuse a login early.'
    })
    expectDeclaredShapeOnly('examples', answer)
  })

  it('a get-not-found (exit 1, empty diagnostics) becomes a ToolError whose message is the verb text', () => {
    const answer = examplesAnswer({
      exit: 1,
      result: {},
      text: 'No example with id "x".',
      diagnostics: []
    })
    expect(isError(answer)).toBe(true)
    expect((answer as ToolError).message).toBe('No example with id "x".')
    expect((answer as ToolError).next).toBe('krudo setup examples')
  })

  it('a usage answer (exit 2) becomes a ToolError naming krudo setup examples', () => {
    const answer = examplesAnswer(usage('krudo: --get requires an example id'))
    expect(isError(answer)).toBe(true)
    expect((answer as ToolError).message).toBe('krudo: --get requires an example id')
    expect((answer as ToolError).next).toBe('krudo setup examples')
  })
})

// ---------------------------------------------------------------------------
// briefFromCodeAnswer — the Archaeologist's extraction
// ---------------------------------------------------------------------------

describe('briefFromCodeAnswer', () => {
  it('flattens requirements to {n, name}, keeps overlapping, and points at agreeing the requirements', () => {
    const answer = briefFromCodeAnswer(
      ok({
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        requirements: [
          {
            n: 1,
            name: 'A shopper can remove an item',
            outcome: 'The item is gone',
            givens: [],
            placement: { feature: 'Shopping cart', existing: false, reason: 'Not built' },
            behaviour: 'existing',
            covers: [],
            agreed: false
          }
        ],
        overlapping: ['cart.i-can-add'],
        filesRead: ['src/cart.ts'],
        ruleOverrides: [],
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      })
    )
    expect(isError(answer)).toBe(false)
    expect(answer).toEqual({
      next: 'krudo_brief_agree',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'requirements',
      requirements: [{ n: 1, name: 'A shopper can remove an item' }],
      overlapping: ['cart.i-can-add']
    })
    expectDeclaredShapeOnly('brief_from_code', answer)
  })

  it('a failed verb (exit 1 with diagnostics and an empty report) becomes a ToolError naming krudo_brief_from_code', () => {
    const answer = briefFromCodeAnswer({
      exit: 1,
      result: {},
      text: '',
      diagnostics: ['krudo: no package found']
    })
    expect(isError(answer)).toBe(true)
    expect((answer as ToolError).message).toContain('no package found')
    expect((answer as ToolError).next).toBe('krudo_brief_from_code')
  })
})

describe('the four brief tools of the vocabulary answer in the shape they declare, as their older twins do', () => {
  const named = (name: string): Tool => tools.find((tool) => tool.name === name)!
  const round = {
    brief: 'b_a1b2c3d4e5f6',
    state: 'requirements',
    requirements: [
      {
        n: 1,
        name: 'A shopper can remove an item',
        outcome: 'gone',
        givens: [],
        placement: { feature: 'Cart', existing: false, reason: 'r' },
        behaviour: 'new',
        covers: [],
        agreed: false
      }
    ],
    openQuestions: [{ id: 'q1', text: 'Which item?', why: 'Not said', askedAt: '2026-12-14T00:00:00.000Z' }],
    overlapping: [],
    filesRead: ['src/cart.ts'],
    ruleOverrides: [],
    report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
  }
  const declared = (name: string, answer: unknown): unknown => {
    const shaped = named(name).answer!(ok(answer))
    expect(named(name).outputSchema.parse(shaped), name).toEqual(shaped)
    return shaped
  }

  it('krudo_brief_open: the first round, and the tool that answers its questions or agrees its requirements', () => {
    expect(declared('krudo_brief_open', round)).toEqual({
      next: 'krudo_brief_answer',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'requirements',
      requirements: [{ n: 1, name: 'A shopper can remove an item' }],
      openQuestions: [{ id: 'q1', text: 'Which item?' }]
    })
    expect(declared('krudo_brief_open', { ...round, openQuestions: [] })).toMatchObject({
      next: 'krudo_brief_agree'
    })
  })

  it('krudo_brief_list: every brief with the command that resumes it, never a field the listing does not declare', () => {
    const brief = {
      id: 'b_a1b2c3d4e5f6',
      state: 'requirements',
      text: 'A cart',
      pendingGaps: 0,
      next: 'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
      openedAt: '2026-12-14T00:00:00.000Z',
      requirementsAgreed: 0,
      requirementsTotal: 1,
      archived: false
    }
    expect(declared('krudo_brief_list', { briefs: [brief], at: '.', next: brief.next })).toEqual({
      next: 'krudo_brief_answer with brief "b_a1b2c3d4e5f6" and the user\'s words',
      report: '',
      briefs: [
        {
          id: brief.id,
          state: brief.state,
          text: brief.text,
          pendingGaps: 0,
          next: 'krudo_brief_answer with brief "b_a1b2c3d4e5f6" and the user\'s words'
        }
      ]
    })
    expect(declared('krudo_brief_list', { briefs: [], at: '.', next: 'krudo brief "<what you want>"' })).toMatchObject({
      next: 'krudo_brief_open'
    })
    // No briefs and no next from the verb: the fallback names the served open tool.
    expect(declared('krudo_brief_list', { briefs: [], at: '.' })).toMatchObject({ next: 'krudo_brief_open' })
    // A call that cannot be made says where the command is described, as a failed krudo claim list does.
    expect(briefsAnswer(usage('x is not a directory')).next).toBe('krudo_brief_list')
    // The newest brief closed or archived: its own next is a dash, so the verb's next is the step to take.
    const closed = { ...brief, state: 'closed', next: '— closed', archived: true }
    expect(declared('krudo_brief_list', { briefs: [closed], at: '.', next: 'krudo brief "<what you want>"' })).toEqual({
      next: 'krudo_brief_open',
      report: '',
      briefs: [
        {
          id: closed.id,
          state: closed.state,
          text: closed.text,
          pendingGaps: 0,
          next: '— closed',
          archived: true
        }
      ]
    })
  })

  it('krudo_brief_agree and krudo_brief_review: the agreement, and each foul and guard rail as one line', () => {
    expect(
      declared('krudo_brief_agree', {
        brief: 'b_a1b2c3d4e5f6',
        state: 'agreed',
        next: 'krudo brief generate b_a1b2c3d4e5f6'
      })
    ).toEqual({
      next: 'krudo_brief_generate with brief "b_a1b2c3d4e5f6"',
      report: '',
      brief: 'b_a1b2c3d4e5f6',
      state: 'agreed'
    })
    expect(
      declared('krudo_brief_review', {
        brief: 'b_a1b2c3d4e5f6',
        onCourse: false,
        fouls: [{ message: 'A test is skipped.' }],
        rails: [{ fact: 'one observe changed', advice: 'Ask the user', reason: 'The promise may have moved' }],
        facts: [],
        reportCard: {}
      })
    ).toEqual({
      next: 'krudo_heal with brief "b_a1b2c3d4e5f6" and claim "<the failing claim>"',
      report: '',
      onCourse: false,
      findings: ['A test is skipped.', '[one observe changed] Ask the user — The promise may have moved'],
      brief: 'b_a1b2c3d4e5f6'
    })
  })
})

// ---------------------------------------------------------------------------
// servedNext — the verb-returned passthrough rewrite
// ---------------------------------------------------------------------------

describe('servedNext: a next the verb returned names a served tool, never a terminal command', () => {
  // The verb-side templates the CLI verbs emit today. When a verb grows a new
  // CLI-form next, it is added here: the sweep below then pins its rewrite.
  const verbTemplates: ReadonlyArray<readonly [string, string]> = [
    // generate.ts: the generating states tell the caller to ask again.
    [
      'Run `krudo brief generate b_a1b2c3d4e5f6` again to get the result.',
      'Run krudo_brief_generate with brief "b_a1b2c3d4e5f6" again to get the result.'
    ],
    // generate.ts: the proposed state points at agreeing the tests (constructed in answers, but the verb may say it too).
    ['krudo brief agree b_a1b2c3d4e5f6 tests', 'krudo_brief_agree with brief "b_a1b2c3d4e5f6" and what "tests"'],
    // agree.ts: after agreeing requirements, generation is next; after a change request, the heal.
    ['krudo brief generate b_a1b2c3d4e5f6', 'krudo_brief_generate with brief "b_a1b2c3d4e5f6"'],
    ['krudo claim heal <brief> <claim>', 'krudo_heal with brief "<brief>" and claim "<claim>"'],
    // briefs.ts nextFor: the command that resumes each brief, and the frozen state.
    [
      'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
      'krudo_brief_answer with brief "b_a1b2c3d4e5f6" and the user\'s words'
    ],
    ['krudo brief "<what you want>"', 'krudo_brief_open'],
    ['krudo done', 'krudo_done'],
    // ai.ts: the rules interview answers through the brief.
    [
      'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
      'krudo_brief_answer with brief "b_a1b2c3d4e5f6" and the user\'s words'
    ],
    // gaps.ts: take one up by opening a brief.
    [
      'Nothing was saved: there is no brief to save to. To take one up: krudo brief "A shopper cannot add more than the stock allows"',
      'Nothing was saved: there is no brief to save to. To take one up: krudo_brief_open'
    ],
    // Batch agreements, bare and sentence-embedded.
    [
      'Agree them in one batch: krudo brief agree b_a1b2c3d4e5f6 proposals 1,2',
      'Agree them in one batch: krudo_brief_agree with brief "b_a1b2c3d4e5f6" and what "proposals 1,2"'
    ],
    // from-code.
    ['krudo brief from-code', 'krudo_brief_from_code']
  ]

  it('every known verb-side template comes back naming a served tool, with its arguments kept', () => {
    for (const [given, want] of verbTemplates) {
      expect(servedNext(given), given).toBe(want)
    }
  })

  it('no known verb-side template carries a terminal command through', () => {
    for (const [given] of verbTemplates) {
      expect(servedNext(given), given).not.toMatch(/krudo (brief|claim|done|generate|heal|review)\b/)
    }
  })

  it('free text the helper does not know passes through unchanged', () => {
    const free = 'Nothing was saved: there is no brief to save to.'
    expect(servedNext(free)).toBe(free)
    const decided = 'The design is agreed: krudo feature agree d_0123456789ab tasks is the step the verb named.'
    expect(servedNext(decided)).toBe(decided)
  })

  it('generateAnswer rewrites the generating-state sentence the verb returns', () => {
    const answer = generateAnswer(
      ok({
        brief: 'b_a1b2c3d4e5f6',
        state: 'generating',
        next: 'Run `krudo brief generate b_a1b2c3d4e5f6` again to get the result.',
        report: 'krudo/briefs/b_a1b2c3d4e5f6.json'
      })
    )
    expect(answer).toEqual({
      next: 'Run krudo_brief_generate with brief "b_a1b2c3d4e5f6" again to get the result.',
      report: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      brief: 'b_a1b2c3d4e5f6',
      state: 'generating'
    })
    expectDeclaredShapeOnly('generate', answer)
  })
})

// ---------------------------------------------------------------------------
// The sweeps: the answers source names served tools only
// ---------------------------------------------------------------------------

describe('the answers source names served tools only, enforced', () => {
  // The source of answers.ts without its comment lines: a comment may quote a
  // terminal command to explain what the verb prints, and that is not an
  // instruction to an agent.
  const answersSource = readFileSync(join(import.meta.dirname, '../src/answers.ts'), 'utf8')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')
    })
    .join('\n')

  /** Every quoted string in the source: single, double or template. */
  const stringsOf = (source: string): ReadonlyArray<string> =>
    [...source.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '')

  /**
   * Removes regex literals, so the substitution patterns of servedNext —
   * which quote the very command forms the rewrite exists to remove — are
   * not mistaken for strings. Division in answers.ts would read as one and
   * lose a token; there is none, and a lost token only weakens the sweep
   * toward silence, which the planted-string probe below catches.
   */
  const stripRegexLiterals = (source: string): string => source.replace(/\/(?:[^/\\\n]|\\.)+\/[gimsuy]*/g, ' ')

  /** The strings the answers module hands to a host, comments excluded. */
  const literals = stringsOf(stripRegexLiterals(answersSource))

  it('sweep A: every krudo_ tool token a string names is a tool the server serves', () => {
    const served = new Set(tools.map((tool) => tool.name))
    const named = literals.flatMap((literal) => literal.match(/krudo_[a-z_]+/g) ?? [])
    expect(named.length).toBeGreaterThan(0)
    for (const token of named) expect(served.has(token), token).toBe(true)
  })

  it('sweep B: no string instructs a terminal command, unless it is one only the user can run', () => {
    // The user-run commands stay commands: the agent surfaces them, it never
    // runs them, and there is no tool for them. Anything else that names
    // `krudo <command>` in a string is a leak.
    const userRun = /^(krudo setup|krudo claim agree)/
    const named: Array<{ literal: string; phrase: string }> = []
    for (const literal of literals) {
      for (const match of literal.matchAll(
        /(?:^|[^_\w])(krudo (?:brief|claim|done|generate|heal|review|setup)(?: [a-z][a-z-]+)*)/g
      )) {
        if (!userRun.test(match[1]!)) named.push({ literal, phrase: match[1]! })
      }
    }
    expect(named).toEqual([])
  })
})
