import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ModelPort, type ModelRequest } from '@krudo/agents'
import { Effect } from 'effect'
import {
  makeGenerate,
  correctionNoteOf,
  explainTypecheckError,
  typecheckNoteFor,
  buildBatchInput,
  inFlightRegistry,
  acquireBriefLock,
  briefLockFile,
  briefStageFile,
  readStageSidecar,
  releaseBriefLock,
  trackOwnershipOf,
  writeStageSidecar,
  type GenerateResult,
  type GenerateDeps
} from '../src/generate.js'
import { progressStages, batchStage } from '../src/ui.js'
import {
  open as openBrief,
  save as saveBrief,
  read as readBrief,
  type Brief,
  type Requirement
} from '../src/briefstore.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  delete process.env['KRUDO_MODEL_REPLAY']
  delete process.env['KRUDO_SESSION']
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-gen-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Replay helpers
// ---------------------------------------------------------------------------

const writeReplay = (dir: string, answers: Array<unknown>): string => {
  const replayFile = join(dir, 'replay.json')
  writeFileSync(replayFile, JSON.stringify({ answers }))
  // Delete the cursor so the new replay starts from the beginning.
  try {
    rmSync(`${replayFile}.cursor`)
  } catch {
    // cursor doesn't exist yet, that's fine
  }
  process.env['KRUDO_MODEL_REPLAY'] = replayFile
  return replayFile
}

/** A Critic output with two gaps and one disguised unit test. */
const criticWithGaps = {
  missingClaims: [
    {
      sentence: 'A shopper cannot add more items than the stock allows',
      kind: 'limit-reached',
      feature: 'Shopping cart',
      why: 'Stock limit is a business rule'
    },
    {
      sentence: 'A signed-out shopper sees an empty cart',
      kind: 'empty-state',
      feature: 'Shopping cart',
      why: 'The cart should be empty until signed in'
    }
  ],
  unitTestsInDisguise: [
    {
      requirementNumber: 1,
      why: 'This requirement tests internal validation logic, not a business outcome'
    }
  ],
  stubbedBoundaries: []
}

/** A Critic output with no gaps. */
const criticNoGaps = {
  missingClaims: [],
  unitTestsInDisguise: [],
  stubbedBoundaries: []
}

/** A Judge output that keeps every sentence asked about. */
const judgeKeepsAll = (count: number): unknown => ({
  verdicts: Array.from({ length: count }, (_, i) => ({ n: i + 1, duplicate: 'no', reason: 'a new situation' }))
})

// ---------------------------------------------------------------------------
// Package helpers
// ---------------------------------------------------------------------------

const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'index.ts'), `export {}\n`)
  return dir
}

/** Opens a brief with one agreed requirement and returns the brief id. */
const makeAgreedBrief = (pkg: string, count = 1): string => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'agreed',
    requirements: Array.from({ length: count }, (_, i) => ({
      n: i + 1,
      name: `A shopper can add an item ${i + 1}`,
      outcome: 'Item appears in the cart',
      givens: [],
      placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
      behaviour: 'new',
      covers: [],
      agreed: true
    }))
  }
  saveBrief(pkg, brief)
  return brief.id
}

// ---------------------------------------------------------------------------
// Fake deps
// ---------------------------------------------------------------------------

let runClaimsCallCount = 0

const makeFakeDeps = () => {
  runClaimsCallCount = 0
  return {
    runClaims: async (codes: ReadonlyArray<string>) => {
      runClaimsCallCount++
      // Return evidence that passes the gate for new behaviour, for every
      // claim generate asked about: real run failed (before feature exists)
      // + vacuity run passed.
      const requested = codes.length > 0 ? codes : ['addItem']
      return requested.flatMap((code) => [
        { code, boundary: 'Api', passed: false, vacuous: false },
        { code, boundary: 'Api', passed: true, vacuous: true }
      ])
    },
    lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
  }
}

// ---------------------------------------------------------------------------
// Recording port
// ---------------------------------------------------------------------------

/** A port that answers in order, and records every prompt it was asked. */
const port = (answers: ReadonlyArray<unknown>): ModelPort & { readonly prompts: ReadonlyArray<string> } => {
  const prompts: string[] = []
  let index = 0
  const ask = (request: ModelRequest): Effect.Effect<unknown, unknown> =>
    Effect.sync(() => {
      prompts.push(request.prompt)
      const answer = answers[index++]
      if (answer instanceof Error) throw answer
      return answer
    })
  return {
    ask,
    get prompts() {
      return [...prompts]
    }
  }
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

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  const generate = makeGenerate(makeFakeDeps())
  return generate.cmd.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// explainTypecheckError — pure
// ---------------------------------------------------------------------------

describe('explainTypecheckError', () => {
  it('a TS2532 line returns the explanation naming noUncheckedIndexedAccess', () => {
    const explanation = explainTypecheckError(
      `krudo/SHOP-R.add-item.ts(53,33): error TS2532: Object is possibly 'undefined'.`
    )
    expect(explanation).toBeDefined()
    expect(explanation).toContain('noUncheckedIndexedAccess')
    expect(explanation).toContain('T | undefined')
  })

  it("a TS18048 line ('x' is possibly 'undefined') returns the explanation too", () => {
    const explanation = explainTypecheckError(
      `krudo/SHOP-R.add-item.ts(12,7): error TS18048: 'cart.items[0]' is possibly 'undefined'.`
    )
    expect(explanation).toBeDefined()
    expect(explanation).toContain('noUncheckedIndexedAccess')
  })

  it('a TS2345 line returns undefined', () => {
    expect(
      explainTypecheckError(
        `krudo/SHOP-R.add-item.ts(10,5): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`
      )
    ).toBeUndefined()
  })

  it('a line with no error code returns undefined', () => {
    expect(explainTypecheckError('krudo: something went wrong')).toBeUndefined()
  })
})

describe('typecheckNoteFor — the note the Author retries with', () => {
  it('every error line is listed and a bare index access names the flag beside the compiler message', () => {
    const note = typecheckNoteFor([
      `krudo/SHOP-R.add-item.ts(53,33): error TS2532: Object is possibly 'undefined'.`,
      `krudo/SHOP-R.add-item.ts(60,5): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`
    ])
    // The Author sees the compiler's own lines, untouched.
    expect(note).toContain(`- krudo/SHOP-R.add-item.ts(53,33): error TS2532: Object is possibly 'undefined'.`)
    expect(note).toContain(`Object is possibly 'undefined'.`)
    // The flag and the fix pattern ride on the line the Author must fix…
    expect(note).toContain('noUncheckedIndexedAccess')
    expect(note).toContain('non-null assertion')
    // …and only there: an unexplained code carries no suffix.
    const flagged = note.split('\n').filter((line) => line.includes('TS2345'))
    expect(flagged).toHaveLength(1)
    expect(flagged[0]).not.toContain('noUncheckedIndexedAccess')
  })

  it('a line the mapper cannot read passes through with no suffix', () => {
    expect(typecheckNoteFor(['krudo: something went wrong'])).toBe(
      `\n\nThe previous attempt had TypeScript errors. Fix them in this attempt:\n- krudo: something went wrong`
    )
  })
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo generate — gap check', () => {
  it('with a replay of two gaps, --json exits 0, state is gap-check, proposals are numbered 1 and 2, disguised unit test is in notes, runClaims was not called', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2)])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('gap-check')
    expect(result.proposals).toHaveLength(2)
    expect(result.proposals[0]!.n).toBe(1)
    expect(result.proposals[1]!.n).toBe(2)
    expect(result.proposals[0]!.sentence).toBe('A shopper cannot add more items than the stock allows')
    expect(result.proposals[1]!.sentence).toBe('A signed-out shopper sees an empty cart')
    expect(result.notes).toBeDefined()
    // The disguised unit test should appear in notes
    expect(JSON.stringify(result.notes)).toContain('1')
    expect(runClaimsCallCount).toBe(0)
  })

  it('the brief file holds the two proposals as pending', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2)])
    const briefId = makeAgreedBrief(pkg)

    await run([briefId, '--json'], pkg)

    const brief = readBrief(pkg, briefId)
    expect(brief).toBeDefined()
    expect(brief!.state).toBe('gap-check')
    // proposals are stored on the brief
    const proposals = brief!.proposals as Array<{ n: number; status: string }>
    expect(proposals).toHaveLength(2)
    expect(proposals.every((p) => p.status === 'pending')).toBe(true)
  })

  it('a gap the Judge names a duplicate of an agreed requirement is dropped; the rest is proposed', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [
      {
        missingClaims: [
          {
            // A rewording of the agreed requirement 1, not word for word.
            sentence: 'Add an item to the cart',
            kind: 'other',
            feature: 'Shopping cart',
            why: 'Says the agreed requirement again'
          },
          {
            sentence: 'A shopper cannot add more items than the stock allows',
            kind: 'limit-reached',
            feature: 'Shopping cart',
            why: 'Stock limit'
          }
        ],
        unitTestsInDisguise: [],
        stubbedBoundaries: []
      },
      {
        verdicts: [
          { n: 1, duplicate: 'yes', matchedTo: 'requirement 1', reason: 'the same situation' },
          { n: 2, duplicate: 'no', reason: 'a new situation' }
        ]
      }
    ])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('gap-check')
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0]!.sentence).toBe('A shopper cannot add more items than the stock allows')
    // The drop is recorded with its reason.
    expect(result.notes.join(' ')).toContain('requirement 1')

    const brief = readBrief(pkg, briefId)
    const proposals = brief!.proposals as Array<{ n: number; sentence: string; status: string }>
    expect(proposals).toHaveLength(1)
    expect(proposals[0]!.sentence).toBe('A shopper cannot add more items than the stock allows')
    expect(proposals[0]!.status).toBe('pending')
    expect(brief!.state).toBe('gap-check')
  })

  it('with no gap in the answer, the state moves on and runClaims is called', async () => {
    const pkg = makePackage()
    // Two model answers: Critic with no gaps, then Author with two valid files
    const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
    const requirementSource = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
    const authorWithFiles = {
      files: [
        {
          path: 'krudo/SHOP-F.shopping-cart.feature.ts',
          exportName: 'ShoppingCart',
          what: 'feature',
          source: featureSource
        },
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: requirementSource
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticNoGaps, authorWithFiles])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)
    // The brief state should have moved past gap-check and agreed
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).not.toBe('gap-check')
    expect(brief!.state).not.toBe('agreed')
    expect(brief!.state).toBe('proposed')
  })

  it('an unknown id exits 1', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [])

    const exit = await run(['b_000000000000', '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr + stdout).toContain('krudo brief')
  })

  it('a brief in the state requirements exits 1 and names krudo agree', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [])
    // Create a brief in state requirements (not yet agreed)
    let brief = openBrief(pkg, 'A brief not yet agreed', new Date())
    brief = {
      ...brief,
      state: 'requirements',
      requirements: [
        {
          n: 1,
          name: 'Req',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new',
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr + stdout).toContain('krudo brief agree')
  })

  // -------------------------------------------------------------------------
  // Gatekeeper: auto-approve paths
  // -------------------------------------------------------------------------

  /** A Gatekeeper output that marks all gaps as needs-review (no auto-approve). */
  const gatekeeperNeedsReview = (count: number): unknown => ({
    rulings: Array.from({ length: count }, (_, i) => ({
      n: i + 1,
      ruling: 'needs-review',
      reason: 'Ambiguous edge case that the Q&A history does not settle.'
    }))
  })

  /** A Gatekeeper output that marks all gaps as auto. */
  const gatekeeperAutoAll = (count: number): unknown => ({
    rulings: Array.from({ length: count }, (_, i) => ({
      n: i + 1,
      ruling: 'auto',
      reason: 'Follows directly from the Q&A history.'
    }))
  })

  it('when the Gatekeeper marks all gaps needs-review, all proposals remain pending and state is gap-check', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2), gatekeeperNeedsReview(2)])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('gap-check')
    expect(result.proposals).toHaveLength(2)
    expect(result.proposals.every((p) => p.status === 'pending')).toBe(true)

    const brief = readBrief(pkg, briefId)
    const proposals = brief!.proposals as Array<{ n: number; status: string }>
    expect(proposals).toHaveLength(2)
    expect(proposals.every((p) => p.status === 'pending')).toBe(true)
  })

  it('when the Gatekeeper marks all gaps auto, they become agreed requirements, state moves to proposed, and runClaims is called', async () => {
    const pkg = makePackage()
    const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
    const req1Source = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item 1', ShoppingCart).pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
    const req2Source = `import { requirement, executor } from '@krudo/core'\nexport const stockLimit = requirement('A shopper cannot add more items than the stock allows', ShoppingCart).pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
    const req3Source = `import { requirement, executor } from '@krudo/core'\nexport const emptyCart = requirement('A signed-out shopper sees an empty cart', ShoppingCart).pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
    const authorWithFiles = {
      files: [
        {
          path: 'krudo/SHOP-F.shopping-cart.feature.ts',
          exportName: 'ShoppingCart',
          what: 'feature',
          source: featureSource
        },
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: req1Source
        },
        {
          path: 'krudo/SHOP-R.stock-limit.ts',
          exportName: 'stockLimit',
          what: 'requirement',
          requirementNumber: 2,
          source: req2Source
        },
        {
          path: 'krudo/SHOP-R.empty-cart.ts',
          exportName: 'emptyCart',
          what: 'requirement',
          requirementNumber: 3,
          source: req3Source
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2), gatekeeperAutoAll(2), authorWithFiles])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    // The brief skipped gap-check and moved to proposed.
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('proposed')

    // The auto-approved proposals were written to the brief as agreed.
    const proposals = brief!.proposals as Array<{ n: number; status: string }>
    expect(proposals).toHaveLength(2)
    expect(proposals.every((p) => p.status === 'agreed')).toBe(true)

    // The auto-approved gaps became requirements on the brief.
    expect(brief!.requirements.length).toBeGreaterThanOrEqual(3) // 1 original + 2 auto-agreed

    // runClaims was called (Author phase ran).
    expect(runClaimsCallCount).toBeGreaterThan(0)
  })

  it('when the Gatekeeper marks one gap auto and one needs-review, the auto one is agreed and only the needs-review one is pending', async () => {
    const pkg = makePackage()
    const mixedGatekeeper = {
      rulings: [
        { n: 1, ruling: 'auto', reason: 'Follows from agreed Q&A history.' },
        { n: 2, ruling: 'needs-review', reason: 'Introduces new scope not in the brief.' }
      ]
    }
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2), mixedGatekeeper])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    // Only the needs-review gap is in the result proposals.
    expect(result.state).toBe('gap-check')
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0]!.sentence).toBe('A signed-out shopper sees an empty cart')

    // The brief holds both proposals: one agreed, one pending.
    const brief = readBrief(pkg, briefId)
    const allProposals = brief!.proposals as Array<{ n: number; sentence: string; status: string }>
    expect(allProposals).toHaveLength(2)
    const agreed = allProposals.filter((p) => p.status === 'agreed')
    const pending = allProposals.filter((p) => p.status === 'pending')
    expect(agreed).toHaveLength(1)
    expect(agreed[0]!.sentence).toBe('A shopper cannot add more items than the stock allows')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.sentence).toBe('A signed-out shopper sees an empty cart')

    // The auto-agreed gap is now a requirement.
    expect(brief!.requirements.length).toBe(2) // 1 original + 1 auto-agreed
    expect(brief!.requirements[1]!.name).toBe('A shopper cannot add more items than the stock allows')
  })

  it('when the Gatekeeper is refused (bad model answer), all gaps surface as pending — safe fallback', async () => {
    const pkg = makePackage()
    // Invalid gatekeeper output: missing rulings
    const badGatekeeperOutput = { rulings: [] }
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2), badGatekeeperOutput, badGatekeeperOutput, badGatekeeperOutput])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('gap-check')
    // Both gaps surface as pending — safe fallback when Gatekeeper fails.
    expect(result.proposals).toHaveLength(2)
    expect(result.proposals.every((p) => p.status === 'pending')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// correctionNoteOf — the user's post-refusal words as one note
// ---------------------------------------------------------------------------

describe('correctionNoteOf', () => {
  const T = '2027-01-01T00:10:00.000Z'

  const round = (at: string, by: 'user' | 'agent', text: string) => ({ at, by, text, afterMs: 0 })

  /** Opens a brief at a fixed moment and applies state surgery to it. */
  const briefAt = (surgery: (base: Brief) => Brief): Brief => {
    const pkg = makePackage()
    return surgery(openBrief(pkg, 'Let a shopper manage their cart', new Date('2027-01-01T00:00:00.000Z')))
  }

  it('a brief with no refusal has no correction note', () => {
    expect(correctionNoteOf(briefAt((b) => b))).toBe('')
  })

  it('only user rounds newer than the refusal count: a user round from before it and an agent round after it are ignored', () => {
    const brief = briefAt((b) => ({
      ...b,
      lastRefusal: { stage: 'author' as const, reasons: ['no executor'], at: T },
      rounds: [
        round('2027-01-01T00:09:59.000Z', 'user', 'Use the existing feature file'),
        round('2027-01-01T00:10:01.000Z', 'agent', 'Which feature holds the claim?')
      ]
    }))
    expect(correctionNoteOf(brief)).toBe('')
  })

  it('one user round after the refusal becomes the note with the words verbatim, the heading and the closing imperative', () => {
    const brief = briefAt((b) => ({
      ...b,
      lastRefusal: { stage: 'author' as const, reasons: ['no executor'], at: T },
      rounds: [round('2027-01-01T00:10:01.000Z', 'user', 'Use the existing feature file')]
    }))
    expect(correctionNoteOf(brief)).toBe(
      '\n\nThe user says the plan itself is wrong:\n- Use the existing feature file\nRevise toward this in this attempt.'
    )
  })

  it('two user rounds after the refusal become two bullets in order, and a user round from before it is excluded', () => {
    const brief = briefAt((b) => ({
      ...b,
      lastRefusal: { stage: 'author' as const, reasons: ['no executor'], at: T },
      rounds: [
        round('2027-01-01T00:09:59.000Z', 'user', 'From before the refusal'),
        round('2027-01-01T00:10:01.000Z', 'user', 'First correction'),
        round('2027-01-01T00:10:02.000Z', 'user', 'Second correction')
      ]
    }))
    expect(correctionNoteOf(brief)).toBe(
      '\n\nThe user says the plan itself is wrong:\n- First correction\n- Second correction\nRevise toward this in this attempt.'
    )
  })
})

// buildBatchInput — the pure per-batch Author input builder (issue #142)
// ---------------------------------------------------------------------------

describe('buildBatchInput', () => {
  const req = (n: number): Requirement => ({
    n,
    name: `A shopper can add an item ${n}`,
    outcome: 'Item appears in the cart',
    givens: [],
    placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
    behaviour: 'new',
    covers: [],
    agreed: true
  })

  /** A requirement file source claiming `name`, parseable by readClaimSource. */
  const claimSourceFor = (name: string): string =>
    `import { requirement } from '@krudo/core'\nimport { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'\nexport const addItem = requirement('${name}', ShoppingCart)\n`

  const makeParts = (
    overrides: Partial<Parameters<typeof buildBatchInput>[0]> = {}
  ): Parameters<typeof buildBatchInput>[0] => ({
    batch: [req(1)],
    inScope: [req(1), req(2)],
    importOnly: [],
    written: new Set<string>(),
    baseRewriteFiles: [],
    nameByPath: new Map<string, string>(),
    writtenByNumber: new Map<number, ReadonlySet<string>>(),
    previousFiles: [],
    boundaries: ['Api'],
    patterns: {
      handles: undefined,
      factories: undefined,
      exampleClaim: undefined,
      config: undefined,
      compilerOptions: undefined
    },
    featureFileExports: new Map<string, ReadonlyArray<{ readonly name: string; readonly isClass: boolean }>>(),
    ...overrides
  })

  it('narrows the base rewrites to this batch: a batch 1 file is in, a batch 2 file is out', () => {
    const input = buildBatchInput(
      makeParts({
        batch: [req(1)],
        baseRewriteFiles: ['krudo/SHOP-R.add-item-1.ts', 'krudo/SHOP-R.add-item-2.ts'],
        nameByPath: new Map([
          ['krudo/SHOP-R.add-item-1.ts', 'A shopper can add an item 1'],
          ['krudo/SHOP-R.add-item-2.ts', 'A shopper can add an item 2']
        ])
      })
    )
    expect(input.rewriteFiles).toEqual(['krudo/SHOP-R.add-item-1.ts'])
    expect(input.requirementNumbers).toEqual([1])
  })

  it('widens the rewrites with paths this run wrote for the batch’s own numbers, not another number’s', () => {
    const writtenByNumber = new Map([[2, new Set(['krudo/SHOP-R.add-item-2.ts'])]])
    const own = buildBatchInput(makeParts({ batch: [req(2)], writtenByNumber }))
    expect(own.rewriteFiles).toContain('krudo/SHOP-R.add-item-2.ts')

    const foreign = buildBatchInput(makeParts({ batch: [req(1)], writtenByNumber }))
    expect(foreign.rewriteFiles).not.toContain('krudo/SHOP-R.add-item-2.ts')
  })

  it('widens the rewrites with previous files whose claim name matches this batch; unparseable ones stay out', () => {
    const input = buildBatchInput(
      makeParts({
        batch: [req(2)],
        writtenByNumber: new Map([[2, new Set(['krudo/SHOP-R.add-item-2.ts'])]]),
        previousFiles: [
          { path: 'krudo/SHOP-R.add-item-2.ts', source: claimSourceFor('A shopper can add an item 2') },
          { path: 'krudo/SHOP-R.broken.ts', source: 'export const broken = (\n' }
        ]
      })
    )
    expect(input.rewriteFiles).toContain('krudo/SHOP-R.add-item-2.ts')
    // The same path arriving from both widening sources is deduplicated.
    expect(input.rewriteFiles.filter((f) => f === 'krudo/SHOP-R.add-item-2.ts')).toHaveLength(1)
    expect(input.rewriteFiles).not.toContain('krudo/SHOP-R.broken.ts')
  })

  it('runWrittenFiles is the run’s written paths only; previous-call paths travel in previousFiles', () => {
    const input = buildBatchInput(
      makeParts({
        importOnly: ['krudo/SHOP-R.unrelated.ts'],
        written: new Set(['krudo/SHOP-R.add-item-1.ts']),
        previousFiles: [{ path: 'krudo/SHOP-R.add-item-2.ts', source: claimSourceFor('A shopper can add an item 2') }]
      })
    )
    expect(input.runWrittenFiles).toEqual(['krudo/SHOP-R.add-item-1.ts'])
    // The gate reads previous-call provenance from previousFiles, not from
    // runWrittenFiles — a path left by an earlier refused call must not be
    // called "written by an earlier attempt of this run".
    expect(input.previousFiles).toHaveLength(1)
    // Existing claim files stay untouched by the widening: import-only paths
    // then written paths.
    expect(input.existingClaimFiles).toEqual(['krudo/SHOP-R.unrelated.ts', 'krudo/SHOP-R.add-item-1.ts'])
  })

  it('trackOwnershipOf records requirement-file paths by their number and untrack removes them', () => {
    const map = new Map<number, Set<string>>()
    const authorFileOf = (n: number, path: string, what: 'feature' | 'requirement' = 'requirement') => ({
      path,
      exportName: `thing${n}`,
      what,
      requirementNumber: what === 'requirement' ? n : undefined,
      source: '...'
    })
    const featureFile = authorFileOf(1, 'krudo/SHOP-F.shopping-cart.feature.ts', 'feature')
    const req1 = authorFileOf(1, 'krudo/SHOP-R.add-item-1.ts')
    const req2 = authorFileOf(2, 'krudo/SHOP-R.add-item-2.ts')
    trackOwnershipOf([featureFile, req1, req2], map)
    expect(map.get(1)).toEqual(new Set(['krudo/SHOP-R.add-item-1.ts']))
    expect(map.get(2)).toEqual(new Set(['krudo/SHOP-R.add-item-2.ts']))
    // Feature files own nothing; a requirement file without a number owns nothing.
    trackOwnershipOf([{ ...featureFile, path: 'krudo/SHOP-F.other.feature.ts' }], map)
    trackOwnershipOf([{ ...req1, requirementNumber: undefined }], map)
    expect(map.get(1)).toEqual(new Set(['krudo/SHOP-R.add-item-1.ts']))
    // The typecheck-retry undo removes the undone attempt's paths.
    trackOwnershipOf([req1], map, 'untrack')
    expect(map.get(1)).toEqual(new Set())
    // Re-tracking after the undo records the retry output.
    trackOwnershipOf([req1], map)
    expect(map.get(1)).toEqual(new Set(['krudo/SHOP-R.add-item-1.ts']))
  })

  it('pathOwner carries the writtenByNumber entries and the name-matched previous files', () => {
    const input = buildBatchInput(
      makeParts({
        batch: [req(2)],
        writtenByNumber: new Map([[1, new Set(['krudo/SHOP-R.add-item-1.ts'])]]),
        previousFiles: [{ path: 'krudo/SHOP-R.add-item-2.ts', source: claimSourceFor('A shopper can add an item 2') }]
      })
    )
    expect(input.pathOwner?.get('krudo/SHOP-R.add-item-1.ts')).toBe(1)
    expect(input.pathOwner?.get('krudo/SHOP-R.add-item-2.ts')).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// m8-007: Author writes files and places them
// ---------------------------------------------------------------------------

describe('krudo generate — Author phase', () => {
  /** A valid Author output with one feature file and one requirement file. */
  const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
  const requirementSource = `import { requirement, executor } from '@krudo/core'\nimport { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'\nexport const addItem = requirement('A shopper can add an item', ShoppingCart).pipe(\n  executor(Api, {\n    act: () => Effect.succeed(undefined),\n    observe: () => Effect.succeed(undefined)\n  })\n)\n`

  const authorTwoFiles = {
    files: [
      {
        path: 'krudo/SHOP-F.shopping-cart.feature.ts',
        exportName: 'ShoppingCart',
        what: 'feature',
        source: featureSource
      },
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: requirementSource
      }
    ],
    notes: []
  }

  it('after generate with no Critic gaps and a valid Author answer, the two files exist under krudo/ and the barrel has a line for each', async () => {
    const { existsSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    // Both files should exist under krudo/
    expect(existsSync(join(pkg, 'krudo', 'SHOP-F.shopping-cart.feature.ts'))).toBe(true)
    expect(existsSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(true)

    // The barrel should contain both exports
    const barrel = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    expect(barrel).toContain('ShoppingCart')
    expect(barrel).toContain('addItem')
  })

  it('the brief holds the applied files and state is proposed', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    await run([briefId, '--json'], pkg)

    const brief = readBrief(pkg, briefId)
    expect(brief).toBeDefined()
    expect(brief!.state).toBe('proposed')
    const applied = brief!.applied as Array<string>
    expect(applied.length).toBeGreaterThan(0)
  })

  it('running generate again places nothing new and returns the proposed state', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    // First run places files
    await run([briefId, '--json'], pkg)

    // Second run: brief is now in proposed state → returns proposed
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('proposed')
  })

  it('an Author answer refused by its gate leaves no file behind, stays retryable in gap-check with the refusal recorded, and exits 1 with the reasons', async () => {
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const pkg = makePackage()
    // Author output with a file that has no executor (will fail gate)
    const badAuthorOutput = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: `import { requirement } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item')\n`
        }
      ],
      notes: []
    }
    // All 3 Author attempts give the same bad output
    writeReplay(pkg, [criticNoGaps, badAuthorOutput, badAuthorOutput, badAuthorOutput])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(1)

    // No file was placed
    expect(existsSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)

    // State stays where the Author can be retried, and the refusal is on the record
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal).toBeDefined()
    expect(brief!.lastRefusal!.stage).toBe('author')
    expect(brief!.lastRefusal!.reasons.length).toBeGreaterThan(0)
  })

  it('an Author refusal stays retryable: the refusal is on the record and the next generate retries the Author instead of re-running the gap check', async () => {
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const pkg = makePackage()
    const badAuthorOutput = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: `import { requirement } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item')\n`
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticNoGaps, badAuthorOutput, badAuthorOutput, badAuthorOutput])
    const briefId = makeAgreedBrief(pkg)

    const firstExit = await run([briefId, '--json'], pkg)
    expect(firstExit).toBe(1)
    expect(existsSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)

    // The refusal is on the record, and the brief stays where the Author can
    // be retried — not back at agreed, which would re-run the gap check and
    // start the gap treadmill over.
    const refusedBrief = readBrief(pkg, briefId)
    expect(refusedBrief!.state).toBe('gap-check')
    expect(refusedBrief!.lastRefusal).toBeDefined()
    expect(refusedBrief!.lastRefusal!.stage).toBe('author')

    // The next generate goes straight back to the Author with a good answer.
    // If the gap check ran again instead, this answer would be consumed as a
    // Critic reply and the run would fail.
    writeReplay(pkg, [authorTwoFiles])
    const secondExit = await run([briefId, '--json'], pkg)
    expect(secondExit).toBe(0)

    const done = readBrief(pkg, briefId)
    expect(done!.state).toBe('proposed')
    expect(done!.lastRefusal).toBeUndefined()
    expect(done!.proposals).toEqual([])
  })

  it('a user correction recorded after the refusal reaches the Author prompt on the retry', async () => {
    const pkg = makePackage()
    const badAuthorOutput = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: `import { requirement } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item')\n`
        }
      ],
      notes: []
    }
    const correctionWords = 'Use the existing Shopping cart feature file, do not invent a new one'

    // First run: the Author refuses every attempt, the brief lands in
    // gap-check with the refusal on the record.
    const firstPort = port([criticNoGaps, badAuthorOutput, badAuthorOutput, badAuthorOutput])
    const briefId = makeAgreedBrief(pkg)
    capture()
    const first = makeGenerate({ ...makeFakeDeps(), modelPort: firstPort })
    expect(await first.cmd.main([briefId, '--json'], pkg)).toBe(1)

    const refused = readBrief(pkg, briefId)
    expect(refused!.state).toBe('gap-check')
    expect(refused!.lastRefusal).toBeDefined()

    // The refused run's own prompts carry no correction: the round did not
    // exist yet.
    for (const prompt of firstPort.prompts) {
      expect(prompt).not.toContain(correctionWords)
    }

    // The user answers the refusal on the brief. State stays gap-check: the
    // words ride along as a round, they do not reopen the narrowing.
    saveBrief(pkg, {
      ...refused!,
      rounds: [...refused!.rounds, { at: new Date().toISOString(), by: 'user', text: correctionWords, afterMs: 0 }]
    })
    expect(readBrief(pkg, briefId)!.state).toBe('gap-check')

    // The retry goes straight to the Author, and the Author is asked with
    // the user's words.
    const secondPort = port([authorTwoFiles])
    capture()
    const second = makeGenerate({ ...makeFakeDeps(), modelPort: secondPort })
    expect(await second.cmd.main([briefId, '--json'], pkg)).toBe(0)

    expect(readBrief(pkg, briefId)!.state).toBe('proposed')
    expect(secondPort.prompts.length).toBeGreaterThan(0)
    expect(secondPort.prompts[0]).toContain('The user says the plan itself is wrong')
    expect(secondPort.prompts[0]).toContain(correctionWords)
    expect(secondPort.prompts[0]).toContain('Revise toward this in this attempt')
  })

  it('a run interrupted during the Author phase is recovered into the Author phase, not the gap check', async () => {
    const pkg = makePackage()
    // A brief interrupted while the Author ran: state generating, and it came
    // from gap-check with every gap already settled.
    const briefId = makeAgreedBrief(pkg)
    const base = readBrief(pkg, briefId)!
    saveBrief(pkg, { ...base, state: 'generating', generatingFrom: 'gap-check' })

    // Only an Author answer is on the tape. If recovery went back to agreed,
    // the Critic would consume it and the run would fail.
    writeReplay(pkg, [authorTwoFiles])
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const done = readBrief(pkg, briefId)
    expect(done!.state).toBe('proposed')
    expect(done!.generatingFrom).toBeUndefined()
  })

  it('a fresh lock held by a live run says so and starts nothing', async () => {
    const { writeFileSync, existsSync, mkdirSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)

    // A live run (this process) holds the lock.
    mkdirSync(pathJoin(pkg, 'krudo', 'briefs'), { recursive: true })
    writeFileSync(
      pathJoin(pkg, 'krudo', 'briefs', `${briefId}.lock`),
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() })
    )
    // Replay has an Author answer: if the work started anyway, it would be
    // consumed and the run would end differently.
    writeReplay(pkg, [authorTwoFiles])

    capture()
    const generate = makeGenerate(makeFakeDeps())
    const exit = await generate.cmd.main([briefId], pkg)
    vi.restoreAllMocks()

    expect(exit).toBe(0)
    expect(stdout).toContain('already generating')

    // The brief was not touched and the foreign lock is still there.
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('agreed')
    expect(existsSync(pathJoin(pkg, 'krudo', 'briefs', `${briefId}.lock`))).toBe(true)
  })

  it('a stale lock is taken over: the run proceeds and the lock is released at the end', async () => {
    const { writeFileSync, existsSync, mkdirSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)

    // A lock whose holder is long gone: older than the stale window.
    mkdirSync(pathJoin(pkg, 'krudo', 'briefs'), { recursive: true })
    writeFileSync(
      pathJoin(pkg, 'krudo', 'briefs', `${briefId}.lock`),
      JSON.stringify({ pid: process.pid, at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
    )

    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('proposed')
    expect(existsSync(pathJoin(pkg, 'krudo', 'briefs', `${briefId}.lock`))).toBe(false)
  })

  it('a refusal releases the lock too', async () => {
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    const badAuthorOutput = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: `import { requirement } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item')\n`
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticNoGaps, badAuthorOutput, badAuthorOutput, badAuthorOutput])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(1)

    expect(existsSync(pathJoin(pkg, 'krudo', 'briefs', `${briefId}.lock`))).toBe(false)
  })

  it('a six-requirement brief is written in two Author batches, each batch only its own requirements', async () => {
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const pkg = makePackage()

    /** An Author output for one batch: the feature once, then the requirement files. */
    const authorBatchFor = (numbers: ReadonlyArray<number>, withFeature: boolean) => ({
      files: [
        ...(withFeature
          ? [
              {
                path: 'krudo/SHOP-F.shopping-cart.feature.ts',
                exportName: 'ShoppingCart',
                what: 'feature',
                source: featureSource
              }
            ]
          : []),
        ...numbers.map((n) => ({
          path: `krudo/SHOP-R.add-item-${n}.ts`,
          exportName: `addItem${n}`,
          what: 'requirement',
          requirementNumber: n,
          source: requirementSource.replaceAll('addItem', `addItem${n}`)
        }))
      ],
      notes: []
    })

    const briefId = makeAgreedBrief(pkg, 6)
    // Batch 1: requirements 1-5 with the feature. Batch 2: requirement 6 only —
    // the feature already exists, so the Author must not write it again.
    writeReplay(pkg, [criticNoGaps, authorBatchFor([1, 2, 3, 4, 5], true), authorBatchFor([6], false)])
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(existsSync(join(pkg, 'krudo', `SHOP-R.add-item-${n}.ts`))).toBe(true)
    }
    expect(existsSync(join(pkg, 'krudo', 'SHOP-F.shopping-cart.feature.ts'))).toBe(true)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('proposed')
    expect(result.notes.join('\n')).toContain('2 Author batches')

    const done = readBrief(pkg, briefId)
    expect(done!.state).toBe('proposed')
  })

  it('a refusal in a later batch undoes the earlier batches too: nothing is left behind', async () => {
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()

    const authorBatchFor = (numbers: ReadonlyArray<number>, withFeature: boolean) => ({
      files: [
        ...(withFeature
          ? [
              {
                path: 'krudo/SHOP-F.shopping-cart.feature.ts',
                exportName: 'ShoppingCart',
                what: 'feature',
                source: featureSource
              }
            ]
          : []),
        ...numbers.map((n) => ({
          path: `krudo/SHOP-R.add-item-${n}.ts`,
          exportName: `addItem${n}`,
          what: 'requirement',
          requirementNumber: n,
          source: requirementSource.replaceAll('addItem', `addItem${n}`)
        }))
      ],
      notes: []
    })

    // Batch 2's answer has no executor in the requirement file: the role gate
    // refuses it, three attempts in a row.
    const badBatch2 = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item-6.ts',
          exportName: 'addItem6',
          what: 'requirement',
          requirementNumber: 6,
          source: `import { requirement } from '@krudo/core'\nexport const addItem6 = requirement('A shopper can add an item 6')\n`
        }
      ],
      notes: []
    }

    const briefId = makeAgreedBrief(pkg, 6)
    writeReplay(pkg, [criticNoGaps, authorBatchFor([1, 2, 3, 4, 5], true), badBatch2, badBatch2, badBatch2])
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(1)

    // Batch 1's files were undone along with the refusal.
    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-F.shopping-cart.feature.ts'))).toBe(false)
    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-R.add-item-1.ts'))).toBe(false)

    // The refusal names the batch, is on the record, and the brief stays retryable.
    expect(stderr + stdout).toContain('batch 2 of 2')
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal!.stage).toBe('author')
    expect(existsSync(pathJoin(pkg, 'krudo', 'proposals', briefId))).toBe(false)
  })

  it('a previous call’s refused output at the required path is rewritten via overwrite, not skipped (issue #142)', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    // A pre-existing claim file with a broken source: claimFiles lists it
    // (it imports requirement from @krudo/core), resolveConflicts files it
    // under importOnly and nameByPath misses it, so no rewrite allowance
    // comes from the disk copy — the unbindable-name corner the issue names.
    const brokenSource = `import { requirement } from '@krudo/core'\nexport const broken = (\n`
    writeFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), brokenSource, 'utf8')
    // A previous refused call left the valid requirement file in the proposals
    // dir: its claim name matches the brief requirement.
    const revisedSource = requirementSource.replaceAll('an item', 'an item 1').replaceAll('addItem', 'addItem1')
    mkdirSync(join(pkg, '.krudo-proposals', briefId, 'krudo'), { recursive: true })
    writeFileSync(join(pkg, '.krudo-proposals', briefId, 'krudo', 'SHOP-R.add-item.ts'), revisedSource, 'utf8')

    // The Author re-emits that exact path (plus the new feature file).
    const authorOutput = {
      files: [
        {
          path: 'krudo/SHOP-F.shopping-cart.feature.ts',
          exportName: 'ShoppingCart',
          what: 'feature',
          source: featureSource
        },
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem1',
          what: 'requirement',
          requirementNumber: 1,
          source: revisedSource
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticNoGaps, authorOutput])

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    // The overwrite placed the revised content: the broken marker is gone.
    const placed = readFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), 'utf8')
    expect(placed).not.toBe(brokenSource)
    expect(placed).toContain('addItem1')
    expect((JSON.parse(stdout) as GenerateResult).state).toBe('proposed')
  })

  it('a refusal after an overwrite undoes it byte for byte: the pre-existing content is restored exactly (issue #142)', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg, 6)
    const brokenSource = `import { requirement } from '@krudo/core'\nexport const broken = (\n`
    writeFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), brokenSource, 'utf8')
    // A previous refused call left the valid requirement file in the proposals
    // dir; batch 1 re-emits it and it places as an overwrite.
    const revisedSource = requirementSource.replaceAll('an item', 'an item 1').replaceAll('addItem', 'addItem1')
    mkdirSync(join(pkg, '.krudo-proposals', briefId, 'krudo'), { recursive: true })
    writeFileSync(join(pkg, '.krudo-proposals', briefId, 'krudo', 'SHOP-R.add-item.ts'), revisedSource, 'utf8')

    const batch1 = {
      files: [
        {
          path: 'krudo/SHOP-F.shopping-cart.feature.ts',
          exportName: 'ShoppingCart',
          what: 'feature',
          source: featureSource
        },
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem1',
          what: 'requirement',
          requirementNumber: 1,
          source: revisedSource
        }
      ],
      notes: []
    }
    // Batch 2 has no executor in its requirement file: the gate refuses every
    // attempt, which refuses the whole run and undoes batch 1's placements.
    const badBatch2 = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item-6.ts',
          exportName: 'addItem6',
          what: 'requirement',
          requirementNumber: 6,
          source: `import { requirement } from '@krudo/core'\nexport const addItem6 = requirement('A shopper can add an item 6')\n`
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticNoGaps, batch1, badBatch2, badBatch2, badBatch2])

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(1)

    // The overwrite's undo is byte-exact: the broken original is back, not a
    // truncated or partially written file.
    expect(readFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), 'utf8')).toBe(brokenSource)
    expect(readBrief(pkg, briefId)!.state).toBe('gap-check')
  })

  it('a batch-1 answer proposing requirement 6’s file is refused with the owner named, and the file is not adopted', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg, 6)
    // A previous refused call left a valid file for requirement 6 in the
    // proposals dir: batch 2 owns that path, batch 1 must not adopt it.
    mkdirSync(join(pkg, '.krudo-proposals', briefId, 'krudo'), { recursive: true })
    writeFileSync(
      join(pkg, '.krudo-proposals', briefId, 'krudo', 'SHOP-R.add-item-6.ts'),
      requirementSource.replaceAll('an item', 'an item 6').replaceAll('addItem', 'addItem6'),
      'utf8'
    )

    // Batch 1 wrongly proposes that path numbered requirement 1 — every attempt.
    const adoptAnswer = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item-6.ts',
          exportName: 'addItem6',
          what: 'requirement',
          requirementNumber: 1,
          source: requirementSource.replaceAll('an item', 'an item 6').replaceAll('addItem', 'addItem6')
        }
      ],
      notes: []
    }
    writeReplay(pkg, [criticNoGaps, adoptAnswer, adoptAnswer, adoptAnswer, adoptAnswer])
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(1)

    expect(stderr + stdout).toContain('belongs to requirement 6')
    // Adoption blocked: nothing landed at the foreign path…
    expect(existsSync(join(pkg, 'krudo', 'SHOP-R.add-item-6.ts'))).toBe(false)
    // …and nothing else landed either: the refusal undoes the run.
    expect(existsSync(join(pkg, 'krudo', 'SHOP-R.add-item-1.ts'))).toBe(false)
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal!.stage).toBe('author')
  })

  it('a dropped foreign file lets the run converge: the owning batch writes the path from scratch', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg, 6)
    mkdirSync(join(pkg, '.krudo-proposals', briefId, 'krudo'), { recursive: true })
    writeFileSync(
      join(pkg, '.krudo-proposals', briefId, 'krudo', 'SHOP-R.add-item-6.ts'),
      requirementSource.replaceAll('an item', 'an item 6').replaceAll('addItem', 'addItem6'),
      'utf8'
    )

    /** An Author output for one batch: the feature once, then the requirement files. */
    const authorBatchFor = (numbers: ReadonlyArray<number>, withFeature: boolean) => ({
      files: [
        ...(withFeature
          ? [
              {
                path: 'krudo/SHOP-F.shopping-cart.feature.ts',
                exportName: 'ShoppingCart',
                what: 'feature',
                source: featureSource
              }
            ]
          : []),
        ...numbers.map((n) => ({
          path: `krudo/SHOP-R.add-item-${n}.ts`,
          exportName: `addItem${n}`,
          what: 'requirement',
          requirementNumber: n,
          source: requirementSource.replaceAll('addItem', `addItem${n}`)
        }))
      ],
      notes: []
    })
    const adoptAnswer = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item-6.ts',
          exportName: 'addItem6',
          what: 'requirement',
          requirementNumber: 1,
          source: requirementSource.replaceAll('an item', 'an item 6').replaceAll('addItem', 'addItem6')
        }
      ],
      notes: []
    }
    // Batch 2's own file for requirement 6 carries a marker, so the test can
    // tell the owner's copy from the refused adopting one.
    const batch2 = {
      files: [
        {
          path: 'krudo/SHOP-R.add-item-6.ts',
          exportName: 'addItem6',
          what: 'requirement',
          requirementNumber: 6,
          source: `${requirementSource.replaceAll('addItem', 'addItem6')}\n// from batch 2\n`
        }
      ],
      notes: []
    }

    writeReplay(pkg, [criticNoGaps, adoptAnswer, authorBatchFor([1, 2, 3, 4, 5], true), batch2])
    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    // The adopted path exists only from batch 2: its content is batch 2's source.
    const placed6 = readFileSync(join(pkg, 'krudo', 'SHOP-R.add-item-6.ts'), 'utf8')
    expect(placed6).toContain('// from batch 2')
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(existsSync(join(pkg, 'krudo', `SHOP-R.add-item-${n}.ts`))).toBe(true)
    }
    expect(existsSync(join(pkg, 'krudo', 'SHOP-F.shopping-cart.feature.ts'))).toBe(true)
    expect((JSON.parse(stdout) as GenerateResult).state).toBe('proposed')
  })

  it('a per-batch typecheck retry rebuilds its input and places the retry’s output', async () => {
    const pkg = makePackage()
    // Attempt 1 writes marker A, the retry writes marker B at the same path:
    // the rebuilt input accepted the re-emission and placed it.
    const authorAttempt = (marker: string) => ({
      files: [
        {
          path: 'krudo/SHOP-F.shopping-cart.feature.ts',
          exportName: 'ShoppingCart',
          what: 'feature',
          source: featureSource
        },
        {
          path: 'krudo/SHOP-R.add-item.ts',
          exportName: 'addItem',
          what: 'requirement',
          requirementNumber: 1,
          source: `${requirementSource}\n// ${marker}\n`
        }
      ],
      notes: []
    })
    writeReplay(pkg, [criticNoGaps, authorAttempt('attempt one'), authorAttempt('attempt two')])
    const briefId = makeAgreedBrief(pkg)

    // The per-batch typecheck fails once, then passes at the final gate.
    let typecheckCalls = 0
    const deps = {
      runClaims: async (codes: ReadonlyArray<string>) =>
        codes.flatMap((code) => [
          { code, boundary: 'Api', passed: false, vacuous: false },
          { code, boundary: 'Api', passed: true, vacuous: true }
        ]),
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] }),
      typecheckOf: async () => {
        typecheckCalls++
        if (typecheckCalls === 1) {
          return { errors: ['krudo/SHOP-R.add-item.ts: error TS2304: Cannot find name Api'], warnings: [] as string[] }
        }
        return { errors: [] as string[], warnings: [] as string[] }
      }
    }

    capture()
    const exit = await makeGenerate(deps).cmd.main([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)
    expect(typecheckCalls).toBe(2)

    const placed = readFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), 'utf8')
    expect(placed).toContain('// attempt two')
    expect(placed).not.toContain('// attempt one')
    expect((JSON.parse(stdout) as GenerateResult).state).toBe('proposed')
  })

  it('a pending gap that was never agreed is marked passed-over after the Author runs', async () => {
    // Set up a brief in gap-check state with one agreed proposal and one pending.
    // When generate runs with pending proposals, they show up. After the user
    // agrees all they want and runs generate again with none pending, the
    // remaining ones are marked passed-over.
    const pkg = makePackage()
    writeReplay(pkg, [criticWithGaps, judgeKeepsAll(2)])
    const briefId = makeAgreedBrief(pkg)

    // First generate: 2 proposals
    await run([briefId, '--json'], pkg)
    let brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')

    // Directly put one proposal as agreed and one as still pending in the brief
    const updatedProposals = (brief!.proposals as Array<{ n: number; status: string }>).map((p) =>
      p.n === 1 ? { ...p, status: 'agreed' } : p
    )
    const manualBrief = { ...brief!, proposals: updatedProposals }
    saveBrief(pkg, manualBrief)

    // Now proposal 2 is pending, proposal 1 is agreed.
    // Run generate again: sees 1 pending proposal → shows it.
    await run([briefId, '--json'], pkg)
    brief = readBrief(pkg, briefId)
    // State is still gap-check
    expect(brief!.state).toBe('gap-check')

    // Now mark proposal 2 as agreed too (simulating user agreeing it).
    const finalProposals = (brief!.proposals as Array<{ n: number; status: string }>).map((p) => ({
      ...p,
      status: 'agreed'
    }))
    const finalBrief = { ...brief!, proposals: finalProposals }
    saveBrief(pkg, finalBrief)

    // Run generate once more with valid Author output: no pending → goes to Author.
    const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
    const reqSource = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
    writeReplay(pkg, [
      {
        files: [
          {
            path: 'krudo/SHOP-F.shopping-cart.feature.ts',
            exportName: 'ShoppingCart',
            what: 'feature',
            source: featureSource
          },
          {
            path: 'krudo/SHOP-R.add-item.ts',
            exportName: 'addItem',
            what: 'requirement',
            requirementNumber: 1,
            source: reqSource
          }
        ],
        notes: []
      }
    ])
    await run([briefId, '--json'], pkg)

    brief = readBrief(pkg, briefId)
    // After Author phase, state should be proposed
    expect(brief!.state).toBe('proposed')
    // All proposals should be agreed (we marked them all as agreed manually)
    const proposals = brief!.proposals as Array<{ n: number; status: string }>
    expect(proposals.every((p) => p.status === 'agreed')).toBe(true)
  })

  it('on an amended brief the Critic judges only the amendments: a disguised-test note about a frozen requirement is not reported', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    // The brief was frozen once and a second requirement was agreed as an amendment.
    const brief = readBrief(pkg, briefId)!
    saveBrief(pkg, {
      ...brief,
      amendment: true,
      requirements: [
        ...brief.requirements,
        {
          n: 2,
          name: 'A shopper can remove an item',
          outcome: 'The item is gone from the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'Amendment' },
          behaviour: 'new',
          covers: [],
          agreed: true,
          amendment: true
        }
      ]
    })

    // The Critic calls requirement 1 — the frozen one — a unit test in disguise.
    // Scoped to the amendments, requirement 1 is not in scope, so the note is
    // dropped, there are no gaps, and the Author writes requirement 2 alone.
    writeReplay(pkg, [
      {
        missingClaims: [],
        unitTestsInDisguise: [{ requirementNumber: 1, why: 'It checks internals, not a business outcome' }],
        stubbedBoundaries: []
      },
      {
        files: [
          {
            path: 'krudo/SHOP-R.remove-item.ts',
            exportName: 'removeItem',
            what: 'requirement',
            requirementNumber: 2,
            source: `import { requirement, executor } from '@krudo/core'\nexport const removeItem = requirement('A shopper can remove an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
          }
        ],
        notes: []
      }
    ])

    const exit = await run([briefId, '--json'], pkg)
    expect(exit, stderr + stdout).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    // No disguised-test note: the frozen requirement is not in scope.
    expect(result.notes.join(' ')).not.toContain('unit test in disguise')
    // Only the amendment's claim was placed.
    const applied = (readBrief(pkg, briefId)!.applied as ReadonlyArray<string>).filter((p) => p.endsWith('.ts'))
    expect(applied).toEqual(['krudo/SHOP-R.remove-item.ts'])
  })
})

// ---------------------------------------------------------------------------
// m8-008: The gate
// ---------------------------------------------------------------------------

describe('krudo generate — gate', () => {
  const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
  const requirementSource = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`

  const authorTwoFiles = {
    files: [
      {
        path: 'krudo/SHOP-F.shopping-cart.feature.ts',
        exportName: 'ShoppingCart',
        what: 'feature',
        source: featureSource
      },
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: requirementSource
      }
    ],
    notes: []
  }

  /** Creates generate with specific gate evidence. */
  const makeGateDeps = (
    evidence: Array<{ code: string; boundary: string; passed: boolean; vacuous?: boolean; executorIndex?: number }>
  ) => {
    return {
      runClaims: async (_codes: ReadonlyArray<string>) => evidence,
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }
  }

  const makeGateRun = (deps: ReturnType<typeof makeGateDeps>) => {
    let _stdout = ''
    let _stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _stdout += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      _stderr += String(t)
      return true
    })
    const generate = makeGenerate(deps)
    const getStdout = () => _stdout
    const getStderr = () => _stderr
    return { run: generate.cmd.main.bind(generate.cmd), getStdout, getStderr }
  }

  it('a new claim whose real run failed and whose vacuity run passed is accepted (state proposed, exit 0)', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false }, // real: failed ✓ (new behaviour)
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true } // vacuity: passed ✓
    ]
    const deps = makeGateDeps(evidence)
    const { run: gateRun } = makeGateRun(deps)

    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)

    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('proposed')
  })

  it('evidence whose code is a meta code the Author invented still joins the brief by its dot-path id', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    // The Author gave the claim a meta code the gate has never seen; the
    // record's stable dot-path id is what joins it to the brief's requirement.
    const evidence = [
      {
        id: 'shopping-cart.a-shopper-can-add-an-item-1',
        code: 'CART-R.remove-item-api',
        boundary: 'Api',
        passed: false, // real: failed ✓ (new behaviour)
        vacuous: false
      },
      {
        id: 'shopping-cart.a-shopper-can-add-an-item-1',
        code: 'CART-R.remove-item-api',
        boundary: 'Api',
        passed: true, // vacuity: passed ✓
        vacuous: true
      }
    ]
    const deps = makeGateDeps(evidence)
    const { run: gateRun } = makeGateRun(deps)

    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)

    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('proposed')
  })

  it('an existing-behaviour claim whose real run passed and whose vacuity run passed is accepted', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    // Brief with existing behaviour requirement
    let brief = openBrief(pkg, 'test', new Date())
    brief = {
      ...brief,
      state: 'agreed',
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item in cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
          behaviour: 'existing',
          covers: [],
          agreed: true
        }
      ]
    }
    saveBrief(pkg, brief)

    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: false }, // real: passed ✓ (existing)
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true } // vacuity: passed ✓
    ]
    const deps = makeGateDeps(evidence)
    const { run: gateRun } = makeGateRun(deps)
    const exit = await gateRun([brief.id, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)
    const updated = readBrief(pkg, brief.id)
    expect(updated!.state).toBe('proposed')
  })

  it('a new claim that already passes is refused with a reason that says it should fail first', async () => {
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    // New behaviour but test already passes (should fail first!)
    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: false }, // real: passed ✗ (new should fail)
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
    ]
    const deps = makeGateDeps(evidence)
    const { run: gateRun, getStderr, getStdout } = makeGateRun(deps)
    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)
    expect(getStderr() + getStdout()).toMatch(/fail|before/)

    // No file left behind
    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)

    // State stays retryable with the refusal recorded
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal!.stage).toBe('gate')
  })

  it('a boundary with no record is refused with a reason that says it did not run', async () => {
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    // No evidence at all (the test never ran)
    const evidence: Array<{ code: string; boundary: string; passed: boolean; vacuous?: boolean }> = []
    const deps = makeGateDeps(evidence)
    const { run: gateRun, getStdout, getStderr } = makeGateRun(deps)
    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)
    expect(getStdout() + getStderr()).toMatch(/did not run|no record/)

    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal!.stage).toBe('gate')
  })

  it('a vacuous pass is refused', async () => {
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    // Vacuity run passed means observe passes even when act does nothing → vacuous
    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false }, // real failed ✓
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: true } // vacuity: failed ✗ (should pass)
    ]
    const deps = makeGateDeps(evidence)
    const { run: gateRun, getStdout, getStderr } = makeGateRun(deps)
    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)
    expect(getStdout() + getStderr()).toMatch(/vacuous/)

    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)
  })

  it('two executors on one boundary pair per slot: the missing vacuity on slot 1 is reported and slot 0 keeps its own records', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    // Existing behaviour: every real run must pass.
    let brief = openBrief(pkg, 'test', new Date())
    brief = {
      ...brief,
      state: 'agreed',
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item in cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: true, reason: 'r' },
          behaviour: 'existing',
          covers: [],
          agreed: true
        }
      ]
    }
    saveBrief(pkg, brief)

    // Two Cli slots on one boundary: slot 0 failed its real run and passed
    // vacuity; slot 1 passed its real run and has no vacuity record at all.
    const evidence = [
      { code: 'addItem', boundary: 'Cli', passed: false, vacuous: false, executorIndex: 0 },
      { code: 'addItem', boundary: 'Cli', passed: true, vacuous: true, executorIndex: 0 },
      { code: 'addItem', boundary: 'Cli', passed: true, vacuous: false, executorIndex: 1 }
    ]
    const deps = makeGateDeps(evidence)
    const { run: gateRun, getStdout, getStderr } = makeGateRun(deps)
    const exit = await gateRun([brief.id, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)
    const output = getStdout() + getStderr()
    // Slot 1's missing vacuity run is reported, named by slot.
    expect(output).toContain('at "Cli[1]": vacuity run record missing')
    // Slot 0's real failure stays attributed to slot 0 — not cross-paired with slot 1.
    expect(output).toContain('at "Cli[0]": existing-behaviour test failed')
    // Slot 0's vacuity record was found — no missing-vacuity error against slot 0.
    expect(output).not.toContain('at "Cli[0]": vacuity run record missing')
  })

  it('a lint error undoes the run: the files are gone and exit is 1', async () => {
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    const deps = {
      runClaims: async () => [] as Array<{ code: string; boundary: string; passed: boolean; vacuous?: boolean }>,
      lintOf: async () => ({ errors: ['Feature file missing outcome'] as string[], warnings: [] as string[] })
    }
    const { run: gateRun } = makeGateRun(deps)
    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)

    // Files removed
    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)

    // The proposal dir holds the refused output — broken TypeScript that the
    // project's typecheck reads. A refusal removes it.
    expect(existsSync(pathJoin(pkg, 'krudo', 'proposals', briefId))).toBe(false)

    // State stays retryable with the refusal recorded
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal!.stage).toBe('lint')
  })

  it('a lint warning is kept as a note and exit is 0', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
    ]
    const deps = {
      runClaims: async () => evidence,
      lintOf: async () => ({ errors: [] as string[], warnings: ['Missing context in feature'] as string[] })
    }
    const { run: gateRun, getStdout } = makeGateRun(deps)
    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)

    const result = JSON.parse(getStdout()) as GenerateResult
    expect(result.notes.some((n: string) => n.includes('Missing context'))).toBe(true)
  })

  it('a typecheck refusal names noUncheckedIndexedAccess: the explanation is appended to the gate errors, not replacing them', async () => {
    const pkg = makePackage()
    // A bare compiler line — the shape typecheckOf really returns. The wiring
    // under test appends the explanation; this test fails while the errors
    // pass through untouched. The error touches the requirement file, so the
    // suffixed line also flows through typecheckErrorToFailure's regex in the
    // Reviser loop without disturbing the parse.
    const bareError = `krudo/SHOP-R.add-item.ts(53,33): error TS2532: Object is possibly 'undefined'.`
    const deps = {
      runClaims: async () => [] as Array<{ code: string; boundary: string; passed: boolean; vacuous?: boolean }>,
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] }),
      typecheckOf: async () => ({ errors: [bareError], warnings: [] as string[] })
    }

    // The Author's first answer fails the per-batch typecheck, so one retry
    // answer follows; then the gate fails twice more and each Reviser attempt
    // answers with a change that cannot clear the faked typecheck.
    const reviserChange = {
      kind: 'change',
      act: '() => Effect.succeed(undefined).pipe(Effect.orDie)',
      reason: 'asserted the length before indexing'
    }
    writeReplay(pkg, [criticNoGaps, authorTwoFiles, authorTwoFiles, reviserChange, reviserChange])
    const briefId = makeAgreedBrief(pkg)

    const { run: gateRun, getStdout, getStderr } = makeGateRun(deps)
    const exit = await gateRun([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)

    // The user-facing refusal names the flag, beside the compiler's own message.
    expect(getStderr() + getStdout()).toContain('noUncheckedIndexedAccess')
    expect(getStderr() + getStdout()).toContain(`Object is possibly 'undefined'.`)

    // The refusal on the brief (lastRefusal.reasons) carries the same suffix.
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('gap-check')
    expect(brief!.lastRefusal!.stage).toBe('gate')
    expect(brief!.lastRefusal!.reasons.join(' ')).toContain('noUncheckedIndexedAccess')
    expect(brief!.lastRefusal!.reasons.join(' ')).toContain(`Object is possibly 'undefined'.`)

    // No file left behind.
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    expect(existsSync(pathJoin(pkg, 'krudo', 'SHOP-R.add-item.ts'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// m8-012: Async behaviour inside a session
// ---------------------------------------------------------------------------

describe('krudo generate — async', () => {
  const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
  const requirementSource = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`

  const authorTwoFiles = {
    files: [
      {
        path: 'krudo/SHOP-F.shopping-cart.feature.ts',
        exportName: 'ShoppingCart',
        what: 'feature',
        source: featureSource
      },
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: requirementSource
      }
    ],
    notes: []
  }

  it('with KRUDO_SESSION=1, generate answers at once with state generating while runClaims waits; a second call after settling gives proposed', async () => {
    process.env['KRUDO_SESSION'] = '1'
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    // Create a deps where runClaims blocks until released.
    let releaseClaims: () => void = () => {}
    const claimsGate = new Promise<void>((resolve) => {
      releaseClaims = resolve
    })

    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
    ]

    const asyncDeps = {
      runClaims: async (_codes: ReadonlyArray<string>) => {
        await claimsGate
        return evidence
      },
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }

    const { makeGenerate: mg } = await import('../src/generate.js')
    const generateCmd2 = mg(asyncDeps)

    // First call: should return generating immediately
    let _stdout = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _stdout += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const firstCallPromise = generateCmd2.cmd.main([briefId, '--json'], pkg)

    // The first call should resolve quickly with 'generating'
    const firstExit = await firstCallPromise
    vi.restoreAllMocks()

    expect(firstExit).toBe(0)
    const firstResult = JSON.parse(_stdout) as GenerateResult
    expect(firstResult.state).toBe('generating')

    // While the background work runs, the lock is held: a second call says so
    // and does not start another run.
    const { existsSync: existsSync2 } = await import('node:fs')
    const { join: pathJoin2 } = await import('node:path')
    expect(existsSync2(pathJoin2(pkg, 'krudo', 'briefs', `${briefId}.lock`))).toBe(true)

    _stdout = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _stdout += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const busyExit = await generateCmd2.cmd.main([briefId], pkg)
    vi.restoreAllMocks()
    expect(busyExit).toBe(0)
    expect(_stdout).toContain('already generating')
    expect(existsSync2(pathJoin2(pkg, 'krudo', 'briefs', `${briefId}.lock`))).toBe(true)

    // Release the claims gate so work finishes.
    releaseClaims()

    // Wait for the background work to complete.
    await new Promise((r) => setTimeout(r, 2000))

    // The lock went with the work.
    expect(existsSync2(pathJoin2(pkg, 'krudo', 'briefs', `${briefId}.lock`))).toBe(false)

    // Second call: should return the settled result.
    _stdout = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _stdout += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const secondExit = await generateCmd2.cmd.main([briefId, '--json'], pkg)
    vi.restoreAllMocks()

    expect(secondExit).toBe(0)
    const secondResult = JSON.parse(_stdout) as GenerateResult
    expect(secondResult.state).toBe('proposed')

    delete process.env['KRUDO_SESSION']
  })

  it('with --wait the first call gives proposed', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
    ]
    const deps = {
      runClaims: async () => evidence,
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }

    const { makeGenerate: mg2 } = await import('../src/generate.js')
    const generateCmd3 = mg2(deps)
    // Set session so --wait is relevant
    process.env['KRUDO_SESSION'] = '1'
    let _stdout = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _stdout += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const exit = await generateCmd3.cmd.main([briefId, '--json', '--wait'], pkg)
    vi.restoreAllMocks()
    delete process.env['KRUDO_SESSION']
    expect(exit).toBe(0)
    const result = JSON.parse(_stdout) as GenerateResult
    expect(result.state).toBe('proposed')
  })

  it('with KRUDO_SESSION unset the first call gives proposed', async () => {
    // KRUDO_SESSION is already unset (default in these tests)
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)
    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('proposed')
  })

  it('a brief saved in state generating with no work in flight is started again and a diagnostic says so', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])

    // Create a brief stuck in generating state (interrupted).
    let brief = openBrief(pkg, 'stuck brief', new Date())
    brief = {
      ...brief,
      state: 'generating' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'x',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ]
    }
    saveBrief(pkg, brief)

    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
    ]
    const deps = {
      runClaims: async () => evidence,
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }

    const { makeGenerate: mg3 } = await import('../src/generate.js')
    const generateCmd4 = mg3(deps)
    let _stdout = ''
    let _stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _stdout += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      _stderr += String(t)
      return true
    })
    const exit = await generateCmd4.cmd.main([brief.id, '--json'], pkg)
    vi.restoreAllMocks()

    // Should have restarted and have a diagnostic about it
    expect(_stderr).toContain('interrupted')
    // After restarting, should give a result (not stuck in generating)
    expect(exit).toBe(0)
  })

  it('an unknown brief error is printed once on stderr and nothing goes to stdout in text mode', async () => {
    const pkg = makePackage()
    const deps = {
      runClaims: async () => [],
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }
    const gen = makeGenerate(deps)
    let outText = ''
    let errText = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      outText += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      errText += String(t)
      return true
    })
    const exit = await gen.cmd.main(['b_000000000000'], pkg)
    expect(exit).toBe(1)
    expect(outText).toBe('')
    expect(errText.match(/no brief b_000000000000/g)).toHaveLength(1)
  })
})

describe('krudo generate — stage sidecar', () => {
  it('writeStageSidecar then readStageSidecar returns the stage', () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    mkdirSync(join(pkg, 'krudo', 'briefs'), { recursive: true })

    // The sidecar is valid only under a held lock: take one first.
    expect(acquireBriefLock(pkg, briefId)).toBeDefined()
    writeStageSidecar(pkg, briefId, 'Author — batch 2 of 4')

    expect(readStageSidecar(pkg, briefId)).toBe('Author — batch 2 of 4')
  })

  it('readStageSidecar returns undefined when the lock file is absent even though the sidecar exists', () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    mkdirSync(join(pkg, 'krudo', 'briefs'), { recursive: true })

    // No lock file: the sidecar alone is stale gossip, never valid.
    writeFileSync(briefStageFile(pkg, briefId), JSON.stringify({ stage: 'Lint' }))

    expect(readStageSidecar(pkg, briefId)).toBeUndefined()
  })

  it('releaseBriefLock removes the sidecar with the lock', () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    mkdirSync(join(pkg, 'krudo', 'briefs'), { recursive: true })
    expect(acquireBriefLock(pkg, briefId)).toBeDefined()
    writeStageSidecar(pkg, briefId, 'Test run')

    releaseBriefLock(pkg, briefId)

    expect(existsSync(briefLockFile(pkg, briefId))).toBe(false)
    expect(existsSync(briefStageFile(pkg, briefId))).toBe(false)
  })

  it('acquireBriefLock over a stale lock removes a leftover sidecar', () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    mkdirSync(join(pkg, 'krudo', 'briefs'), { recursive: true })
    // A lock whose holder is long gone, and the stage it left behind.
    writeFileSync(
      briefLockFile(pkg, briefId),
      JSON.stringify({ pid: process.pid, at: new Date(Date.now() - 31 * 60 * 1000).toISOString() })
    )
    writeFileSync(briefStageFile(pkg, briefId), JSON.stringify({ stage: 'Test run' }))

    expect(acquireBriefLock(pkg, briefId)).toBeDefined()
    expect(existsSync(briefStageFile(pkg, briefId))).toBe(false)
  })

  it('a held lock with a stage sidecar names the stage, em-dashes normalised', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    mkdirSync(join(pkg, 'krudo', 'briefs'), { recursive: true })

    // A live run (this process) holds the lock and is mid-Author.
    writeFileSync(briefLockFile(pkg, briefId), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    writeStageSidecar(pkg, briefId, 'Author — batch 2 of 4')

    capture()
    const generate = makeGenerate(makeFakeDeps())
    const exit = await generate.cmd.main([briefId], pkg)
    vi.restoreAllMocks()

    expect(exit).toBe(0)
    expect(stdout).toContain('already generating')
    expect(stdout).toContain('already generating — Author batch 2 of 4')
    // The stage went into the text only: the brief was not touched.
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('agreed')
  })
})

describe('krudo generate — progress port', () => {
  const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
  const requirementSource = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
  const authorTwoFiles = {
    files: [
      {
        path: 'krudo/SHOP-F.shopping-cart.feature.ts',
        exportName: 'ShoppingCart',
        what: 'feature',
        source: featureSource
      },
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: requirementSource
      }
    ],
    notes: []
  }

  it('after a completed run the stage sidecar is gone', async () => {
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])

    const exit = await run([briefId, '--json'], pkg)
    expect(exit).toBe(0)

    // releaseBriefLock removes the lock and the sidecar together.
    expect(existsSync(briefLockFile(pkg, briefId))).toBe(false)
    expect(existsSync(briefStageFile(pkg, briefId))).toBe(false)
  })

  it('while async work is in flight the sidecar names the stage, and the busy and poll calls report it', async () => {
    process.env['KRUDO_SESSION'] = '1'
    const pkg = makePackage()
    const briefId = makeAgreedBrief(pkg)
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])

    // Gate the gate on a promise we control: while it waits, the run is in
    // flight and the run's shell has long since written its stages.
    let releaseClaims: () => void = () => {}
    const claimsGate = new Promise<void>((resolve) => {
      releaseClaims = resolve
    })
    const evidence = [
      { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
      { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
    ]
    let inFlightStage: string | undefined
    const asyncDeps = {
      runClaims: async () => {
        // Mid-flight: the sidecar names the stage the run shell last started.
        const raw = JSON.parse(readFileSync(briefStageFile(pkg, briefId), 'utf8')) as { stage?: string }
        inFlightStage = raw.stage
        await claimsGate
        return evidence
      },
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }
    const generate = makeGenerate(asyncDeps)

    // The async dispatch answers at once with state generating.
    capture()
    const firstExit = await generate.cmd.main([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(firstExit).toBe(0)
    expect((JSON.parse(stdout) as GenerateResult).state).toBe('generating')

    // Wait for the background work to reach the gated runClaims.
    await vi.waitFor(() => {
      expect(inFlightStage).toBeDefined()
    })
    // The deferred runClaims saw the run shell's last stage on disk. Since
    // m1-002 the Author phase reports structured stages, so the gate's own
    // Test-run stage start is the last one written before the gate pauses.
    expect(inFlightStage).toBe(progressStages.tests)

    // Busy poll: the lock is live (our own pid), so the call says so — with
    // the stage from the sidecar, em-dashes flattened for display.
    capture()
    const busyExit = await generate.cmd.main([briefId], pkg)
    vi.restoreAllMocks()
    expect(busyExit).toBe(0)
    const busyStage = (inFlightStage ?? '').replace(/ — /g, ' ')
    expect(stdout).toContain(`already generating — ${busyStage}`)

    // The result.next string is byte-identical to before the stage existed.
    capture()
    const busyJsonExit = await generate.cmd.main([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(busyJsonExit).toBe(0)
    expect((JSON.parse(stdout) as GenerateResult).next).toBe(
      `Run \`krudo brief generate ${briefId}\` again to get the result.`
    )

    // Poll window: the safety net's 'still generating' path is reachable
    // only while inFlight is live but the lock file is gone — open it here.
    rmSync(briefLockFile(pkg, briefId))
    capture()
    const pollExit = await generate.cmd.main([briefId], pkg)
    vi.restoreAllMocks()
    expect(pollExit).toBe(0)
    expect(stdout).toContain(`still generating — ${busyStage}`)

    capture()
    const pollJsonExit = await generate.cmd.main([briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(pollJsonExit).toBe(0)
    expect((JSON.parse(stdout) as GenerateResult).next).toBe(
      `Run \`krudo brief generate ${briefId}\` again to get the result.`
    )

    // Let the work finish.
    releaseClaims()
    await inFlightRegistry.get(briefId)

    // The finished work released the lock and the sidecar with it.
    expect(existsSync(briefLockFile(pkg, briefId))).toBe(false)
    expect(existsSync(briefStageFile(pkg, briefId))).toBe(false)
  })
})

describe('krudo generate — Author phase progress', () => {
  const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
  const requirementSource = `import { requirement, executor } from '@krudo/core'\nimport { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'\nexport const addItem = requirement('A shopper can add an item', ShoppingCart).pipe(\n  executor(Api, {\n    act: () => Effect.succeed(undefined),\n    observe: () => Effect.succeed(undefined)\n  })\n)\n`
  const authorTwoFiles = {
    files: [
      {
        path: 'krudo/SHOP-F.shopping-cart.feature.ts',
        exportName: 'ShoppingCart',
        what: 'feature',
        source: featureSource
      },
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: requirementSource
      }
    ],
    notes: []
  }
  const passingEvidence = [
    { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
    { code: 'addItem', boundary: 'Api', passed: true, vacuous: true }
  ]

  it('a two-batch run keeps its log lines and the sidecar names the running batch mid-run', async () => {
    const pkg = makePackage()
    /** An Author output for one batch: the feature once, then the requirement files. */
    const authorBatchFor = (numbers: ReadonlyArray<number>, withFeature: boolean) => ({
      files: [
        ...(withFeature
          ? [
              {
                path: 'krudo/SHOP-F.shopping-cart.feature.ts',
                exportName: 'ShoppingCart',
                what: 'feature',
                source: featureSource
              }
            ]
          : []),
        ...numbers.map((n) => ({
          path: `krudo/SHOP-R.add-item-${n}.ts`,
          exportName: `addItem${n}`,
          what: 'requirement',
          requirementNumber: n,
          source: requirementSource.replaceAll('addItem', `addItem${n}`)
        }))
      ],
      notes: []
    })
    const briefId = makeAgreedBrief(pkg, 6)
    writeReplay(pkg, [criticNoGaps, authorBatchFor([1, 2, 3, 4, 5], true), authorBatchFor([6], false)])

    // Gate the per-batch typecheck of the second batch: while it waits, the
    // sidecar names the batch the run is writing.
    let releaseTypecheck: () => void = () => {}
    const typecheckGate = new Promise<void>((resolve) => {
      releaseTypecheck = resolve
    })
    let typecheckCalls = 0
    let midRunStage: string | undefined
    const deps = {
      runClaims: async (codes: ReadonlyArray<string>) =>
        codes.flatMap((code) => [
          { code, boundary: 'Api', passed: false, vacuous: false },
          { code, boundary: 'Api', passed: true, vacuous: true }
        ]),
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] }),
      typecheckOf: async () => {
        typecheckCalls++
        if (typecheckCalls === 2) {
          const raw = JSON.parse(readFileSync(briefStageFile(pkg, briefId), 'utf8')) as { stage?: string }
          midRunStage = raw.stage
          await typecheckGate
        }
        return { errors: [] as string[], warnings: [] as string[] }
      }
    }
    const generate = makeGenerate(deps)

    capture()
    const exitPromise = generate.cmd.main([briefId, '--json'], pkg)
    await vi.waitFor(() => {
      expect(midRunStage).toBeDefined()
    })

    // The sidecar names the batch the run is on, via the batchStage template.
    expect(midRunStage).toBe(batchStage(2, 2))
    // The plain non-TTY log lines are still there.
    expect(stderr).toContain('writing batch 1 of 2')

    releaseTypecheck()
    const exit = await exitPromise
    vi.restoreAllMocks()
    expect(exit).toBe(0)
    expect((JSON.parse(stdout) as GenerateResult).state).toBe('proposed')
  })

  it('a gate-refused run exits 1 with the refusal text unchanged', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticNoGaps, authorTwoFiles])
    const briefId = makeAgreedBrief(pkg)
    const deps = {
      runClaims: async () => passingEvidence,
      lintOf: async () => ({ errors: ['src/x.ts: lint problem'], warnings: [] as string[] })
    }

    capture()
    const exit = await makeGenerate(deps).cmd.main([briefId, '--json'], pkg)
    vi.restoreAllMocks()

    expect(exit).toBe(1)
    expect(stderr).toContain('lint errors after placing the tests')
    // The refusal released the lock and the sidecar with it.
    expect(existsSync(briefLockFile(pkg, briefId))).toBe(false)
    expect(existsSync(briefStageFile(pkg, briefId))).toBe(false)
  })

  it('a Reviser attempt names the claim and attempt on the log, and the run recovers to proposed', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [
      criticNoGaps,
      authorTwoFiles,
      {
        kind: 'change',
        act: 'act: () => Effect.succeed(undefined) // repaired',
        reason: 'The act now asserts the real outcome'
      }
    ])
    const briefId = makeAgreedBrief(pkg)

    let releaseRun: () => void = () => {}
    const runGatePromise = new Promise<void>((resolve) => {
      releaseRun = resolve
    })
    let runClaimsCalls = 0
    let stageAtReRun: string | undefined
    const deps = {
      runClaims: async () => {
        runClaimsCalls++
        if (runClaimsCalls === 1) {
          // Failing: the real run fails (right for new behaviour) and the
          // vacuity run fails, which names the claim and maps to the Reviser.
          return [
            { code: 'addItem', boundary: 'Api', passed: false, vacuous: false },
            { code: 'addItem', boundary: 'Api', passed: false, vacuous: true }
          ]
        }
        // Re-run after the repair: paused here, read the sidecar, then pass.
        const raw = JSON.parse(readFileSync(briefStageFile(pkg, briefId), 'utf8')) as { stage?: string }
        stageAtReRun = raw.stage
        await runGatePromise
        return passingEvidence
      },
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }
    const generate = makeGenerate(deps)

    capture()
    const exitPromise = generate.cmd.main([briefId, '--json'], pkg)
    await vi
      .waitFor(
        () => {
          expect(stageAtReRun).toBeDefined()
        },
        { timeout: 3000 }
      )
      .catch(() => undefined)
    await vi
      .waitFor(
        () => {
          expect(stageAtReRun).toBeDefined()
        },
        { timeout: 3000 }
      )
      .catch(() => undefined)
    // The Reviser row's semantics show in the log: attempt 1 of 2, claim name.
    expect(stderr).toContain('Reviser attempt 1/2 for claim "A shopper can add an item 1"')
    // Mid-run the sidecar names the stage the re-run gate is on.
    expect(stageAtReRun).toBe(progressStages.tests)
    releaseRun()
    const exit = await exitPromise
    vi.restoreAllMocks()
    expect(exit).toBe(0)
    expect((JSON.parse(stdout) as GenerateResult).state).toBe('proposed')
  })

  it('the help describes the live checklist and the stage-aware second call', async () => {
    const pkg = makePackage()
    capture()
    const exit = await run(['-h'], pkg)
    vi.restoreAllMocks()

    expect(exit).toBe(0)
    // The help is hard-wrapped, so assert on whitespace-normalised text.
    const plain = stdout.replace(/\s+/g, ' ')
    expect(plain).toContain('live progress checklist')
    expect(plain).toContain('reports where the running generate is')
  })
})

// ---------------------------------------------------------------------------
// Refactor green gate
// ---------------------------------------------------------------------------

describe('krudo generate — refactor green gate', () => {
  // A package with one claim the index can see, so the green gate has
  // something to keep green.
  const makeRefactorPackage = (): string => {
    const pkg = makePackage()
    writeFileSync(
      join(pkg, 'krudo', 'cart.ts'),
      `import { feature, requirement } from '@krudo/core'\nexport const Cart = feature('Shopping cart')\nexport const addItem = requirement('A shopper can add an item', Cart)\n`
    )
    return pkg
  }

  /** Opens a refactor brief directly in state agreed, with no requirements. */
  const makeRefactorBrief = (pkg: string): string => {
    let brief = openBrief(pkg, 'Move the cart module into features/', new Date())
    brief = { ...brief, kind: 'refactor', state: 'agreed', requirements: [] }
    saveBrief(pkg, brief)
    return brief.id
  }

  /** Every .ts file under krudo/, so a test can prove none was written. */
  const claimFilesUnder = (pkg: string): ReadonlyArray<string> => {
    const walk = (dir: string): ReadonlyArray<string> =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []
      )
    return [...walk(join(pkg, 'krudo'))].sort()
  }

  /** Deps whose every stage is green: lint clean, suite passing. */
  const greenDeps = (onRun?: (codes: ReadonlyArray<string>) => void) => ({
    runClaims: async (codes: ReadonlyArray<string>) => {
      onRun?.(codes)
      return codes.map((code) => ({ code, boundary: 'Api', passed: true, vacuous: false }))
    },
    lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
  })

  /**
   * Deps whose suite is green the way a real repo can be: every claim passes
   * at one boundary while another boundary is a skip the project agreed to.
   * The runner records a skip with passed false; its status says why.
   */
  const greenWithSkipDeps = () => ({
    runClaims: async (codes: ReadonlyArray<string>) =>
      codes.flatMap((code) => [
        { code, boundary: 'Api', passed: true, vacuous: false },
        { code, boundary: 'Browser', passed: false, vacuous: false, status: 'skipped' as const }
      ]),
    lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
  })

  /** Runs generate with the given deps and --json, capturing stdout. */
  const runWith = async (deps: GenerateDeps, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    capture()
    const generate = makeGenerate(deps)
    return generate.cmd.main([...args], cwd)
  }

  it('with no replay, generate on a refactor brief makes no model call, exits 0 and freezes the brief', async () => {
    // No replay file: any model call would have nowhere to answer from.
    delete process.env['KRUDO_MODEL_REPLAY']
    const pkg = makeRefactorPackage()
    const briefId = makeRefactorBrief(pkg)
    const filesBefore = claimFilesUnder(pkg)

    let requested: ReadonlyArray<string> = []
    const exit = await runWith(
      greenDeps((codes) => (requested = codes)),
      [briefId, '--json'],
      pkg
    )
    vi.restoreAllMocks()
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('frozen')
    expect(result.proposals).toEqual([])
    expect(result.notes).toEqual([`green gate passed: 1 claim(s), typecheck and lint clean`])
    expect(result.next).toBe('krudo done')
    expect(result.report).toContain(briefId)
    // The gate ran over the claim the index found.
    expect(requested).toHaveLength(1)

    const brief = readBrief(pkg, briefId)!
    expect(brief.state).toBe('frozen')
    expect(brief.applied).toEqual([])
    expect(brief.lastRefusal).toBeUndefined()
    expect(brief.rounds).toHaveLength(1)
    expect(brief.rounds[0]!.text).toMatch(/^green gate passed:/)
    expect(brief.rounds[0]!.by).toBe('agent')
    expect(brief.runs).toBeDefined()
    expect(brief.runs!.some((r) => r.showed === 'passed')).toBe(true)
    // No claim file was written: the tree under krudo/ is unchanged.
    expect(claimFilesUnder(pkg)).toEqual(filesBefore)
  })

  it('a package with zero claims passes trivially and freezes', async () => {
    const pkg = makePackage()
    const briefId = makeRefactorBrief(pkg)

    const exit = await runWith(greenDeps(), [briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GenerateResult
    expect(result.state).toBe('frozen')
    const brief = readBrief(pkg, briefId)!
    expect(brief.state).toBe('frozen')
    expect(brief.rounds[0]!.text).toContain('0 claim(s)')
    expect(brief.runs!.some((r) => r.showed === 'passed')).toBe(true)
  })

  it('a claim that fails exits 1, records lastRefusal { stage: gate } naming the claim, and leaves the brief agreed', async () => {
    const pkg = makeRefactorPackage()
    const briefId = makeRefactorBrief(pkg)
    const filesBefore = claimFilesUnder(pkg)

    let requested: ReadonlyArray<string> = []
    const deps = {
      runClaims: async (codes: ReadonlyArray<string>) => {
        requested = codes
        return codes.map((code) => ({ code, boundary: 'Api', passed: false, vacuous: false }))
      },
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }
    const exit = await runWith(deps, [briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)

    const brief = readBrief(pkg, briefId)!
    expect(brief.state).toBe('agreed')
    expect(brief.lastRefusal).toBeDefined()
    expect(brief.lastRefusal!.stage).toBe('gate')
    expect(brief.lastRefusal!.at).toBeDefined()
    // The refusal names the failing claim by its code.
    expect(
      brief.lastRefusal!.reasons.some((r) => requested.some((code) => r.includes(code) && r.includes('did not pass')))
    ).toBe(true)
    // No round was added on red.
    expect(brief.rounds).toHaveLength(0)
    // No claim file was written.
    expect(claimFilesUnder(pkg)).toEqual(filesBefore)
  })

  it('a lint error exits 1 and the refusal carries the lint errors, brief stays agreed', async () => {
    const pkg = makeRefactorPackage()
    const briefId = makeRefactorBrief(pkg)

    const deps = {
      runClaims: greenDeps().runClaims,
      lintOf: async () => ({ errors: ['krudo/cart.ts:1:1 unexpected token'], warnings: [] as string[] })
    }
    const exit = await runWith(deps, [briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)

    const brief = readBrief(pkg, briefId)!
    expect(brief.state).toBe('agreed')
    expect(brief.lastRefusal!.stage).toBe('gate')
    expect(brief.lastRefusal!.reasons).toContain('krudo/cart.ts:1:1 unexpected token')
    expect(brief.rounds).toHaveLength(0)
  })

  it('a typecheck error exits 1 and the refusal carries the typecheck errors, brief stays agreed', async () => {
    const pkg = makeRefactorPackage()
    const briefId = makeRefactorBrief(pkg)

    const deps = {
      runClaims: greenDeps().runClaims,
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] }),
      typecheckOf: async () => ({
        errors: ['krudo/cart.ts(3,20): error TS2304: Cannot find name Api'],
        warnings: [] as string[]
      })
    }
    const exit = await runWith(deps, [briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)

    const brief = readBrief(pkg, briefId)!
    expect(brief.state).toBe('agreed')
    expect(brief.lastRefusal!.stage).toBe('gate')
    expect(brief.lastRefusal!.reasons).toContain('krudo/cart.ts(3,20): error TS2304: Cannot find name Api')
    expect(brief.rounds).toHaveLength(0)
  })

  it('an agreed skip does not block the green gate: the brief freezes when every ran boundary passes', async () => {
    // The scenario UAT run 1 found: a claim passes at its api boundary while
    // its browser boundary is a skip() the project agreed and documented.
    // The runner records the skip with passed false and status 'skipped';
    // done.ts counts it as an intentional non-run, and so does this gate.
    delete process.env['KRUDO_MODEL_REPLAY']
    const pkg = makeRefactorPackage()
    const briefId = makeRefactorBrief(pkg)

    const exit = await runWith(greenWithSkipDeps(), [briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)

    const brief = readBrief(pkg, briefId)!
    expect(brief.state).toBe('frozen')
    expect(brief.applied).toEqual([])
    expect(brief.lastRefusal).toBeUndefined()
  })

  it('a todo boundary does not block the green gate either', async () => {
    delete process.env['KRUDO_MODEL_REPLAY']
    const pkg = makeRefactorPackage()
    const briefId = makeRefactorBrief(pkg)

    const deps = {
      runClaims: async (codes: ReadonlyArray<string>) =>
        codes.flatMap((code) => [
          { code, boundary: 'Api', passed: true, vacuous: false },
          { code, boundary: 'Browser', passed: false, vacuous: false, status: 'todo' as const }
        ]),
      lintOf: async () => ({ errors: [] as string[], warnings: [] as string[] })
    }
    const exit = await runWith(deps, [briefId, '--json'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(0)
    expect(readBrief(pkg, briefId)!.state).toBe('frozen')
  })
})
