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
import { basename, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'
import { domain, feature, requirement, system } from '@krudo/core'
import { runRole, type CriticInput, type CriticRequirement } from '@krudo/agents'
import { makeGaps, type GapsDeps, type GapsResult } from '../src/gaps.js'
import { index as indexClaims, type Index, type Loader } from '../src/claims.js'
import { resolveWorkspace } from '../src/workspace.js'
import { open as openBrief, read as readBrief, save as saveBrief, type Brief } from '../src/briefstore.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  delete process.env['KRUDO_MODEL_REPLAY']
  delete process.env['KRUDO_SESSION']
  delete process.env['KRUDO_MEMORY_HOME']
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-gaps-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Replay helpers
// ---------------------------------------------------------------------------

/** Replays the given model answers. The file sits outside the package, so a test can check that the package did not change. */
const writeReplay = (answers: ReadonlyArray<unknown>): void => {
  const replayFile = join(scratch(), 'replay.json')
  writeFileSync(replayFile, JSON.stringify({ answers }))
  process.env['KRUDO_MODEL_REPLAY'] = replayFile
}

// ---------------------------------------------------------------------------
// Package helpers
// ---------------------------------------------------------------------------

const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'index.ts'), 'export {}\n')
  return dir
}

const makeBrief = (pkg: string, state: Brief['state'], agreed: boolean) => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state,
    requirements: [
      {
        n: 1,
        name: 'A shopper can add an item',
        outcome: 'x',
        givens: [],
        placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
        behaviour: 'new' as const,
        covers: [],
        agreed
      }
    ]
  }
  saveBrief(pkg, brief)
  return brief
}

const makeAgreedBrief = (pkg: string) => makeBrief(pkg, 'agreed', true)

/** A Critic output with one gap. */
const criticWithOneGap = {
  missingClaims: [
    {
      sentence: 'A shopper cannot add more items than the stock allows',
      kind: 'limit-reached',
      feature: 'Shopping cart',
      why: 'Stock limit is a business rule'
    }
  ],
  unitTestsInDisguise: [],
  stubbedBoundaries: []
}

/** A Critic output with one gap in a feature the product does not have. */
const criticWithNewFeature = {
  missingClaims: [
    {
      sentence: 'A shopper can keep a product for another day',
      kind: 'other',
      feature: 'Wishlist',
      why: 'Nothing lets a shopper set a product aside: the wishlist',
      newFeature: true
    }
  ],
  unitTestsInDisguise: [],
  stubbedBoundaries: []
}

/** A Critic output with no gap. */
const criticWithNoGap = { missingClaims: [], unitTestsInDisguise: [], stubbedBoundaries: [] }

/** A Critic output with one gap and one disguised unit test. */
const criticWithUnitTest = {
  missingClaims: [
    {
      sentence: 'A new missing scenario',
      kind: 'other',
      feature: 'Shopping cart',
      why: 'Missing'
    }
  ],
  unitTestsInDisguise: [
    {
      requirementNumber: 1,
      why: 'This requirement tests internal logic, not a business outcome'
    }
  ],
  stubbedBoundaries: []
}

/** A Judge output that keeps every sentence asked about. */
const judgeKeepsAll = (count: number): unknown => ({
  verdicts: Array.from({ length: count }, (_, i) => ({ n: i + 1, duplicate: 'no', reason: 'a new situation' }))
})

// ---------------------------------------------------------------------------
// Claims: nodes served by a loader, so no file has to import @krudo/core
// ---------------------------------------------------------------------------

const Cart = feature('Shopping cart', { code: 'CART-F.shopping-cart' })
const Stock = feature('Stock')
const addToCart = requirement('I can add a product to my cart', Cart)
const cannotAddOutOfStock = requirement('I cannot add an out-of-stock product', Cart)
const seeStock = requirement('I can see whether a product is in stock', Stock)

/**
 * A package whose claims are the given modules, by file name. The index lists
 * a claim file before it loads it, so each has an empty file on disk; the
 * loader then serves the nodes.
 */
const makePackageWithClaims = async (
  modules: Readonly<Record<string, unknown>>
): Promise<{ dir: string; claims: Index }> => {
  const dir = makePackage()
  for (const file of Object.keys(modules)) writeFileSync(join(dir, 'krudo', file), '')
  const loader: Loader = (file) => Promise.resolve(modules[basename(file)] ?? {})
  const claims = await Effect.runPromise(
    resolveWorkspace({ start: dir, root: dir }).pipe(Effect.flatMap((workspace) => indexClaims(workspace, loader)))
  )
  return { dir, claims }
}

/** The package of most tests: two features, three claims. */
const makeCartPackage = async () =>
  makePackageWithClaims({
    'cart.feature.ts': { Cart, addToCart, cannotAddOutOfStock },
    'stock.feature.ts': { Stock, seeStock }
  })

/** A claim as the Critic is given it: numbered in order, a claim of the product already. */
const asClaim = (n: number, name: string, feature: string): CriticRequirement => ({
  n,
  name,
  placement: { feature, existing: true, reason: 'Already a claim of the product' }
})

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

/** Deps that serve the given claims and keep what the Critic was given and told. */
const recording = (claims?: Index): { deps: GapsDeps; given: () => CriticInput; prompt: () => string } => {
  let given: CriticInput | undefined
  let told = ''
  const run: typeof runRole = (role, input, prompt, port) => {
    given = input as CriticInput
    told = prompt
    return runRole(role, input, prompt, port)
  }
  return {
    deps: { runRole: run, ...(claims ? { index: () => Effect.succeed(claims) } : {}) },
    given: () => given!,
    prompt: () => told
  }
}

const runWith = async (deps: GapsDeps, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  const gaps = makeGaps(deps)
  return gaps.cmd.main([...args], cwd)
}

const run = (args: ReadonlyArray<string>, cwd: string): Promise<number> => runWith({}, args, cwd)

const result = (): GapsResult => JSON.parse(stdout) as GapsResult

/** Every file under a directory with its content, so a test can prove that none changed. */
const filesUnder = (dir: string): ReadonlyArray<[string, string]> => {
  const out: Array<[string, string]> = []
  const visit = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name)
      if (entry.isDirectory()) visit(path)
      else out.push([relative(dir, path), readFileSync(path, 'utf8')])
    }
  }
  visit(dir)
  return out.sort(([a], [b]) => a.localeCompare(b))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo gaps on a brief', () => {
  it('with a replayed Critic answer of one gap, --json gives one pending proposal numbered after the ones the brief already has', async () => {
    const pkg = makePackage()
    let brief = makeAgreedBrief(pkg)

    // An older proposal that was passed over, so the new one is numbered 2.
    brief = {
      ...brief,
      proposals: [
        { n: 1, sentence: 'An older gap', kind: 'other', feature: 'Shopping cart', why: 'Old', status: 'passed-over' }
      ]
    }
    saveBrief(pkg, brief)
    writeReplay([criticWithOneGap, judgeKeepsAll(1)])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.scope).toBe('brief')
    expect(out.brief).toBe(brief.id)
    expect(out.saved).toBe(true)
    expect(out.report).toBe(`krudo/briefs/${brief.id}.json`)
    expect(out.proposals).toHaveLength(1)
    expect(out.proposals[0]!.sentence).toContain('stock allows')
    expect(out.proposals[0]!.n).toBe(2)
    expect(out.proposals[0]!.status).toBe('pending')
    expect(out.proposals[0]!.newFeature).toBeUndefined()
    expect(out.next).toBe(
      `Settle them in one batch with \`krudo brief agree ${brief.id} proposals\` (bare \`proposals\` closes every gap: 2), then run \`krudo brief generate ${brief.id}\` again.`
    )

    // The brief moved to gap-check and holds the proposal.
    const saved = readBrief(pkg, brief.id)!
    expect(saved.state).toBe('gap-check')
    expect((saved.proposals as GapsResult['proposals']).map((p) => [p.n, p.status])).toEqual([
      [1, 'passed-over'],
      [2, 'pending']
    ])
  })

  it('the Critic is given every requirement of the brief, agreed or not', async () => {
    const pkg = makePackage()
    const brief = makeBrief(pkg, 'requirements', false)
    const { deps, given } = recording()
    writeReplay([criticWithOneGap])

    await runWith(deps, [brief.id, '--json'], pkg)

    expect(given().requirements).toEqual([
      { n: 1, name: 'A shopper can add an item', placement: { feature: 'Shopping cart', existing: false, reason: 'r' } }
    ])
  })

  it('a disguised unit test in the answer is in notes', async () => {
    const pkg = makePackage()
    const brief = makeAgreedBrief(pkg)
    writeReplay([criticWithUnitTest, judgeKeepsAll(1)])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.notes.length).toBeGreaterThan(0)
    expect(out.notes.join(' ')).toContain('1')
  })

  it('a brief with pending proposals lists them and calls no model', async () => {
    const pkg = makePackage()
    let brief = makeAgreedBrief(pkg)
    brief = {
      ...brief,
      state: 'gap-check',
      proposals: [
        { n: 1, sentence: 'An open gap', kind: 'other', feature: 'Shopping cart', why: 'Open', status: 'pending' }
      ]
    }
    saveBrief(pkg, brief)
    // An empty replay: any model call would fail the test.
    writeReplay([])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.saved).toBe(true)
    expect(out.proposals).toHaveLength(1)
    expect(out.proposals[0]!.sentence).toBe('An open gap')
    expect(out.next).toBe(
      `Settle them in one batch with \`krudo brief agree ${brief.id} proposals\` (bare \`proposals\` closes every gap: 1), then run \`krudo brief generate ${brief.id}\` again.`
    )
    // Nothing was added to the brief.
    const saved = readBrief(pkg, brief.id)!
    expect(saved.proposals as GapsResult['proposals']).toHaveLength(1)
  })

  it('--again runs the Critic despite pending proposals, and a word-for-word repeat is dropped without the judge', async () => {
    const pkg = makePackage()
    let brief = makeAgreedBrief(pkg)
    brief = {
      ...brief,
      state: 'gap-check',
      proposals: [
        {
          n: 1,
          sentence: 'A shopper cannot add more items than the stock allows',
          kind: 'limit-reached',
          feature: 'Shopping cart',
          why: 'Stock limit',
          status: 'pending'
        }
      ]
    }
    saveBrief(pkg, brief)
    // The Critic re-proposes the same sentence; the exact-match net drops it
    // and the judge is never called.
    writeReplay([criticWithOneGap])

    const exit = await run([brief.id, '--json', '--again'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.proposals).toHaveLength(0)
    expect(out.saved).toBe(true)
    expect(out.next).toBe(`No gaps found. Run \`krudo brief generate ${brief.id}\` to proceed.`)
  })

  it('a reworded restatement the Judge names a duplicate is dropped, with the reason in notes', async () => {
    const pkg = makePackage()
    let brief = makeAgreedBrief(pkg)
    brief = {
      ...brief,
      proposals: [
        {
          n: 1,
          sentence: 'An older gap about stock',
          kind: 'limit-reached',
          feature: 'Shopping cart',
          why: 'Old',
          status: 'agreed'
        }
      ]
    }
    saveBrief(pkg, brief)
    // The Critic rewords the agreed proposal; the Judge says it duplicates it.
    writeReplay([
      {
        ...criticWithOneGap,
        missingClaims: [
          {
            ...criticWithOneGap.missingClaims[0]!,
            sentence: 'The shopper cannot add more items than the stock permits'
          }
        ]
      },
      { verdicts: [{ n: 1, duplicate: 'yes', matchedTo: 'proposal 1', reason: 'the same stock limit' }] }
    ])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.proposals).toHaveLength(0)
    expect(out.notes.join(' ')).toContain('Duplicate dropped')
    expect(out.notes.join(' ')).toContain('proposal 1')
    expect(out.next).toBe(`No gaps found. Run \`krudo brief generate ${brief.id}\` to proceed.`)
    // The brief gained no proposal.
    const saved = readBrief(pkg, brief.id)!
    expect(saved.proposals as GapsResult['proposals']).toHaveLength(1)
  })

  it('a gap with newFeature is saved with the flag and shown as [new feature]', async () => {
    const pkg = makePackage()
    const brief = makeAgreedBrief(pkg)
    writeReplay([criticWithNewFeature, judgeKeepsAll(1)])

    const exit = await run([brief.id], pkg)
    expect(exit).toBe(0)
    expect(stdout).toContain('  1. [other] A shopper can keep a product for another day')
    expect(stdout).toContain('Feature: Wishlist [new feature]')
    const saved = (readBrief(pkg, brief.id)!.proposals as GapsResult['proposals'])[0]!
    expect(saved.newFeature).toBe(true)
    expect(saved).toEqual({ ...saved, newFeature: true })

    const other = makeBrief(pkg, 'agreed', true)
    writeReplay([criticWithNewFeature, judgeKeepsAll(1)])
    await run([other.id, '--json'], pkg)
    expect(result().proposals[0]!.newFeature).toBe(true)
  })

  it('a brief whose requirements are not agreed lists its gaps, saves nothing, changes no file and names krudo brief', async () => {
    const pkg = makePackage()
    const brief = makeBrief(pkg, 'requirements', false)
    const { deps, given } = recording()
    const notSaved = `Nothing was saved: the requirements of brief ${brief.id} are not agreed yet. Agreeing them is the user's command: krudo brief agree ${brief.id} requirements.`
    const takeUp = 'To take one up: krudo brief "A shopper cannot add more items than the stock allows"'
    writeReplay([criticWithOneGap])
    const before = filesUnder(pkg)

    const exit = await runWith(deps, [brief.id], pkg)
    expect(exit).toBe(0)

    // The Critic read the requirement although it is not agreed.
    expect(given().requirements).toHaveLength(1)
    expect(stdout.split('\n')[1]).toBe(`Brief ${brief.id}: 1 gap found.`)
    expect(stdout).toContain('  1. [limit-reached] A shopper cannot add more items than the stock allows')
    expect(stdout.trimEnd().split('\n').slice(-2)).toEqual([notSaved, takeUp])

    expect(filesUnder(pkg)).toEqual(before)
    expect(readBrief(pkg, brief.id)!.state).toBe('requirements')

    writeReplay([criticWithOneGap])
    await runWith(deps, [brief.id, '--json'], pkg)
    const out = result()
    expect(out.scope).toBe('brief')
    expect(out.brief).toBe(brief.id)
    expect(out.saved).toBe(false)
    expect(out.report).toBe('')
    expect(out.proposals.map((p) => [p.n, p.status])).toEqual([[1, 'pending']])
    expect(out.next).toBe(`${notSaved} ${takeUp}`)
  })

  it('a positional that names no brief and no feature fails with one line that says how the two are recognised', async () => {
    const pkg = makePackage()
    writeReplay([criticWithOneGap])

    const exit = await run(['b_nonexistent00'], pkg)
    expect(exit).toBe(1)
    expect(stdout).toBe('')
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('krudo: no brief or feature named "b_nonexistent00"')
    expect(stderr).toContain('krudo brief')
    expect(stderr).toContain('krudo claim list')
  })

  it('no claim file changes', async () => {
    const pkg = makePackage()
    const brief = makeAgreedBrief(pkg)
    writeReplay([criticWithOneGap, judgeKeepsAll(1)])

    // Record krudo/ files before.
    const krudoDir = join(pkg, 'krudo')
    const before = existsSync(krudoDir) ? new Set(readdirSync(krudoDir)) : new Set<string>()

    await run([brief.id, '--json'], pkg)

    // The only new files in krudo/ should be the brief file (not a claim file).
    const after = new Set(readdirSync(krudoDir))
    const newFiles = [...after].filter((f) => !before.has(f))
    // No .ts files were created (only briefs/*.json).
    const newTsFiles = newFiles.filter((f) => f.endsWith('.ts'))
    expect(newTsFiles).toHaveLength(0)
  })
})

describe('krudo gaps on a feature', () => {
  const takeUp = 'To take one up: krudo brief "A shopper cannot add more items than the stock allows"'

  it.each(['Shopping cart', 'SHOPPING CART', 'CART-F.shopping-cart', 'cart-f.shopping-cart'])(
    '"%s" judges the claims of that feature only and saves nothing',
    async (target) => {
      const { dir, claims } = await makeCartPackage()
      const { deps, given } = recording(claims)
      writeReplay([criticWithOneGap])
      const before = filesUnder(dir)

      const exit = await runWith(deps, [target], dir)
      expect(exit).toBe(0)

      // Only the two claims of the cart; the whole dictionary is still given.
      expect(given().requirements).toEqual([
        asClaim(1, addToCart.name, 'Shopping cart'),
        asClaim(2, cannotAddOutOfStock.name, 'Shopping cart')
      ])
      expect(given().dictionary.features.map((f) => f.name)).toEqual(['Shopping cart', 'Stock'])
      expect(stdout.split('\n')[1]).toBe('Feature Shopping cart: 1 gap found.')
      expect(stdout.trimEnd().split('\n').slice(-2)).toEqual([
        'Nothing was saved: there is no brief to save to.',
        takeUp
      ])
      expect(filesUnder(dir)).toEqual(before)

      writeReplay([criticWithOneGap])
      await runWith(deps, [target, '--json'], dir)
      const out = result()
      expect(out.scope).toBe('feature')
      expect(out.brief).toBe('')
      expect(out.saved).toBe(false)
      expect(out.report).toBe('')
      expect(out.proposals.map((p) => p.n)).toEqual([1])
      expect(out.next).toBe(`Nothing was saved: there is no brief to save to. ${takeUp}`)
    }
  )

  it('a name that two features share is refused with their codes', async () => {
    const shopSettings = feature('Settings', domain('Settings', system('Shop')), { code: 'SHOP-F.settings' })
    const adminSettings = feature('Settings', domain('Settings', system('Admin')), { code: 'ADMIN-F.settings' })
    const { dir, claims } = await makePackageWithClaims({
      'shop.feature.ts': {
        ShopSettings: shopSettings,
        changePassword: requirement('I can change my password', shopSettings)
      },
      'admin.feature.ts': {
        AdminSettings: adminSettings,
        changeEmail: requirement('I can change my email', adminSettings)
      }
    })
    const { deps } = recording(claims)
    writeReplay([criticWithOneGap])

    const exit = await runWith(deps, ['settings'], dir)
    expect(exit).toBe(1)
    expect(stdout).toBe('')
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('"settings" names 2 features')
    expect(stderr).toContain('SHOP-F.settings')
    expect(stderr).toContain('ADMIN-F.settings')
  })
})

describe('krudo gaps on the whole product', () => {
  const takeUp = 'To take one up: krudo brief "A shopper cannot add more items than the stock allows"'

  it('with no argument, every claim is passed to the Critic as a requirement and nothing is saved', async () => {
    const { dir, claims } = await makeCartPackage()
    const { deps, given, prompt } = recording(claims)
    writeReplay([criticWithOneGap])
    const before = filesUnder(dir)

    const exit = await runWith(deps, [], dir)
    expect(exit).toBe(0)

    // The Critic is told the requirements in scope with their numbers, since
    // its gate checks the numbers it answers.
    expect(prompt()).toContain(
      [
        '<!-- DATA: requirements in scope -->',
        `1. ${addToCart.name} (feature: Shopping cart, a feature the product has)`,
        `2. ${cannotAddOutOfStock.name} (feature: Shopping cart, a feature the product has)`,
        `3. ${seeStock.name} (feature: Stock, a feature the product has)`,
        '<!-- /DATA -->'
      ].join('\n')
    )
    expect(prompt()).toContain('<!-- DATA: boundaries -->')
    expect(given().requirements).toEqual([
      asClaim(1, addToCart.name, 'Shopping cart'),
      asClaim(2, cannotAddOutOfStock.name, 'Shopping cart'),
      asClaim(3, seeStock.name, 'Stock')
    ])
    expect(stdout.split('\n')[1]).toBe('Product: 1 gap found.')
    expect(stdout.trimEnd().split('\n').slice(-2)).toEqual(['Nothing was saved: there is no brief to save to.', takeUp])
    expect(filesUnder(dir)).toEqual(before)

    writeReplay([criticWithOneGap])
    await runWith(deps, ['--json'], dir)
    const out = result()
    expect(out.scope).toBe('product')
    expect(out.brief).toBe('')
    expect(out.saved).toBe(false)
    expect(out.report).toBe('')
    expect(out.proposals.map((p) => p.n)).toEqual([1])
    expect(out.next).toBe(`Nothing was saved: there is no brief to save to. ${takeUp}`)
  })

  it('a product with no claim yet can be told about a feature it does not have', async () => {
    const pkg = makePackage()
    const { deps, given } = recording()
    writeReplay([criticWithNewFeature])

    const exit = await runWith(deps, [], pkg)
    expect(exit).toBe(0)

    expect(given().requirements).toEqual([])
    expect(given().dictionary.features).toEqual([])
    expect(stdout).toContain('  1. [other] A shopper can keep a product for another day')
    expect(stdout).toContain('Feature: Wishlist [new feature]')
  })

  it('with no gap and nothing to save to, the text ends with No gaps found. and next is krudo done', async () => {
    const pkg = makePackage()
    writeReplay([criticWithNoGap])

    const exit = await run([], pkg)
    expect(exit).toBe(0)
    expect(stdout.trimEnd().split('\n')).toEqual(['', 'Product: 0 gaps found.', '', 'No gaps found.'])

    writeReplay([criticWithNoGap])
    await run(['--json'], pkg)
    expect(result().next).toBe('krudo done')
  })
})
