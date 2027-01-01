import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import { referee, renderRefereeInput, type RefereeInput, type RefereeOutput } from '../../src/roles/referee.js'

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

const makePort = (answers: Array<unknown>): ModelPort => {
  let index = 0
  return {
    ask: () =>
      Effect.sync(() => {
        const answer = answers[index++]
        if (answer instanceof Error) throw answer
        return answer
      })
  }
}

const makeInput = (overrides?: Partial<RefereeInput>): RefereeInput => ({
  driftFacts: [],
  agreedRequirements: ['A shopper can add an item'],
  changedFiles: [],
  foulsAsText: [],
  protectedFiles: [],
  ...overrides
})

/** A well-formed, on-course output with no facts given. */
const goodOnCourse: RefereeOutput = {
  onCourse: true,
  rails: [],
  outsideWork: []
}

/** A well-formed off-course output with one rail citing fact d1. */
const _goodOffCourse: RefereeOutput = {
  onCourse: false,
  rails: [
    { factId: 'd1', advice: 'This work is outside what was agreed', reason: 'File changes are unrelated to the brief' }
  ],
  outsideWork: []
}

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a well-formed output with no facts passes the gate', () => {
  const reasons = referee.gate(goodOnCourse, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a rail that cites an unknown fact id is refused', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [{ factId: 'unknown-fact', advice: 'some advice', reason: 'some reason' }],
    outsideWork: []
  }
  const reasons = referee.gate(
    output,
    makeInput({ driftFacts: [{ id: 'd1', kind: 'changed', sentence: 'stuff changed' }] })
  )
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('unknown-fact')
})

it('onCourse true beside an against fact is refused', () => {
  const output: RefereeOutput = {
    onCourse: true,
    rails: [],
    outsideWork: []
  }
  const reasons = referee.gate(
    output,
    makeInput({
      driftFacts: [{ id: 'd1', kind: 'against', sentence: 'claim failed' }]
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/on.course|against/i)
})

it('onCourse true beside an untouched fact is refused', () => {
  const output: RefereeOutput = {
    onCourse: true,
    rails: [],
    outsideWork: []
  }
  const reasons = referee.gate(
    output,
    makeInput({
      driftFacts: [{ id: 'd1', kind: 'untouched', sentence: 'claim never run' }]
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
})

it('a request for approval that names a claim not agreed is refused', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [],
    outsideWork: [],
    approvalRequest: {
      claim: 'An unknown claim not in agreed requirements',
      newRequirement: 'A new thing',
      reason: 'The product changed'
    }
  }
  const reasons = referee.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/claim|agreed/i)
})

it('outside work that names a file not in the changed list is refused', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [],
    outsideWork: [{ path: 'some/unknown/file.ts', advice: 'why', reason: 'reason' }]
  }
  const reasons = referee.gate(
    output,
    makeInput({
      changedFiles: ['src/known.ts']
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('some/unknown/file.ts')
})

it('outside work that names a changed file is accepted with onCourse false', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [],
    outsideWork: [
      { path: 'src/known.ts', advice: 'looks outside the brief', reason: 'this file is not part of the agreed claims' }
    ]
  }
  const reasons = referee.gate(
    output,
    makeInput({
      changedFiles: ['src/known.ts']
    })
  )
  expect(reasons).toHaveLength(0)
})

it('outside work naming a locked-or-placed file is refused even when the file is in the changed list', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [],
    outsideWork: [
      { path: 'krudo/claims/add-an-item.ts', advice: 'remove it', reason: 'not related to any agreed claim' }
    ]
  }
  const reasons = referee.gate(
    output,
    makeInput({
      changedFiles: ['krudo/claims/add-an-item.ts'],
      protectedFiles: ['krudo/claims/add-an-item.ts']
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('krudo/claims/add-an-item.ts')
  expect(reasons.join(' ')).toMatch(/locked or placed/i)
})

it('outside work naming a locked-or-placed file is refused even when the file is not in the changed list', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [],
    outsideWork: [{ path: 'krudo/claims/add-an-item.ts', advice: 'remove it', reason: 'some reason' }]
  }
  const reasons = referee.gate(
    output,
    makeInput({
      changedFiles: [],
      protectedFiles: ['krudo/claims/add-an-item.ts']
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('krudo/claims/add-an-item.ts')
})

it('outside work naming a changed file still passes when the locked-or-placed list is empty', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [],
    outsideWork: [
      { path: 'src/known.ts', advice: 'looks outside the brief', reason: 'this file is not part of the agreed claims' }
    ]
  }
  const reasons = referee.gate(
    output,
    makeInput({
      changedFiles: ['src/known.ts'],
      protectedFiles: []
    })
  )
  expect(reasons).toHaveLength(0)
})

it('a rail is not refused merely because its reason names a locked-or-placed file', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [
      {
        factId: 'd1',
        advice: 'leave krudo/claims/add-an-item.ts alone',
        reason: 'krudo/claims/add-an-item.ts has nothing to remove'
      }
    ],
    outsideWork: []
  }
  const reasons = referee.gate(
    output,
    makeInput({
      driftFacts: [{ id: 'd1', kind: 'changed', sentence: 'stuff changed' }],
      protectedFiles: ['krudo/claims/add-an-item.ts']
    })
  )
  expect(reasons).toHaveLength(0)
})

it('onCourse true beside any outside work is refused', () => {
  const output: RefereeOutput = {
    onCourse: true,
    rails: [],
    outsideWork: [{ path: 'src/known.ts', advice: 'some advice', reason: 'some reason' }]
  }
  const reasons = referee.gate(
    output,
    makeInput({
      changedFiles: ['src/known.ts']
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
})

it('a rail with an empty reason is refused', () => {
  const output: RefereeOutput = {
    onCourse: false,
    rails: [{ factId: 'd1', advice: 'some advice', reason: '' }],
    outsideWork: []
  }
  const reasons = referee.gate(
    output,
    makeInput({
      driftFacts: [{ id: 'd1', kind: 'changed', sentence: 'stuff' }]
    })
  )
  expect(reasons.length).toBeGreaterThan(0)
})

it('with no fact given, onCourse true passes', () => {
  const reasons = referee.gate(goodOnCourse, makeInput())
  expect(reasons).toHaveLength(0)
})

// ---------------------------------------------------------------------------
// runRole tests
// ---------------------------------------------------------------------------

it.effect('runRole with a scripted port proposes on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodOnCourse])
    const proposal = yield* runRole(referee, makeInput(), referee.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
    expect((proposal.output as any)?.onCourse).toBe(true)
  })
)

// ---------------------------------------------------------------------------
// Renderer tests
// ---------------------------------------------------------------------------

it('renderRefereeInput names the drift facts, the changed files and the fouls', () => {
  const text = renderRefereeInput(
    makeInput({
      driftFacts: [
        { id: 'd1', kind: 'against', sentence: 'The removal failed against the evidence' },
        { id: 'd2', kind: 'untouched', sentence: 'The removal claim never ran' }
      ],
      agreedRequirements: ['A shopper removes an item'],
      changedFiles: ['src/app.ts'],
      foulsAsText: ['evidence claims a pass the kernel never saw']
    })
  )
  expect(text).toContain('<!-- DATA: drift facts -->')
  expect(text).toContain('d1 [against]: The removal failed against the evidence')
  expect(text).toContain('d2 [untouched]: The removal claim never ran')
  expect(text).toContain('<!-- DATA: changed files since the brief was opened -->')
  expect(text).toContain('src/app.ts')
  expect(text).toContain('<!-- DATA: fouls found by the kernel -->')
  expect(text).toContain('- evidence claims a pass the kernel never saw')
  expect(text).not.toContain('A shopper removes an item')
})

it('renderRefereeInput says (none) for empty sections', () => {
  const text = renderRefereeInput(makeInput({ driftFacts: [], changedFiles: [], foulsAsText: [] }))
  expect(text).toContain('<!-- DATA: drift facts -->\n(none)')
  expect(text).toContain('<!-- DATA: changed files since the brief was opened -->\n(none)')
  expect(text).toContain('<!-- DATA: fouls found by the kernel -->\n(none)')
})

it('renderRefereeInput renders the locked-or-placed block after the fouls block', () => {
  const text = renderRefereeInput(
    makeInput({ protectedFiles: ['krudo/claims/add-an-item.ts', 'krudo/claims/remove-an-item.ts'] })
  )
  expect(text).toContain('<!-- DATA: files locked or placed by a brief -->')
  expect(text).toContain(
    "a file listed here is locked or placed by a brief — never advise removing or deferring it; drift from the agreement is already reported by the kernel's fouls"
  )
  expect(text).toContain('krudo/claims/add-an-item.ts')
  expect(text).toContain('krudo/claims/remove-an-item.ts')
  expect(text).toContain('<!-- /DATA -->')
})

it('renderRefereeInput says (none) for an empty locked-or-placed list', () => {
  const text = renderRefereeInput(makeInput({ protectedFiles: [] }))
  expect(text).toContain(
    "<!-- DATA: files locked or placed by a brief -->\na file listed here is locked or placed by a brief — never advise removing or deferring it; drift from the agreement is already reported by the kernel's fouls\n(none)"
  )
})

it('renderRefereeInput keeps all four DATA blocks in order', () => {
  const text = renderRefereeInput(makeInput({ protectedFiles: ['krudo/claims/a.ts'] }))
  const blocks = [
    '<!-- DATA: drift facts -->',
    '<!-- DATA: changed files since the brief was opened -->',
    '<!-- DATA: fouls found by the kernel -->',
    '<!-- DATA: files locked or placed by a brief -->'
  ]
  let at = -1
  for (const block of blocks) {
    const next = text.indexOf(block, at + 1)
    expect(next).toBeGreaterThan(at)
    at = next
  }
})
