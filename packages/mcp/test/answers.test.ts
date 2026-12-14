import { describe, expect, it } from 'vitest'
import {
  claimsAnswer,
  briefAnswer,
  answerAnswer,
  agreeAnswer,
  generateAnswer,
  healAnswer,
  reviewAnswer,
  gapsAnswer,
  doneAnswer,
  unknownBrief,
  needsTheUser,
  notReady,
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
    expect(answer.next).toContain('krudo review')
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
  it('unknownBrief of b_x gives an error whose message has b_x and the words krudo brief', () => {
    const err = unknownBrief('b_x')
    expect(err.message).toContain('b_x')
    expect(err.message).toContain('krudo brief')
  })

  it('needsTheUser names the terminal', () => {
    const err = needsTheUser('krudo agree b_x requirements')
    expect(err.message).toContain('terminal')
    expect(err.next).toBe('krudo agree b_x requirements')
  })

  it('notReady names the config command', () => {
    const err = notReady()
    expect(err.message).toContain('krudo config')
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
    for (const fn of [briefAnswer, answerAnswer, agreeAnswer, generateAnswer, healAnswer, reviewAnswer, gapsAnswer]) {
      const answer = fn(failed)
      expect(isError(answer)).toBe(true)
      expect((answer as ToolError).message).toContain('no model configured')
    }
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
      diagnostics: ['Approve with: krudo agree b_a1b2c3d4e5f6 change 1']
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
