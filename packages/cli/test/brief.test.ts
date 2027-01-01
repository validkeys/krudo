import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { briefCmd } from '../src/brief.js'
import type { BriefResult } from '../src/brief.js'
import { read as readBrief, briefsDir } from '../src/briefstore.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'krudo-brief-'))
  dirs.push(dir)
  return dir
}

/** Creates a package with a package.json. */
const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  return dir
}

/**
 * A package with one real feature file. It is made under the test folder, not
 * in the system temp folder, so the file's imports resolve as the fixture's do.
 * It is removed after the test with the other scratch folders.
 */
const makePackageWithCart = (): string => {
  const dir = mkdtempSync(join(import.meta.dirname, '.brief-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(
    join(dir, 'krudo', 'cart.feature.ts'),
    `import { Effect } from 'effect'
import { executor, feature, requirement } from '@krudo/core'
class Api { static key = 'Api'; static _tag = 'Api' }
const api = Api as any
export const Cart = feature('Shopping cart')
export const addToCart = requirement('I can add a product to my cart', Cart).pipe(
  executor(api, {
    act: Effect.succeed(1),
    observe: () => Effect.void
  })
)
`
  )
  return dir
}

// ---------------------------------------------------------------------------
// Capture helpers
// ---------------------------------------------------------------------------
// Replay helpers
// ---------------------------------------------------------------------------

/** A well-formed AnalystOutput for the replay. */
const goodAnalystOutput = {
  requirements: [
    {
      name: 'A shopper can remove an item from the cart',
      outcome: 'The item is no longer in the cart',
      givens: ['a signed-in shopper', 'an item in the cart'],
      placement: {
        feature: 'Shopping cart',
        existing: false,
        reason: 'This feature does not yet exist'
      },
      behaviour: 'new',
      covers: []
    }
  ],
  openQuestions: [
    { id: 'q1', text: 'Should signed-out shoppers be able to remove items?', why: 'The brief does not say' }
  ],
  overlapping: []
}

/** Writes a replay file and sets KRUDO_MODEL_REPLAY. Returns the replay file path. */
const writeReplay = (dir: string, answers: Array<unknown>): string => {
  const replayFile = join(dir, 'replay.json')
  writeFileSync(replayFile, JSON.stringify({ answers }))
  process.env['KRUDO_MODEL_REPLAY'] = replayFile
  return replayFile
}

/** An Analyst answer that places its requirement in the feature the package already has, and names its claim. */
const placedInExistingCart = {
  ...goodAnalystOutput,
  requirements: [
    {
      ...goodAnalystOutput.requirements[0]!,
      covers: ['shopping-cart.i-can-add-a-product-to-my-cart'],
      placement: { feature: 'Shopping cart', existing: true, reason: 'The product already has a shopping cart' }
    }
  ],
  openQuestions: []
}

/** An Analyst answer with no requirement and no question. */
const emptyAnalystOutput = { requirements: [], openQuestions: [], overlapping: [] }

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

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  return briefCmd.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it('--json with a brief argument exits 0 and prints the id, state, one requirement, questions and report path', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item', '--json'], pkg)
  expect(exit).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  expect(result.brief).toMatch(/^b_[0-9a-f]{12}$/)
  expect(result.state).toBe('requirements')
  expect(result.requirements).toHaveLength(1)
  expect(result.requirements[0]?.name).toBe('A shopper can remove an item from the cart')
  expect(result.requirements[0]?.placement.feature).toBe('Shopping cart')
  expect(result.requirements[0]?.behaviour).toBe('new')
  expect(result.openQuestions).toHaveLength(1)
  expect(result.report).toMatch(/krudo\/briefs\/b_/)
})

it('the brief records the host: the running one when the command runs inside it, else the first the project names', async () => {
  // The project's own files name opencode (what init wrote there).
  const pkg = makePackage()
  writeFileSync(join(pkg, 'opencode.json'), '{}\n')
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  await run(['A brief', '--json'], pkg)
  let brief = readBrief(pkg, (JSON.parse(stdout) as BriefResult).brief)
  expect(brief?.agentHost).toBe('opencode')

  // Running inside Claude Code wins over the files: the card is about the host
  // that did the work.
  const pkg2 = makePackage()
  writeFileSync(join(pkg2, 'opencode.json'), '{}\n')
  writeFileSync(join(pkg2, '.mcp.json'), '{}\n')
  writeReplay(scratch(), [goodAnalystOutput])
  const saved = process.env['CLAUDECODE']
  process.env['CLAUDECODE'] = '1'
  try {
    await run(['A brief', '--json'], pkg2)
    brief = readBrief(pkg2, (JSON.parse(stdout) as BriefResult).brief)
    expect(brief?.agentHost).toBe('claude-code')
  } finally {
    if (saved === undefined) delete process.env['CLAUDECODE']
    else process.env['CLAUDECODE'] = saved
  }
})

it('the brief file exists and holds the text that was sent', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item', '--json'], pkg)
  expect(exit).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  const brief = readBrief(pkg, result.brief)
  expect(brief).toBeDefined()
  expect(brief?.text).toBe('Let a shopper remove an item')
})

it('when the replay answer fails the gate and nothing follows, exit is 1 and reasons are in the result', async () => {
  const pkg = makePackage()
  const replay = scratch()
  // A bad output: empty requirement name should trigger the gate.
  const badOutput = {
    requirements: [
      {
        name: '',
        outcome: 'x',
        givens: [],
        placement: { feature: 'F', existing: false, reason: 'r' },
        behaviour: 'new',
        covers: []
      }
    ],
    openQuestions: [],
    overlapping: []
  }
  writeReplay(replay, [badOutput])

  const exit = await run(['A brief text', '--json'], pkg)
  // After 3 refused attempts, exit is 1 and no unsaved brief id is leaked.
  expect(exit).toBe(1)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.brief).toBe('')
  expect(result.report).toBe('')
})

it('with no model set and no replay, exit is 1 and the result names krudo setup config ai:model', async () => {
  const pkg = makePackage()
  // An empty config home so no model is configured, whatever this machine
  // has in ~/.config/krudo/config.json. No network call is made.
  vi.stubEnv('KRUDO_CONFIG_HOME', scratch())
  try {
    // No KRUDO_MODEL_REPLAY set, so it will try to load the model.
    // With no model configured, it should return exit 1.
    const exit = await run(['A brief text'], pkg)
    expect(exit).toBe(1)
    expect(stderr + stdout).toMatch(/krudo setup config ai:model/)
  } finally {
    vi.unstubAllEnvs()
  }
})

/**
 * A repository with a workspace file and two packages. With `withKrudo`, each
 * package has a krudo folder that uses krudo; without it, nothing in it does.
 */
const makeRepository = (withKrudo: boolean): { root: string; a: string; b: string } => {
  const root = scratch()
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', type: 'module' }))
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  const packages = ['a', 'b'].map((name) => {
    const pkg = join(root, 'packages', name)
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: `@test/${name}`, type: 'module' }))
    if (withKrudo) {
      mkdirSync(join(pkg, 'krudo'), { recursive: true })
      writeFileSync(join(pkg, 'krudo', 'index.ts'), 'export {}\n')
    }
    return pkg
  })
  return { root, a: packages[0]!, b: packages[1]! }
}

it('an error is printed once, on stderr, and nothing goes to stdout in text mode', async () => {
  const { root } = makeRepository(true)

  const exit = await run(['A brief text'], root)
  expect(exit).toBe(1)
  expect(stdout).toBe('')
  expect(stderr.trim().split('\n')).toHaveLength(1)
  expect(stderr).toContain('several packages use krudo: packages/a, packages/b')
})

it('an Analyst answer that places a requirement in a feature the product already has is accepted', async () => {
  const pkg = makePackageWithCart()
  const replay = scratch()
  writeReplay(replay, [placedInExistingCart])

  // --root names the package itself: without it krudo would look upward from
  // the test folder, into this repository.
  const exit = await run(['A brief', '--root', pkg, '--json'], pkg)
  // The gate reads the dictionary the prompt was rendered from, so a real
  // feature and a real claim id pass it.
  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements[0]?.placement).toMatchObject({ feature: 'Shopping cart', existing: true })
})

it('the text form names krudo answer and krudo agree', async () => {
  const pkg = makePackage()
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['A brief'], pkg)
  expect(exit).toBe(0)
  expect(stdout).toContain('krudo brief answer')
  expect(stdout).toContain('krudo brief agree')
})

it('--file=<path> gives the same result as the positional', async () => {
  const pkg = makePackage()
  const replay = scratch()
  const briefFile = join(replay, 'brief.txt')
  writeFileSync(briefFile, 'Let a shopper remove an item')
  writeReplay(replay, [goodAnalystOutput, goodAnalystOutput])

  // First with positional.
  const exit1 = await run(['Let a shopper remove an item', '--json'], pkg)
  expect(exit1).toBe(0)
  const result1 = JSON.parse(stdout) as BriefResult

  // Second with --file.
  const exit2 = await run([`--file=${briefFile}`, '--json'], pkg)
  expect(exit2).toBe(0)
  const result2 = JSON.parse(stdout) as BriefResult

  // Both should have the same requirement count.
  expect(result1.requirements.length).toBe(result2.requirements.length)
})

it('from the root of a repository where nothing uses krudo, the brief is opened at the root', async () => {
  const { root, a } = makeRepository(false)
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item', '--json'], root)
  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.report).toBe(`krudo/briefs/${result.brief}.json`)
  expect(readBrief(root, result.brief)).toBeDefined()
  expect(existsSync(join(a, 'krudo', 'briefs'))).toBe(false)
})

it('from the root of a repository where two packages use krudo, the brief is refused until one is named', async () => {
  const { root, a } = makeRepository(true)
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const refused = await run(['Let a shopper remove an item', '--json'], root)
  expect(refused, stderr + stdout).toBe(1)
  expect(stderr).toContain(
    'several packages use krudo: packages/a, packages/b. krudo keeps one folder, krudo/, at the root of the repository; run from inside one of them to work there'
  )
  expect(existsSync(join(root, 'krudo'))).toBe(false)

  const exit = await run(['Let a shopper remove an item', 'packages/a', '--json'], root)
  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.report).toBe(`krudo/briefs/${result.brief}.json`)
  expect(readBrief(a, result.brief)).toBeDefined()
  expect(existsSync(join(root, 'krudo'))).toBe(false)
})

// ---------------------------------------------------------------------------
// The decision before the Analyst
// ---------------------------------------------------------------------------

it('enough: the Analyst runs as before and no file was read', async () => {
  const pkg = makePackage()
  writeDecisions([{ verdict: 'enough' }])
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toHaveLength(1)
  expect(result.openQuestions).toHaveLength(1)
  expect(result.filesRead).toEqual([])
  expect(stdout).not.toContain('Read for this brief')
})

it('read then enough: the files the decision named are read, and named in the result and the text', async () => {
  const pkg = makePackage()
  mkdirSync(join(pkg, 'src'), { recursive: true })
  writeFileSync(join(pkg, 'src', 'cart.ts'), 'export const addToCart = 1\n')
  // Two runs, each weighing the brief once as `read` and once more as `enough`.
  writeDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'enough' },
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'enough' }
  ])
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput, goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item'], pkg)
  expect(exit, stderr + stdout).toBe(0)
  expect(stdout).toContain('Read for this brief: src/cart.ts')

  const again = await run(['A brief', '--json'], pkg)
  expect(again, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toHaveLength(1)
  expect(result.filesRead).toEqual(['src/cart.ts'])
})

it('read twice is ask: no requirement is kept, and the Analyst’s questions are saved', async () => {
  const pkg = makePackage()
  mkdirSync(join(pkg, 'src'), { recursive: true })
  writeFileSync(join(pkg, 'src', 'cart.ts'), 'export const addToCart = 1\n')
  writeDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'read', files: ['src/cart.ts'] }
  ])
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toEqual([])
  expect(result.filesRead).toEqual(['src/cart.ts'])
  expect(result.openQuestions.map((q) => q.text)).toEqual([goodAnalystOutput.openQuestions[0]!.text])
  expect(readBrief(pkg, result.brief)?.requirements).toEqual([])
})

it('ask: no requirement is kept though the Analyst’s answer has some, its questions are the Analyst’s, and the text says what krudo needs', async () => {
  const pkg = makePackage()
  writeDecisions([{ verdict: 'ask', missing: ['Who may remove items?'] }])
  const replay = scratch()
  writeReplay(replay, [goodAnalystOutput])

  const exit = await run(['Let a shopper remove an item'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  expect(
    stdout.startsWith(
      `\nkrudo cannot write requirements yet. It needs to know:\n  q1: ${goodAnalystOutput.openQuestions[0]!.text}\n`
    )
  ).toBe(true)
  expect(stdout).toContain('krudo brief answer')
  expect(stdout).not.toContain('krudo brief agree')
  const id = stdout.match(/Brief (b_[0-9a-f]{12}) opened/)?.[1]
  expect(id).toBeDefined()
  expect(readBrief(pkg, id ?? '')?.requirements).toEqual([])
})

it('ask: when the Analyst asks nothing, the questions are the decider’s missing, else the one question that always applies', async () => {
  const withMissing = makePackage()
  writeDecisions([{ verdict: 'ask', missing: ['Who may remove items?', 'What happens to a saved cart?'] }])
  const first = scratch()
  writeReplay(first, [emptyAnalystOutput])
  const exit = await run(['A brief', '--json'], withMissing)
  expect(exit, stderr + stdout).toBe(0)
  expect((JSON.parse(stdout) as BriefResult).openQuestions.map((q) => `${q.id}: ${q.text}`)).toEqual([
    'q1: Who may remove items?',
    'q2: What happens to a saved cart?'
  ])

  const withNothing = makePackage()
  writeDecisions([
    { verdict: 'read', files: ['src/nowhere.ts'] },
    { verdict: 'read', files: ['src/nowhere.ts'] }
  ])
  const second = scratch()
  writeReplay(second, [emptyAnalystOutput])
  const again = await run(['A brief'], withNothing)
  expect(again, stderr + stdout).toBe(0)
  expect(stdout).toContain(
    'krudo cannot write requirements yet. It needs to know:\n  q1: What would you like this work to achieve?'
  )
})

// ---------------------------------------------------------------------------
// The --kind flag
// ---------------------------------------------------------------------------

it('--kind refactor opens the brief agreed with no requirements and no model call', async () => {
  // No KRUDO_MODEL_REPLAY is set on purpose: any model call below this line
  // would fail the test, so passing proves the refactor path never calls one.
  const pkg = makePackage()

  const exit = await run(['Rename the cart helper', '--kind', 'refactor', '--json'], pkg)
  expect(exit, stderr + stdout).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  expect(result.brief).toMatch(/^b_[0-9a-f]{12}$/)
  expect(result.state).toBe('agreed')
  expect(result.requirements).toEqual([])
  expect(result.openQuestions).toEqual([])
  expect(result.overlapping).toEqual([])
  expect(result.filesRead).toEqual([])
  expect(result.ruleOverrides).toEqual([])
  expect(result.report).toBe(`krudo/briefs/${result.brief}.json`)

  const brief = readBrief(pkg, result.brief)
  expect(brief?.kind).toBe('refactor')
  expect(brief?.state).toBe('agreed')
  expect(brief?.requirements).toEqual([])
})

it('--kind rules is refused with the setup-rules diagnostic and no brief is saved', async () => {
  const pkg = makePackage()

  const exit = await run(['A brief', '--kind', 'rules', '--json'], pkg)
  expect(exit, stderr + stdout).toBe(1)
  expect(stderr).toContain('krudo: rules briefs come only from krudo setup ai setup-rules')
  expect(existsSync(briefsDir(pkg))).toBe(false)
})

it('--kind banana is a usage error naming the flag', async () => {
  const pkg = makePackage()

  const exit = await run(['A brief', '--kind', 'banana', '--json'], pkg)
  expect(exit, stderr + stdout).toBe(2)
  expect(stderr).toContain('unknown --kind "banana"')
})

// ---------------------------------------------------------------------------
// The Verifier's questions
// ---------------------------------------------------------------------------

/**
 * An Analyst answer whose two requirements both say they overlap with the
 * cart's one claim, so the Verifier is asked about the feature.
 */
const twoCoveringRequirements = {
  requirements: [
    {
      name: 'A shopper can remove an item from the cart',
      outcome: 'The item is no longer in the cart',
      givens: [],
      placement: { feature: 'Shopping cart', existing: true, reason: 'The product already has a shopping cart' },
      behaviour: 'new',
      covers: ['shopping-cart.i-can-add-a-product-to-my-cart']
    },
    {
      name: 'A guest can remove an item from the cart',
      outcome: 'The item is no longer in the cart for anyone',
      givens: [],
      placement: { feature: 'Shopping cart', existing: true, reason: 'The product already has a shopping cart' },
      behaviour: 'new',
      covers: ['shopping-cart.i-can-add-a-product-to-my-cart']
    }
  ],
  openQuestions: [],
  overlapping: []
}

it('two Verifier findings that share a verdict and reason ask once, naming both requirements', async () => {
  const pkg = makePackageWithCart()
  const replay = scratch()
  // The first answer is the Analyst's; the second is the Verifier's, with two
  // findings that say the same thing about two different requirements.
  writeReplay(replay, [
    twoCoveringRequirements,
    {
      findings: [
        {
          requirementName: 'A shopper can remove an item from the cart',
          verdict: 'partial',
          matchingClaims: ['shopping-cart.i-can-add-a-product-to-my-cart'],
          reason: 'The existing claim only adds an item; removal is not covered.'
        },
        {
          requirementName: 'A guest can remove an item from the cart',
          verdict: 'partial',
          matchingClaims: ['shopping-cart.i-can-add-a-product-to-my-cart'],
          reason: 'The existing claim only adds an item; removal is not covered.'
        }
      ]
    }
  ])

  const exit = await run(['A brief', '--root', pkg, '--json'], pkg)
  expect(exit, stderr + stdout).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  // The requirements are held back until the question is answered.
  expect(result.requirements).toEqual([])
  expect(result.openQuestions).toHaveLength(1)
  expect(result.openQuestions[0]!.id).toBe('v1')
  expect(result.openQuestions[0]!.text).toContain('Part of this may already exist')
  // The why names every requirement the one concern covers.
  expect(result.openQuestions[0]!.why).toContain('"A shopper can remove an item from the cart"')
  expect(result.openQuestions[0]!.why).toContain('"A guest can remove an item from the cart"')
  expect(result.openQuestions[0]!.why).toContain('feature "Shopping cart"')
})

it('two Verifier findings with different reasons ask twice, and the covered options stay', async () => {
  const pkg = makePackageWithCart()
  const replay = scratch()
  writeReplay(replay, [
    twoCoveringRequirements,
    {
      findings: [
        {
          requirementName: 'A shopper can remove an item from the cart',
          verdict: 'covered',
          matchingClaims: ['shopping-cart.i-can-add-a-product-to-my-cart'],
          reason: 'The claim checks the same outcome.'
        },
        {
          requirementName: 'A guest can remove an item from the cart',
          verdict: 'covered',
          matchingClaims: ['shopping-cart.i-can-add-a-product-to-my-cart'],
          reason: 'A different wording of the same outcome.'
        }
      ]
    }
  ])

  const exit = await run(['A brief', '--root', pkg, '--json'], pkg)
  expect(exit, stderr + stdout).toBe(0)

  const result = JSON.parse(stdout) as BriefResult
  expect(result.openQuestions).toHaveLength(2)
  expect(result.openQuestions.map((q) => q.id)).toEqual(['v1', 'v2'])
  // BriefResult types openQuestions narrowly; the JSON carries the covered
  // options and the recommendation, so read them through the fuller shape.
  const questions = result.openQuestions as ReadonlyArray<{
    id: string
    options?: ReadonlyArray<{ label: string }>
    recommended?: string
  }>
  for (const question of questions) {
    expect(question.options?.map((o) => o.label)).toEqual([
      'Yes, that covers it',
      'No, I need something different'
    ])
    expect(question.recommended).toBe('Yes, that covers it')
  }
})

// ---------------------------------------------------------------------------
// Lifecycle forms — archive, unarchive, delete
// ---------------------------------------------------------------------------

describe('krudo brief <id> archive | unarchive | delete', () => {
  const runBriefMain = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    let _out = ''
    let _err = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      _out += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      _err += String(t)
      return true
    })
    const exit = await briefCmd.main([...args], cwd)
    vi.restoreAllMocks()
    return exit
  }

  /** Opens a plain brief with no model call: state agreed, one requirement. */
  const openAgreedBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'Remove an item', new Date())
    brief = {
      ...brief,
      state: 'agreed' as const,
      requirements: [
        {
          n: 1,
          name: 'R',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ]
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('archive flags the brief, briefs hides it, and unarchive brings it back', async () => {
    const pkg = makePackage()
    const briefId = await openAgreedBrief(pkg)

    expect(await runBriefMain([briefId, 'archive'], pkg)).toBe(0)
    let brief = readBrief(pkg, briefId)
    expect(brief!.archived).toBe(true)

    // briefs hides archived briefs unless --all.
    const { makeBriefs } = await import('../src/briefs.js')
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      out += String(t)
      return true
    })
    const briefs = makeBriefs()
    await briefs.cmd.main(['--json'], pkg)
    expect((JSON.parse(out) as { briefs: Array<{ id: string }> }).briefs).toHaveLength(0)
    out = ''
    await briefs.cmd.main(['--all', '--json'], pkg)
    const all = JSON.parse(out) as { briefs: Array<{ id: string; archived: boolean; next: string }> }
    expect(all.briefs).toHaveLength(1)
    expect(all.briefs[0]!.archived).toBe(true)
    expect(all.briefs[0]!.next).toBe('— archived')
    vi.restoreAllMocks()

    expect(await runBriefMain([briefId, 'unarchive'], pkg)).toBe(0)
    brief = readBrief(pkg, briefId)
    expect(brief!.archived).toBe(false)
  })

  it('delete removes the brief file, and refuses for a frozen brief without --force', async () => {
    const pkg = makePackage()
    const briefId = await openAgreedBrief(pkg)

    expect(await runBriefMain([briefId, 'delete'], pkg)).toBe(0)
    expect(existsSync(join(pkg, 'krudo', 'briefs', `${briefId}.json`))).toBe(false)
    expect(readBrief(pkg, briefId)).toBeUndefined()
  })

  it('a frozen brief is refused without --force and deleted with it', async () => {
    const pkg = makePackage()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'Frozen work', new Date())
    brief = { ...brief, state: 'frozen' as const }
    saveBrief(pkg, brief)

    expect(await runBriefMain([brief.id, 'delete'], pkg)).toBe(1)
    expect(existsSync(join(pkg, 'krudo', 'briefs', `${brief.id}.json`))).toBe(true)

    expect(await runBriefMain([brief.id, 'delete', '--force'], pkg)).toBe(0)
    expect(existsSync(join(pkg, 'krudo', 'briefs', `${brief.id}.json`))).toBe(false)
  })

  it('krudo agrees nothing on an archived brief', async () => {
    const pkg = makePackage()
    const briefId = await openAgreedBrief(pkg)
    expect(await runBriefMain([briefId, 'archive'], pkg)).toBe(0)

    const { agree } = await import('../src/agree.js')
    let _err = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      _err += String(t)
      return true
    })
    const exit = await agree.main([briefId, 'requirements'], pkg)
    vi.restoreAllMocks()
    expect(exit).toBe(1)
    expect(_err).toContain('archived')
    expect(_err).toContain(`krudo brief ${briefId} unarchive`)
  })
})
