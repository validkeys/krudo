import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { briefCmd } from '../src/brief.js'
import { answerCmd } from '../src/answer.js'
import { read as readBrief } from '../src/briefstore.js'
import type { BriefResult } from '../src/brief.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  delete process.env['KRUDO_MODEL_REPLAY']
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-answer-'))
  dirs.push(dir)
  return dir
}

const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  return dir
}

// ---------------------------------------------------------------------------
// Replay helpers
// ---------------------------------------------------------------------------

const goodAnalystOutput = {
  requirements: [
    {
      name: 'A signed-in shopper can remove an item',
      outcome: 'The item is no longer in the cart',
      givens: ['a signed-in shopper', 'an item in the cart'],
      placement: { feature: 'Shopping cart', existing: false, reason: 'Not yet built' },
      behaviour: 'new',
      covers: []
    }
  ],
  openQuestions: [{ id: 'q1', text: 'Should signed-out shoppers be able to remove items?', why: 'Brief does not say' }],
  overlapping: []
}

const updatedAnalystOutput = {
  requirements: [
    {
      name: 'A signed-in shopper can remove an item',
      outcome: 'The item is no longer in the cart',
      givens: ['a signed-in shopper', 'an item in the cart'],
      placement: { feature: 'Shopping cart', existing: false, reason: 'Not yet built' },
      behaviour: 'new',
      covers: []
    }
  ],
  openQuestions: [],
  overlapping: []
}

const writeReplay = (dir: string, answers: Array<unknown>): string => {
  const replayFile = join(dir, 'replay.json')
  writeFileSync(replayFile, JSON.stringify({ answers }))
  process.env['KRUDO_MODEL_REPLAY'] = replayFile
  return replayFile
}

// ---------------------------------------------------------------------------
// Capture helpers
// ---------------------------------------------------------------------------

let stdout = ''
let stderr = ''

const capture = (): void => {
  stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

const runBrief = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  return briefCmd.main([...args], cwd)
}

const runAnswer = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  return answerCmd.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it('answer exits 0, the result has updated requirements, and the brief holds one round', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput, updatedAnalystOutput])

  // Open a brief first.
  await runBrief(['Let a shopper remove an item', '--json'], pkg)
  const briefResult = JSON.parse(stdout) as BriefResult
  const briefId = briefResult.brief

  // Answer the first question.
  const exit = await runAnswer([briefId, 'No, only signed-in shoppers', '--json'], pkg)
  expect(exit).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toHaveLength(1)
  expect(result.requirements[0]?.name).toContain('signed-in')

  // The brief file holds a round with the user's words.
  const brief = readBrief(pkg, briefId)
  expect(brief).toBeDefined()
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds).toHaveLength(1)
  expect(userRounds[0]?.text).toBe('No, only signed-in shoppers')
})

it('the round records afterMs and by user', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput, updatedAnalystOutput])

  await runBrief(['A brief', '--json'], pkg)
  const briefResult = JSON.parse(stdout) as BriefResult
  const briefId = briefResult.brief

  const exit = await runAnswer([briefId, 'My answer', '--json'], pkg)
  expect(exit).toBe(0)

  const brief = readBrief(pkg, briefId)
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds[0]?.by).toBe('user')
  expect(typeof userRounds[0]?.afterMs).toBe('number')
  expect(userRounds[0]?.afterMs).toBeGreaterThanOrEqual(0)
})

it('an unknown brief id exits 1 and names krudo brief', async () => {
  const pkg = makePackage()
  const exit = await runAnswer(['b_000000000000', 'some answer'], pkg)
  expect(exit).toBe(1)
  expect(stdout + stderr).toContain('krudo brief')
})

it('a second answer gives a brief with two user rounds, in order', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput, updatedAnalystOutput, updatedAnalystOutput])

  await runBrief(['A brief', '--json'], pkg)
  const briefResult = JSON.parse(stdout) as BriefResult
  const briefId = briefResult.brief

  await runAnswer([briefId, 'First answer', '--json'], pkg)
  await runAnswer([briefId, 'Second answer', '--json'], pkg)

  const brief = readBrief(pkg, briefId)
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds).toHaveLength(2)
  expect(userRounds[0]?.text).toBe('First answer')
  expect(userRounds[1]?.text).toBe('Second answer')
})

it('the new question from the second round is stored with an askedAt time', async () => {
  const pkg = makePackage()
  const replay = scratch()
  // First brief gets a question; answer round gets a new question.
  const outputWithNewQuestion = {
    ...updatedAnalystOutput,
    openQuestions: [
      { id: 'q2', text: 'Are items kept in the cart after session ends?', why: 'Need to know for persistence' }
    ]
  }
  writeReplay(replay, [goodAnalystOutput, outputWithNewQuestion])

  await runBrief(['A brief', '--json'], pkg)
  const briefResult = JSON.parse(stdout) as BriefResult
  const briefId = briefResult.brief

  await runAnswer([briefId, 'My answer', '--json'], pkg)
  const result = JSON.parse(stdout) as BriefResult

  expect(result.openQuestions).toHaveLength(1)
  expect(result.openQuestions[0]?.askedAt).toBeDefined()
  expect(typeof result.openQuestions[0]?.askedAt).toBe('string')
})
