import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { briefCmd } from '../src/brief.js'
import { answerCmd, answerVerb } from '../src/answer.js'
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
  delete process.env['KRUDO_DECISION_REPLAY']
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

/** Points KRUDO_DECISION_REPLAY at a file of the decider's answers, so the decision is replayed too. */
const writeDecisions = (answers: ReadonlyArray<unknown>): void => {
  const file = join(scratch(), 'decisions.json')
  writeFileSync(file, JSON.stringify({ answers }))
  process.env['KRUDO_DECISION_REPLAY'] = file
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

it('an unknown brief id exits 1 and names krudo brief once on stderr with empty stdout', async () => {
  const pkg = makePackage()
  const exit = await runAnswer(['b_000000000000', 'some answer'], pkg)
  expect(exit).toBe(1)
  expect(stdout).toBe('')
  expect(stderr).toContain('krudo brief')
  expect(stderr.match(/no brief b_000000000000/g)).toHaveLength(1)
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

// ---------------------------------------------------------------------------
// m8-009: `krudo answer` declines proposed tests
// ---------------------------------------------------------------------------

it('a brief in state proposed: `krudo answer` declines and takes back what was placed', async () => {
  const pkg = makePackage()

  // Write a claim file that was "placed" by generate.
  mkdirSync(join(pkg, 'krudo'), { recursive: true })
  const claimFile = join(pkg, 'krudo', 'SHOP-R.add-item.ts')
  writeFileSync(claimFile, `export const addItem = 'placed'\n`)

  // Create a brief in proposed state with that file listed as applied.
  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
  let brief = openBrief(pkg, 'test brief', new Date())
  brief = {
    ...brief,
    state: 'proposed' as const,
    requirements: [
      {
        n: 1,
        name: 'A shopper can add an item',
        outcome: 'x',
        givens: [],
        placement: { feature: 'F', existing: false, reason: 'r' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      }
    ],
    applied: ['krudo/SHOP-R.add-item.ts']
  }
  // Manually add the barrel line too.
  writeFileSync(join(pkg, 'krudo', 'index.ts'), `export { addItem } from './SHOP-R.add-item.js'\n`)
  saveBrief(pkg, brief)
  const briefId = brief.id

  // Run krudo answer with a decline message.
  const { existsSync } = await import('node:fs')
  let _stdout2 = ''
  let _stderr2 = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
    _stdout2 += String(t)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
    _stderr2 += String(t)
    return true
  })
  const exit = await answerCmd.main([briefId, 'The second claim is wrong'], pkg)
  vi.restoreAllMocks()
  expect(exit).toBe(0)

  // The placed file should be gone.
  expect(existsSync(claimFile)).toBe(false)

  // The brief should be in state agreed.
  const { read: readBriefFn } = await import('../src/briefstore.js')
  const updated = readBriefFn(pkg, briefId)
  expect(updated!.state).toBe('agreed')

  // The applied list should be empty.
  expect(updated!.applied).toHaveLength(0)

  // The words should be kept as a round.
  const userRounds = updated!.rounds.filter((r: { by: string }) => r.by === 'user')
  expect(userRounds.some((r: { text: string }) => r.text === 'The second claim is wrong')).toBe(true)
})

it('after the decline, krudo/lock.json does not exist', async () => {
  const pkg = makePackage()
  mkdirSync(join(pkg, 'krudo'), { recursive: true })
  const claimFile = join(pkg, 'krudo', 'SHOP-R.add-item.ts')
  writeFileSync(claimFile, `export const addItem = 'placed'\n`)
  writeFileSync(join(pkg, 'krudo', 'index.ts'), `export { addItem } from './SHOP-R.add-item.js'\n`)

  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
  let brief = openBrief(pkg, 'test brief 2', new Date())
  brief = {
    ...brief,
    state: 'proposed' as const,
    requirements: [
      {
        n: 1,
        name: 'Req',
        outcome: 'x',
        givens: [],
        placement: { feature: 'F', existing: false, reason: 'r' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      }
    ],
    applied: ['krudo/SHOP-R.add-item.ts']
  }
  saveBrief(pkg, brief)

  let _stdout2 = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
    _stdout2 += String(t)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  await answerCmd.main([brief.id, 'Decline everything'], pkg)
  vi.restoreAllMocks()

  const { existsSync } = await import('node:fs')
  expect(existsSync(join(pkg, 'krudo', 'lock.json'))).toBe(false)
})

// ---------------------------------------------------------------------------
// m10-007: relayedBy
// ---------------------------------------------------------------------------

it('a round sent with channel agent is by user with relayedBy agent', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput, updatedAnalystOutput])

  // Open a brief first.
  await runBrief(['Let a shopper remove an item', '--json'], pkg)
  const briefResult = JSON.parse(stdout) as BriefResult
  const briefId = briefResult.brief

  // Run answerVerb.run with channel 'agent'.
  const result = await answerVerb.run([briefId, 'No, only signed-in shoppers'], pkg, { channel: 'agent' })
  expect(result.exit).toBe(0)

  const brief = readBrief(pkg, briefId)
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds[0]?.relayedBy).toBe('agent')
  expect(userRounds[0]?.by).toBe('user')
})

it('a round with no channel is by user with no relayedBy', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput, updatedAnalystOutput])

  await runBrief(['Let a shopper remove an item', '--json'], pkg)
  const briefResult = JSON.parse(stdout) as BriefResult
  const briefId = briefResult.brief

  // Run answerVerb.run without a context.
  const result = await answerVerb.run([briefId, 'No, only signed-in shoppers'], pkg)
  expect(result.exit).toBe(0)

  const brief = readBrief(pkg, briefId)
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds[0]?.relayedBy).toBeUndefined()
  expect(userRounds[0]?.by).toBe('user')
})

// ---------------------------------------------------------------------------
// The decision before the Analyst
// ---------------------------------------------------------------------------

it('an ask verdict on answer keeps no requirement, saves the questions the Analyst asked, and names the files it read', async () => {
  const pkg = makePackage()
  mkdirSync(join(pkg, 'src'), { recursive: true })
  writeFileSync(join(pkg, 'src', 'cart.ts'), 'export const addToCart = 1\n')
  const replay = scratch()

  // The brief is opened with the Analyst alone replayed. The answer is weighed too.
  // The Analyst's second answer carries a requirement: none of it is kept.
  const asked = {
    ...updatedAnalystOutput,
    openQuestions: [{ id: 'q2', text: 'May a guest remove items?', why: 'The answer did not say' }]
  }
  writeReplay(replay, [goodAnalystOutput, asked])
  await runBrief(['Let a shopper remove an item', '--json'], pkg)
  const briefId = (JSON.parse(stdout) as BriefResult).brief
  writeDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'ask', missing: ['Who may remove items?'] }
  ])

  const exit = await runAnswer([briefId, 'Only signed-in shoppers', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toEqual([])
  expect(result.openQuestions.map((q) => q.text)).toEqual(['May a guest remove items?'])
  expect(result.filesRead).toEqual(['src/cart.ts'])
  const brief = readBrief(pkg, briefId)
  expect(brief?.requirements).toEqual([])
  expect(brief?.questions.map((q) => q.id)).toEqual(['q2'])
  expect(brief?.rounds.filter((r) => r.by === 'user').map((r) => r.text)).toEqual(['Only signed-in shoppers'])
})

// ---------------------------------------------------------------------------
// Amendments: answering a frozen brief
// ---------------------------------------------------------------------------

/** Opens a frozen brief with one agreed requirement, as after `krudo agree tests`. */
const makeFrozenBriefWithRequirement = async (pkg: string): Promise<string> => {
  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'frozen' as const,
    requirements: [
      {
        n: 1,
        name: 'A shopper can add an item',
        outcome: 'Item appears in the cart',
        givens: [],
        placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      }
    ]
  }
  saveBrief(pkg, brief)
  return brief.id
}

it('answering a frozen brief keeps the agreed requirements and adds the Analyst proposals as amendments, not agreed', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [updatedAnalystOutput])
  writeDecisions([{ verdict: 'enough' }])
  const briefId = await makeFrozenBriefWithRequirement(pkg)

  const exit = await runAnswer([briefId, 'Let a shopper also remove an item', '--json'], pkg)
  expect(exit, stderr + stdout).toBe(0)

  const brief = readBrief(pkg, briefId)
  // The requirement agreed before the freeze stays.
  const kept = brief!.requirements.find((r) => r.name === 'A shopper can add an item')
  expect(kept).toBeDefined()
  expect(kept!.agreed).toBe(true)
  expect(kept!.amendment).toBeUndefined()
  // The Analyst's proposal joined as an amendment, not agreed, numbered after it.
  const amendment = brief!.requirements.find((r) => r.name === 'A signed-in shopper can remove an item')
  expect(amendment).toBeDefined()
  expect(amendment!.amendment).toBe(true)
  expect(amendment!.agreed).toBe(false)
  expect(amendment!.n).toBe(2)
  // The brief is marked amended and waits for the user to agree the requirements.
  expect(brief!.amendment).toBe(true)
  expect(brief!.state).toBe('requirements')
})

it('answering a frozen brief whose proposal repeats an agreed requirement adds no amendment', async () => {
  const pkg = makePackage()
  const replay = scratch()
  // The Analyst proposes the same requirement the brief already agreed.
  writeReplay(replay, [
    {
      ...updatedAnalystOutput,
      requirements: [
        {
          name: 'A shopper can add an item',
          outcome: 'Item appears in the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'Already agreed' },
          behaviour: 'new',
          covers: []
        }
      ]
    }
  ])
  writeDecisions([{ verdict: 'enough' }])
  const briefId = await makeFrozenBriefWithRequirement(pkg)

  const exit = await runAnswer([briefId, 'Do it for signed-in shoppers', '--json'], pkg)
  expect(exit, stderr + stdout).toBe(0)

  const brief = readBrief(pkg, briefId)
  // Nothing new: the proposal repeated the kept requirement by name.
  // No amendment reqs → brief stays frozen, no re-agree cycle needed.
  expect(brief!.requirements).toHaveLength(1)
  expect(brief!.state).toBe('frozen')
})

it('an ask verdict on a frozen brief keeps the requirements and the brief frozen', async () => {
  const pkg = makePackage()
  mkdirSync(join(pkg, 'src'), { recursive: true })
  writeFileSync(join(pkg, 'src', 'cart.ts'), 'export const addToCart = 1\n')
  const replay = scratch()
  const asked = {
    ...updatedAnalystOutput,
    openQuestions: [{ id: 'q2', text: 'May a guest remove items?', why: 'The answer did not say' }]
  }
  writeReplay(replay, [asked])
  const briefId = await makeFrozenBriefWithRequirement(pkg)
  writeDecisions([{ verdict: 'ask', missing: ['Who may remove items?'] }])

  const exit = await runAnswer([briefId, 'Only signed-in shoppers', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const brief = readBrief(pkg, briefId)
  // The brief is still frozen and keeps its agreed requirement.
  expect(brief!.state).toBe('frozen')
  expect(brief!.requirements).toHaveLength(1)
  expect(brief!.requirements[0]!.agreed).toBe(true)
  expect(brief!.questions.map((q) => q.id)).toEqual(['q2'])
})

it('answering a brief that is past requirements is refused: the state stays and the next step is generate', async () => {
  const pkg = makePackage()
  const replay = scratch()
  const redrawn = {
    requirements: [
      {
        name: 'A shopper can remove an item from the cart',
        outcome: 'The item is no longer in the cart',
        givens: ['a signed-in shopper'],
        placement: { feature: 'Shopping cart', existing: false, reason: 'The core of the brief' },
        behaviour: 'new',
        covers: []
      }
    ],
    openQuestions: [],
    overlapping: []
  }
  writeReplay(replay, [redrawn])

  // An agreed brief with one pending gap proposal left over from an old round.
  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
  let brief = openBrief(pkg, 'Remove an item', new Date())
  brief = {
    ...brief,
    state: 'agreed' as const,
    requirements: [
      {
        n: 1,
        name: 'Old requirement',
        outcome: 'x',
        givens: [],
        placement: { feature: 'F', existing: false, reason: 'r' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      },
      {
        n: 2,
        name: 'Old requirement two',
        outcome: 'x',
        givens: [],
        placement: { feature: 'F', existing: false, reason: 'r' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      }
    ],
    proposals: [
      { n: 1, sentence: 'A stale pending gap', kind: 'other', feature: 'F', why: 'w', status: 'pending' },
      { n: 2, sentence: 'An agreed gap', kind: 'other', feature: 'F', why: 'w', status: 'agreed' }
    ]
  }
  saveBrief(pkg, brief)
  writeDecisions([{ verdict: 'enough' }])

  const exit = await runAnswer([brief.id, 'Collapse this to the core: just the removal'], pkg)
  // The guard refuses: an agreed brief has its own next command, and running
  // the Analyst on it would wipe agreed requirements.
  expect(exit).toBe(1)
  expect(stderr).toContain('"agreed" state')
  expect(stderr).toContain(`krudo brief generate ${brief.id}`)

  const updated = readBrief(pkg, brief.id)
  // The brief is untouched: the state, the requirements and the proposals stay.
  expect(updated!.state).toBe('agreed')
  expect(updated!.requirements.map((r) => r.name)).toEqual(['Old requirement', 'Old requirement two'])
  const proposals = updated!.proposals as Array<{ n: number; status: string }>
  expect(proposals.find((p) => p.n === 1)?.status).toBe('pending')
  expect(proposals.find((p) => p.n === 2)?.status).toBe('agreed')
})

// ---------------------------------------------------------------------------
// issue #145: answering a gap-check brief keeps the words as a correction
// ---------------------------------------------------------------------------

/**
 * Opens a gap-check brief with one agreed requirement, one open question and
 * the Author's refusal on record, as after a failed gap check.
 */
const makeGapCheckBrief = async (pkg: string): Promise<string> => {
  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
  let brief = openBrief(pkg, 'Remove an item', new Date())
  brief = {
    ...brief,
    state: 'gap-check' as const,
    requirements: [
      {
        n: 1,
        name: 'A shopper can remove an item',
        outcome: 'The item is no longer in the cart',
        givens: ['a signed-in shopper'],
        placement: { feature: 'Shopping cart', existing: false, reason: 'The core of the brief' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      }
    ],
    questions: [
      {
        id: 'q1',
        text: 'May a guest remove items?',
        why: 'The brief did not say',
        askedAt: new Date().toISOString()
      }
    ],
    lastRefusal: { stage: 'author' as const, reasons: ['x'], at: new Date().toISOString() }
  }
  saveBrief(pkg, brief)
  return brief.id
}

it('a gap-check brief keeps the words as a correction: exit 0, the round is appended, the state stays gap-check, and requirements and questions are intact', async () => {
  const pkg = makePackage()
  const briefId = await makeGapCheckBrief(pkg)
  const before = readBrief(pkg, briefId)!

  const exit = await runAnswer([briefId, 'Use the existing feature file, do not invent a new one', '--json'], pkg)
  expect(exit, stderr + stdout).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  expect(result.state).toBe('gap-check')

  const saved = readBrief(pkg, briefId)!
  expect(saved.state).toBe('gap-check')
  // Exactly one more round, by user, with the words verbatim.
  expect(saved.rounds).toHaveLength(before.rounds.length + 1)
  const userRounds = saved.rounds.filter((r) => r.by === 'user')
  expect(userRounds).toHaveLength(1)
  expect(userRounds[0]?.text).toBe('Use the existing feature file, do not invent a new one')
  // The requirements, questions and refusal are untouched: no Analyst ran.
  expect(saved.requirements).toEqual(before.requirements)
  expect(saved.requirements[0]?.agreed).toBe(true)
  expect(saved.questions).toEqual(before.questions)
  expect(saved.lastRefusal).toEqual(before.lastRefusal)

  // The text names the correction and the next command.
  const textExit = await answerCmd.main([briefId, 'Use the existing feature file, do not invent a new one'], pkg)
  expect(textExit).toBe(0)
  expect(stdout).toContain('your correction was kept')
  expect(stdout).toContain(`krudo brief generate ${briefId}`)
})

it('a gap-check correction sent with channel agent is by user with relayedBy agent', async () => {
  const pkg = makePackage()
  const briefId = await makeGapCheckBrief(pkg)

  // Run answerVerb.run with channel 'agent'.
  const result = await answerVerb.run([briefId, 'Use the existing feature file'], pkg, { channel: 'agent' })
  expect(result.exit).toBe(0)

  const brief = readBrief(pkg, briefId)
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds[0]?.relayedBy).toBe('agent')
  expect(userRounds[0]?.by).toBe('user')
})

it('a gap-check correction with no channel is by user with no relayedBy', async () => {
  const pkg = makePackage()
  const briefId = await makeGapCheckBrief(pkg)

  // Run answerVerb.run without a context.
  const result = await answerVerb.run([briefId, 'Use the existing feature file'], pkg)
  expect(result.exit).toBe(0)

  const brief = readBrief(pkg, briefId)
  const userRounds = brief!.rounds.filter((r) => r.by === 'user')
  expect(userRounds[0]?.relayedBy).toBeUndefined()
  expect(userRounds[0]?.by).toBe('user')
})

it('answer still refuses in generating and closed with the same next-hints', async () => {
  const pkg = makePackage()
  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')

  const openInState = (state: 'generating' | 'closed'): string => {
    let brief = openBrief(pkg, `A ${state} brief`, new Date())
    brief = { ...brief, state }
    saveBrief(pkg, brief)
    return brief.id
  }

  const generatingId = openInState('generating')
  const generatingExit = await runAnswer([generatingId, 'Some words'], pkg)
  expect(generatingExit).toBe(1)
  expect(stderr).toContain('"generating" state')
  expect(stderr).toContain('answer is only for the requirements stage')
  expect(stderr).toContain(`Next: krudo brief generate ${generatingId}`)
  const generating = readBrief(pkg, generatingId)!
  expect(generating.state).toBe('generating')
  expect(generating.rounds).toHaveLength(0)

  const closedId = openInState('closed')
  const closedExit = await runAnswer([closedId, 'Some words'], pkg)
  expect(closedExit).toBe(1)
  expect(stderr).toContain('"closed" state')
  expect(stderr).toContain('answer is only for the requirements stage')
  expect(stderr).toContain('Next: krudo brief list')
  const closed = readBrief(pkg, closedId)!
  expect(closed.state).toBe('closed')
  expect(closed.rounds).toHaveLength(0)
})

// Refactor briefs take no answers
// ---------------------------------------------------------------------------

it('answering a refactor brief exits 1 with a diagnostic naming generate, in any state', async () => {
  const pkg = makePackage()
  const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
  let brief = openBrief(pkg, 'Rename the cart helper', new Date())
  brief = { ...brief, kind: 'refactor' as const, state: 'agreed' as const, requirements: [] }
  saveBrief(pkg, brief)

  const exit = await runAnswer([brief.id, 'some words'], pkg)
  // The guard fires before the state guard: a refactor brief has no questions
  // in any state, and no model is ever called for it.
  expect(exit).toBe(1)
  expect(stdout).toBe('')
  expect(stderr).toContain('krudo: a refactor brief takes no answers')
  expect(stderr).toContain(`Run: krudo brief generate ${brief.id}`)
})
