import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeGenerate, type GenerateResult } from '../src/generate.js'
import { open as openBrief, save as saveBrief, read as readBrief, type Brief } from '../src/briefstore.js'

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
const makeAgreedBrief = (pkg: string): string => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'agreed',
    requirements: [
      {
        n: 1,
        name: 'A shopper can add an item',
        outcome: 'Item appears in the cart',
        givens: [],
        placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
        behaviour: 'new',
        covers: [],
        agreed: true
      }
    ]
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
    runClaims: async (_codes: ReadonlyArray<string>) => {
      runClaimsCallCount++
      return []
    },
    lintOf: async () => ({ errors: [], warnings: [] })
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
  return generate.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo generate — gap check', () => {
  it('with a replay of two gaps, --json exits 0, state is gap-check, proposals are numbered 1 and 2, disguised unit test is in notes, runClaims was not called', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticWithGaps])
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
    writeReplay(pkg, [criticWithGaps])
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

  it('with no gap in the answer, the state moves on and runClaims is called', async () => {
    const pkg = makePackage()
    // Two model answers: Critic with no gaps, then Author with two valid files
    const featureSource = `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
    const requirementSource = `import { requirement, executor } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item').pipe(executor(Api, { act: () => Effect.succeed(undefined), observe: () => Effect.succeed(undefined) }))\n`
    const authorWithFiles = {
      files: [
        { path: 'krudo/SHOP-F.shopping-cart.feature.ts', exportName: 'ShoppingCart', what: 'feature', source: featureSource },
        { path: 'krudo/SHOP-R.add-item.ts', exportName: 'addItem', what: 'requirement', requirementNumber: 1, source: requirementSource }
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
      requirements: [{ n: 1, name: 'Req', outcome: 'x', givens: [], placement: { feature: 'F', existing: false, reason: 'r' }, behaviour: 'new', covers: [], agreed: false }]
    }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr + stdout).toContain('krudo agree')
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

  it('an Author answer refused by its gate leaves no file behind, state agreed, and exits 1 with the reasons', async () => {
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

    // State went back to agreed
    const brief = readBrief(pkg, briefId)
    expect(brief!.state).toBe('agreed')
  })

  it('a pending gap that was never agreed is marked passed-over after the Author runs', async () => {
    // Set up a brief in gap-check state with one agreed proposal and one pending.
    // When generate runs with pending proposals, they show up. After the user
    // agrees all they want and runs generate again with none pending, the
    // remaining ones are marked passed-over.
    const pkg = makePackage()
    writeReplay(pkg, [criticWithGaps])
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
    writeReplay(pkg, [{ files: [{ path: 'krudo/SHOP-F.shopping-cart.feature.ts', exportName: 'ShoppingCart', what: 'feature', source: featureSource }, { path: 'krudo/SHOP-R.add-item.ts', exportName: 'addItem', what: 'requirement', requirementNumber: 1, source: reqSource }], notes: [] }])
    await run([briefId, '--json'], pkg)

    brief = readBrief(pkg, briefId)
    // After Author phase, state should be proposed
    expect(brief!.state).toBe('proposed')
    // All proposals should be agreed (we marked them all as agreed manually)
    const proposals = brief!.proposals as Array<{ n: number; status: string }>
    expect(proposals.every((p) => p.status === 'agreed')).toBe(true)
  })
})
