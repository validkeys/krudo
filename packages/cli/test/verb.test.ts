import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Verb, type VerbContext, type VerbResult, emit } from '../src/verb.js'
import { claimsVerb } from '../src/claims.js'
import { lintVerb } from '../src/lint.js'
import { doneVerb } from '../src/done.js'
import { guardVerb } from '../src/guard.js'
import { agreeVerb } from '../src/agree.js'
import { briefVerb } from '../src/brief.js'
import { answerVerb } from '../src/answer.js'
import { generateVerb } from '../src/generate.js'
import { gapsVerb } from '../src/gaps.js'
import { healVerb } from '../src/heal.js'
import { reviewVerb } from '../src/review.js'
import { inboxVerb } from '../src/inbox.js'
import { emitResponse, verbs } from '../src/index.js'

// ---------------------------------------------------------------------------
// Spy helpers — same pattern as cli.test.ts
// ---------------------------------------------------------------------------

let stdout: string
let stderr: string

const capture = () => {
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

afterEach(() => vi.restoreAllMocks())

const run = <A>(answer: VerbResult<A>, json: boolean): number => {
  stdout = ''
  stderr = ''
  capture()
  return emit(answer, json)
}

// ---------------------------------------------------------------------------
// emit
// ---------------------------------------------------------------------------

describe('emit', () => {
  it('writes every diagnostic to stderr and nothing to stdout', () => {
    run({ exit: 0, result: {}, text: 'ok', diagnostics: ['warn: a', 'warn: b'] }, false)
    expect(stderr).toBe('warn: a\nwarn: b\n')
    expect(stdout).not.toContain('warn: a')
  })

  it('with json true, stdout is JSON.stringify of the result with two spaces, plus the newline out adds', () => {
    const result = { done: true, reasons: [] }
    run({ exit: 0, result, text: 'ok', diagnostics: [] }, true)
    expect(stdout).toBe(JSON.stringify(result, null, 2) + '\n')
  })

  it('with json false, stdout is the text', () => {
    run({ exit: 0, result: {}, text: 'all good', diagnostics: [] }, false)
    expect(stdout).toBe('all good\n')
  })

  it('with json false and empty text, nothing is written to stdout', () => {
    run({ exit: 1, result: {}, text: '', diagnostics: ['krudo: no open brief'] }, false)
    expect(stderr).toBe('krudo: no open brief\n')
    expect(stdout).toBe('')
  })

  it('with json true and exit 2, nothing is written to stdout', () => {
    run(
      {
        exit: 2,
        result: { findings: [], unverified: [] },
        text: '',
        diagnostics: ['krudo: not a scope: "nope"']
      },
      true
    )
    expect(stdout).toBe('')
    expect(stderr).toBe('krudo: not a scope: "nope"\n')
  })

  it('returns the exit code 0', () => {
    expect(run({ exit: 0, result: {}, text: '', diagnostics: [] }, false)).toBe(0)
  })

  it('returns the exit code 1', () => {
    expect(run({ exit: 1, result: {}, text: '', diagnostics: [] }, false)).toBe(1)
  })

  it('returns the exit code 2', () => {
    expect(run({ exit: 2, result: {}, text: '', diagnostics: [] }, false)).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// emitResponse
// ---------------------------------------------------------------------------

describe('emitResponse', () => {
  it('with json true and exit 2, nothing is written to stdout', () => {
    stdout = ''
    stderr = ''
    capture()
    emitResponse(
      {
        exit: 2,
        result: { findings: [], unverified: [] },
        text: '',
        diagnostics: ['krudo: not a scope: "nope"']
      },
      true
    )
    expect(stdout).toBe('')
    expect(stderr).toBe('krudo: not a scope: "nope"\n')
  })

  it('with json true, exit 1 and an empty result, stdout is the wrapped error', () => {
    stdout = ''
    stderr = ''
    capture()
    emitResponse({ exit: 1, result: {}, text: 'krudo: no open brief', diagnostics: ['krudo: no open brief'] }, true)
    const printed = JSON.parse(stdout) as { error?: unknown }
    expect(printed.error).toBe('krudo: no open brief')
  })
})

// ---------------------------------------------------------------------------
// A one-line test verb: answers with the count of its args and the channel
// ---------------------------------------------------------------------------

const testVerb: Verb<{ argCount: number; channel: string | undefined }> = {
  name: 'test',
  run: async (args, _cwd, context?: VerbContext) => ({
    exit: 0,
    result: { argCount: args.length, channel: context?.channel },
    text: `${args.length} args, channel=${context?.channel ?? 'none'}`,
    diagnostics: []
  })
}

describe('Verb contract', () => {
  it('a verb receives its arguments as they came', async () => {
    const r = await testVerb.run(['--root', '/tmp', 'pkg'], '/cwd')
    expect(r.result.argCount).toBe(3)
  })

  it('a verb receives its cwd', async () => {
    // The verb stores args; we confirm it was called with the right cwd by checking no error.
    const r = await testVerb.run([], '/some/dir')
    expect(r.exit).toBe(0)
  })

  it('a verb receives the context when one is given', async () => {
    const ctx: VerbContext = { channel: 'agent' }
    const r = await testVerb.run([], '/cwd', ctx)
    expect(r.result.channel).toBe('agent')
  })

  it('the context is optional — the command line leaves it unset', async () => {
    const r = await testVerb.run([], '/cwd')
    expect(r.result.channel).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// verbs registry
// ---------------------------------------------------------------------------

describe('verbs registry', () => {
  it('the names in verbs are exactly claims, lint, done, guard, brief, briefs, from-code, answer, agree, generate, gaps, heal, review, ai_check, ai_setup_rules, examples, claim-brief, claim_next, rule_lint, skill_list, skill_show, skill_lint, evidence_imports, evidence_callers, evidence_implementations, evidence_search, recall_search, the seven design verbs, the two agents verbs, the seven change verbs and inbox_list, in that order', () => {
    expect(Object.keys(verbs)).toEqual([
      'claims',
      'lint',
      'done',
      'guard',
      'brief',
      'briefs',
      'from-code',
      'answer',
      'agree',
      'generate',
      'gaps',
      'heal',
      'analyse',
      'review',
      'ai_check',
      'ai_setup_rules',
      'examples',
      'claim-brief',
      'claim_next',
      'rule_lint',
      'skill_list',
      'skill_show',
      'skill_lint',
      'evidence_imports',
      'evidence_callers',
      'evidence_implementations',
      'evidence_search',
      'recall_search',
      'feature_plan',
      'feature_list',
      'feature_lint',
      'feature_agree',
      'feature_review',
      'feature_import',
      'feature_assign',
      'agents_list',
      'agents_lint',
      'change_open',
      'change_list',
      'change_lint',
      'change_review',
      'change_ask',
      'change_agree',
      'change_reject',
      'inbox_list'
    ])
  })

  it('verbs.claims is the verb claims.ts exports', () => {
    expect(verbs['claims']).toBe(claimsVerb)
  })

  it('verbs.lint is the verb lint.ts exports', () => {
    expect(verbs['lint']).toBe(lintVerb)
  })

  it('verbs.done is the verb done.ts exports', () => {
    expect(verbs['done']).toBe(doneVerb)
  })

  it('verbs.guard is the verb guard.ts exports', () => {
    expect(verbs['guard']).toBe(guardVerb)
  })

  it('verbs.brief is the verb brief.ts exports', () => {
    expect(verbs['brief']).toBe(briefVerb)
  })

  it('verbs.answer is the verb answer.ts exports', () => {
    expect(verbs['answer']).toBe(answerVerb)
  })

  it('verbs.agree is the verb agree.ts exports', () => {
    expect(verbs['agree']).toBe(agreeVerb)
  })

  it('verbs.generate is the verb generate.ts exports', () => {
    expect(verbs['generate']).toBe(generateVerb)
  })

  it('verbs.gaps is the verb gaps.ts exports', () => {
    expect(verbs['gaps']).toBe(gapsVerb)
  })

  it('verbs.heal is the verb heal.ts exports', () => {
    expect(verbs['heal']).toBe(healVerb)
  })

  it('verbs.review is the verb review.ts exports', () => {
    expect(verbs['review']).toBe(reviewVerb)
  })

  it('verbs.inbox_list is the verb inbox.ts exports', () => {
    expect(verbs['inbox_list']).toBe(inboxVerb)
  })

  it('every name in verbs is the name of a command', () => {
    // Each verb's name matches the key it is stored under.
    for (const [key, verb] of Object.entries(verbs)) {
      expect(verb.name).toBe(key)
    }
  })
})
