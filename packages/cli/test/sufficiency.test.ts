import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type * as RoleportMod from '../src/roleport.js'

// ---------------------------------------------------------------------------
// The Analyst answers from a script, so its prompts can be read: what krudo
// knows of a brief is what the prompt holds.
// ---------------------------------------------------------------------------

const port = vi.hoisted(() => ({ answers: [] as Array<unknown>, prompts: [] as Array<string> }))

vi.mock('../src/roleport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RoleportMod>()
  const { Effect } = await import('effect')
  return {
    ...actual,
    modelPort: {
      ask: (request: { prompt: string }): Effect.Effect<unknown, unknown> =>
        Effect.suspend(() => {
          port.prompts.push(request.prompt)
          const answer = port.answers.shift()
          return answer === undefined ? Effect.fail(new Error('the model is down')) : Effect.succeed(answer)
        })
    }
  }
})

import { briefCmd } from '../src/brief.js'
import type { BriefResult } from '../src/brief.js'
import { open as openBrief, read as readBrief } from '../src/briefstore.js'
import { index as indexWorkspace } from '../src/claims.js'
import { codeMap, type CodeMap } from '../src/codemap.js'
import { readWhole, weighBrief } from '../src/sufficiency.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  delete process.env['KRUDO_DECISION_REPLAY']
  delete process.env['KRUDO_MODEL_REPLAY']
  port.answers = []
  port.prompts = []
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = scratch('krudo-suff-mem-')
})

const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** A package with the given source files, each under `src/` unless its name says otherwise. */
const makePackage = (files: Record<string, string> = { 'src/cart.ts': 'export const addToCart = 1\n' }): string => {
  const dir = scratch('krudo-suff-')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

const indexOf = (pkgPath: string) =>
  Effect.runPromise(indexWorkspace({ root: pkgPath, packages: [{ name: '@test/pkg', path: pkgPath, dir: '' }] }))

/** Points KRUDO_DECISION_REPLAY at a file of decision answers, with no cursor. */
const replayDecisions = (answers: ReadonlyArray<unknown>): string => {
  const file = join(scratch('krudo-suff-replay-'), 'decisions.json')
  writeFileSync(file, JSON.stringify({ answers }), 'utf8')
  process.env['KRUDO_DECISION_REPLAY'] = file
  return file
}

/** A well-formed AnalystOutput: one requirement, and the questions given. */
const analystOutput = (
  openQuestions: ReadonlyArray<{
    id: string
    text: string
    why: string
    options?: ReadonlyArray<{ label: string; description?: string }>
    recommended?: string
  }> = []
) => ({
  requirements: [
    {
      name: 'A shopper can remove an item from the cart',
      outcome: 'The item is no longer in the cart',
      givens: ['a signed-in shopper', 'an item in the cart'],
      placement: { feature: 'Shopping cart', existing: false, reason: 'Not yet built' },
      behaviour: 'new',
      covers: []
    }
  ],
  openQuestions,
  overlapping: []
})

/** The one brief a test saved in a package. */
const savedBrief = (pkgPath: string) => {
  const [file] = readdirSync(join(pkgPath, 'krudo', 'briefs')).filter((name) => name.endsWith('.json'))
  return file === undefined ? undefined : readBrief(pkgPath, file.slice(0, -'.json'.length))
}

let stdout = ''
let stderr = ''
const runBrief = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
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
  return briefCmd.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// readWhole
// ---------------------------------------------------------------------------

const CART = 'export const addToCart = 1\n'

it('reads a file the map shows whole, under its path', () => {
  const pkg = makePackage()
  expect(readWhole(pkg, codeMap(pkg), ['src/cart.ts'])).toEqual([{ path: 'src/cart.ts', text: CART }])
  // A file named twice is read once.
  expect(readWhole(pkg, codeMap(pkg), ['src/cart.ts', 'src/cart.ts'])).toHaveLength(1)
})

it('leaves out a path that is not in the map, one that leads outside the root, and a symlink that leads outside even when a map lists it', () => {
  const outside = scratch('krudo-suff-outside-')
  writeFileSync(join(outside, 'secret.ts'), 'export const secret = 1\n')
  const pkg = makePackage({ 'src/cart.ts': CART, 'krudo/briefs/b_1.json': '{"text":"a brief"}' })
  symlinkSync(join(outside, 'secret.ts'), join(pkg, 'src', 'link.ts'))
  const map = codeMap(pkg)

  // The map shows no symlink, no file under krudo/, and nothing outside the root.
  expect(readWhole(pkg, map, ['../secret.ts', 'krudo/briefs/b_1.json', 'src/link.ts'])).toEqual([])

  // A map that lists the symlink stands in for one that went stale after it was built.
  const stale: CodeMap = {
    ...map,
    files: [...map.files, { path: 'src/link.ts', parsed: false, endpoints: [], exports: [] }]
  }
  expect(readWhole(pkg, stale, ['src/link.ts', 'src/cart.ts']).map((file) => file.path)).toEqual(['src/cart.ts'])
})

it('cuts a file at 8,000 characters, counted in characters and not in bytes, and says so on its last line', () => {
  const pkg = makePackage({ 'src/long.ts': 'a'.repeat(10_000), 'src/accents.ts': 'é'.repeat(10_000) })
  const [long, accents] = readWhole(pkg, codeMap(pkg), ['src/long.ts', 'src/accents.ts'])

  expect(long?.text.startsWith('a'.repeat(8_000))).toBe(true)
  expect(long?.text.endsWith('\n… (cut at 8,000 characters)')).toBe(true)
  expect(accents?.text.startsWith('é'.repeat(8_000))).toBe(true)
  expect(accents?.text.endsWith('\n… (cut at 8,000 characters)')).toBe(true)
})

it('reads at most 24,000 characters in all: a file gets what is left and says where it was cut, and a file with nothing left is left out', () => {
  const pkg = makePackage({
    'src/a.ts': 'a'.repeat(10_000),
    'src/b.ts': 'b'.repeat(10_000),
    'src/c.ts': 'c'.repeat(4_000),
    'src/d.ts': 'd'.repeat(10_000),
    'src/e.ts': 'e'.repeat(100)
  })
  const files = readWhole(pkg, codeMap(pkg), ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'])

  expect(files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'])
  expect(files[2]?.text).toBe('c'.repeat(4_000))
  expect(files[3]?.text.endsWith('\n… (cut at 4,000 characters)')).toBe(true)
  const kept = files.map((file) => file.text.split('\n… (cut')[0]!.length)
  expect(kept).toEqual([8_000, 8_000, 4_000, 4_000])
})

it('reads at most five files', () => {
  const pkg = makePackage(Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [`src/${name}.ts`, name])))
  const map = codeMap(pkg)
  const named = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `src/${name}.ts`)

  expect(readWhole(pkg, map, named).map((file) => file.path)).toEqual(named.slice(0, 5))
})

it('a file that cannot be read is left out', () => {
  const pkg = makePackage({ 'src/cart.ts': CART, 'src/gone.ts': 'export const gone = 1\n' })
  const map = codeMap(pkg)
  unlinkSync(join(pkg, 'src', 'gone.ts'))

  expect(readWhole(pkg, map, ['src/gone.ts', 'src/cart.ts']).map((file) => file.path)).toEqual(['src/cart.ts'])
})

// ---------------------------------------------------------------------------
// weighBrief
// ---------------------------------------------------------------------------

const weigh = async (pkgPath: string) =>
  weighBrief({
    index: await indexOf(pkgPath),
    pkgPath,
    brief: openBrief(pkgPath, 'Let a shopper remove an item', new Date())
  })

it('an enough verdict is asked once and reads nothing', async () => {
  const pkg = makePackage()
  const file = replayDecisions([{ verdict: 'enough' }])

  expect(await weigh(pkg)).toEqual({ verdict: 'enough', files: [] })
  expect(JSON.parse(readFileSync(`${file}.cursor`, 'utf8'))).toEqual({ index: 1 })
  expect(port.prompts).toEqual([])
})

it('a read verdict reads the named files whole and asks once more with them', async () => {
  const pkg = makePackage()
  const file = replayDecisions([{ verdict: 'read', files: ['src/cart.ts'] }, { verdict: 'enough' }])

  expect(await weigh(pkg)).toEqual({ verdict: 'enough', files: [{ path: 'src/cart.ts', text: CART }] })
  expect(JSON.parse(readFileSync(`${file}.cursor`, 'utf8'))).toEqual({ index: 2 })
})

it('a second read counts as ask, with nothing said to be missing', async () => {
  const pkg = makePackage()
  replayDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'read', files: ['src/cart.ts'] }
  ])

  expect(await weigh(pkg)).toEqual({ verdict: 'ask', files: [{ path: 'src/cart.ts', text: CART }], missing: [] })
})

it('a read verdict followed by ask brings back what is missing', async () => {
  const pkg = makePackage()
  replayDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'ask', missing: ['Who may remove items?'] }
  ])

  expect(await weigh(pkg)).toEqual({
    verdict: 'ask',
    files: [{ path: 'src/cart.ts', text: CART }],
    missing: ['Who may remove items?']
  })
})

it('an ask verdict brings back what is missing and reads nothing, whatever files it names', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'ask', files: ['src/cart.ts'], missing: ['Who may remove items?'] }])

  expect(await weigh(pkg)).toEqual({ verdict: 'ask', files: [], missing: ['Who may remove items?'] })
})

it('a named file outside the root or not in the map is not read', async () => {
  const pkg = makePackage({ 'src/cart.ts': CART, 'krudo/briefs/b_1.json': '{"text":"a brief"}' })
  replayDecisions([
    { verdict: 'read', files: ['../secret.ts', 'krudo/briefs/b_1.json'] },
    { verdict: 'ask', missing: ['What is a cart?'] }
  ])

  expect(await weigh(pkg)).toEqual({ verdict: 'ask', files: [], missing: ['What is a cart?'] })
})

it('when the Analyst alone is replayed, the brief is enough without asking; and not outside a test run', async () => {
  const pkg = makePackage()
  process.env['KRUDO_MODEL_REPLAY'] = join(scratch('krudo-suff-replay-'), 'analyst.json')

  expect(await weigh(pkg)).toEqual({ verdict: 'enough', files: [] })
  expect(port.prompts).toEqual([])

  // Outside Vitest the shortcut is off, and so is every replay: the model is asked for.
  const vitest = process.env.VITEST
  delete process.env.VITEST
  vi.stubEnv('HOME', scratch('krudo-suff-home-'))
  try {
    await expect(weigh(pkg)).rejects.toThrow(/No model configured/)
  } finally {
    if (vitest === undefined) delete process.env.VITEST
    else process.env.VITEST = vitest
  }
})

// ---------------------------------------------------------------------------
// krudo brief through the decision
// ---------------------------------------------------------------------------

it('enough: the Analyst runs once, with its own instructions, and no file was read', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'enough' }])
  port.answers = [analystOutput()]

  const exit = await runBrief(['Let a shopper remove an item', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toHaveLength(1)
  expect(result.filesRead).toEqual([])
  expect(port.prompts).toHaveLength(1)
  expect(port.prompts[0]?.startsWith('You are the Analyst for a software project.')).toBe(true)
  expect(port.prompts[0]).not.toContain('DATA: files')
})

it('read then enough: the Analyst is sent the files that were read, after the code map and before the brief, and they are named in the result and the text', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'read', files: ['src/cart.ts'] }, { verdict: 'enough' }])
  port.answers = [analystOutput()]

  const exit = await runBrief(['Let a shopper remove an item'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const prompt = port.prompts[0] ?? ''
  expect(prompt).toContain(`<!-- DATA: files -->\nsrc/cart.ts\n${CART}\n<!-- /DATA: files -->`)
  expect(prompt.indexOf('/DATA: codebase')).toBeLessThan(prompt.indexOf('DATA: files'))
  expect(prompt.indexOf('/DATA: files')).toBeLessThan(prompt.indexOf('DATA: brief'))
  expect(stdout).toContain('Read for this brief: src/cart.ts')
  expect(savedBrief(pkg)?.requirements).toHaveLength(1)
})

const askingQuestion = {
  id: 'q1',
  text: 'Should signed-out shoppers be able to remove items?',
  why: 'The brief does not say'
}

it('ask: the Analyst is asked for questions only, no requirement is kept, and its questions are the Analyst’s', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'ask', missing: ['Who may remove items?'] }])
  // The Analyst's answer carries a requirement all the same: none of it is kept.
  port.answers = [analystOutput([askingQuestion])]

  const exit = await runBrief(['Let a shopper remove an item', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const prompt = port.prompts[0] ?? ''
  expect(prompt).toContain('there is not enough information to write requirements yet')
  expect(prompt).toContain('Return no requirements')
  expect(prompt).toContain('- Who may remove items?')
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toEqual([])
  expect(result.openQuestions.map((q) => q.text)).toEqual([askingQuestion.text])
  expect(result.filesRead).toEqual([])
  const brief = readBrief(pkg, result.brief)
  expect(brief?.requirements).toEqual([])
  expect(brief?.questions.map((q) => q.id)).toEqual(['q1'])
  expect(brief?.rounds.map((r) => r.by)).toEqual(['agent'])
  expect(stderr).not.toContain('the Analyst did not answer')
})

it('ask: the text opens with what krudo needs to know, and the next step is the answer alone', async () => {
  const pkg = makePackage()
  replayDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'ask', missing: ['Who may remove items?'] }
  ])
  port.answers = [analystOutput([askingQuestion])]

  const exit = await runBrief(['Let a shopper remove an item'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  expect(
    stdout.startsWith(`\nkrudo cannot write requirements yet. It needs to know:\n  q1: ${askingQuestion.text}\n`)
  ).toBe(true)
  expect(stdout).toContain(`Read for this brief: src/cart.ts`)
  expect(stdout).toContain(`krudo brief answer b_`)
  expect(stdout).toContain(`"<your words>"`)
  expect(stdout).not.toContain('krudo brief agree')
})

it('ask: a question with options shows them with the recommendation marked, and invites own words', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'ask', missing: ['What happens to a cart when its last item is removed?'] }])
  port.answers = [
    analystOutput([
      {
        id: 'q1',
        text: 'What happens to the cart when its last item is removed?',
        why: 'The brief does not say',
        options: [
          { label: 'The cart stays, empty', description: 'consistent with adding' },
          { label: 'The cart is deleted' }
        ],
        recommended: 'The cart stays, empty'
      }
    ])
  ]

  const exit = await runBrief(['Let a shopper remove an item'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  expect(stdout).toContain('q1: What happens to the cart when its last item is removed?')
  expect(stdout).toContain('- The cart stays, empty  (Recommended) — consistent with adding')
  expect(stdout).toContain('- The cart is deleted')
  expect(stdout).toContain('Answer with an option or in your own words:')
  // The questions on the brief carry the options, so the agent relays them.
  const brief = readBrief(pkg, (await import('../src/briefstore.js')).latest(pkg)!.id)
  expect(brief?.questions[0]?.options?.map((o) => o.label)).toEqual(['The cart stays, empty', 'The cart is deleted'])
  expect(brief?.questions[0]?.recommended).toBe('The cart stays, empty')
})

it('ask: a recommendation that names no offered option is retried, and a repeated option is refused', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'ask', missing: ['What is the entry point for removal?'] }])
  port.answers = [
    analystOutput([
      {
        id: 'q1',
        text: 'What is the entry point for removal?',
        why: 'The brief does not say',
        options: [{ label: 'A button on the cart page' }],
        recommended: 'An API endpoint'
      }
    ]),
    analystOutput([
      {
        id: 'q1',
        text: 'What is the entry point for removal?',
        why: 'The brief does not say',
        options: [{ label: 'A button on the cart page' }, { label: 'A button on the cart page' }],
        recommended: 'A button on the cart page'
      }
    ]),
    analystOutput([
      {
        id: 'q1',
        text: 'What is the entry point for removal?',
        why: 'The brief does not say',
        options: [{ label: 'A button on the cart page' }, { label: 'An API endpoint' }],
        recommended: 'A button on the cart page'
      }
    ])
  ]

  const exit = await runBrief(['Let a shopper remove an item'], pkg)

  // The third answer passed the gate and the brief holds it.
  expect(exit, stderr + stdout).toBe(0)
  const brief = readBrief(pkg, (await import('../src/briefstore.js')).latest(pkg)!.id)
  expect(brief?.questions[0]?.recommended).toBe('A button on the cart page')
})

it('ask: when the Analyst asks nothing, the decider’s missing become the questions', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'ask', missing: ['Who may remove items?', 'What happens to a saved cart?'] }])
  port.answers = [analystOutput()]

  const exit = await runBrief(['Let a shopper remove an item', '--json'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toEqual([])
  expect(result.openQuestions).toEqual([
    {
      id: 'q1',
      text: 'Who may remove items?',
      why: 'krudo needs this before it can write requirements',
      askedAt: expect.any(String)
    },
    {
      id: 'q2',
      text: 'What happens to a saved cart?',
      why: 'krudo needs this before it can write requirements',
      askedAt: expect.any(String)
    }
  ])
})

it('ask: when nothing says what is missing, one question is asked', async () => {
  const pkg = makePackage()
  replayDecisions([
    { verdict: 'read', files: ['src/cart.ts'] },
    { verdict: 'read', files: ['src/cart.ts'] }
  ])
  port.answers = [analystOutput()]

  const exit = await runBrief(['Let a shopper remove an item'], pkg)

  expect(exit, stderr + stdout).toBe(0)
  expect(
    stdout.startsWith(
      '\nkrudo cannot write requirements yet. It needs to know:\n  q1: What would you like this work to achieve?\n'
    )
  ).toBe(true)
  expect(savedBrief(pkg)?.questions).toEqual([
    {
      id: 'q1',
      text: 'What would you like this work to achieve?',
      why: 'krudo needs this before it can write requirements',
      askedAt: expect.any(String)
    }
  ])
})

it('ask: when the Analyst does not answer, the decider’s missing become the questions, the brief is still saved, and stderr says the Analyst did not answer', async () => {
  const pkg = makePackage()
  replayDecisions([{ verdict: 'ask', missing: ['Who may remove items?'] }])
  port.answers = []

  const exit = await runBrief(['Let a shopper remove an item', '--json'], pkg)

  expect(exit).toBe(0)
  const result = JSON.parse(stdout) as BriefResult
  expect(result.requirements).toEqual([])
  expect(result.openQuestions.map((q) => q.text)).toEqual(['Who may remove items?'])
  expect(readBrief(pkg, result.brief)?.questions).toHaveLength(1)
  expect(stderr).toContain('the Analyst did not answer (1 attempt): the model is down')
})
