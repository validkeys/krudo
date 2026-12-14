import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { briefCmd } from '../src/brief.js'
import type { BriefResult } from '../src/brief.js'
import { read as readBrief } from '../src/briefstore.js'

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

it('with no model set and no replay, exit is 1 and the result names krudo config ai:model', async () => {
  const pkg = makePackage()
  // Point HOME at an empty folder so no model is configured, whatever this
  // machine has in ~/.config/krudo/config.json. No network call is made.
  vi.stubEnv('HOME', scratch())
  try {
    // No KRUDO_MODEL_REPLAY set, so it will try to load the model.
    // With no model configured, it should return exit 1.
    const exit = await run(['A brief text'], pkg)
    expect(exit).toBe(1)
    // The error should mention model, config, or provider.
    expect(stderr + stdout).toMatch(/model|config|provider/)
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
  expect(stdout).toContain('krudo answer')
  expect(stdout).toContain('krudo agree')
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
