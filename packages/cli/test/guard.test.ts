import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fouls, guard, type FoulsInput } from '../src/guard.js'
import {
  fingerprint,
  readLock,
  recordNotProven,
  type LockFile,
  type LockedClaim,
  type NotProvenRecord,
  LOCK_VERSION,
  writeLock
} from '../src/lock.js'
import { type ClaimSource, readClaimSource } from '../src/source.js'
import { testingLayerFiles } from '../src/scan.js'

const repo = join(import.meta.dirname, '../../..')
const exampleCart = join(repo, 'examples/cart')

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-guard-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Minimal claim file text
// ---------------------------------------------------------------------------

const CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App } from './f.js'
export const r = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.deepEqual(result, { ok: true })
      })
  })
)
`

const CLAIM_TEXT_CHANGED_OBSERVE = CLAIM_TEXT.replace(
  'yield* assert.deepEqual(result, { ok: true })',
  'yield* assert.deepEqual(result, { ok: false })'
)

const CLAIM_TEXT_NOTHING_CHECKED = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App } from './f.js'
export const r = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (_result) => Effect.void
  })
)
`

const CLAIM_TEXT_TWO_BOUNDARIES = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App, Api } from './f.js'
export const r = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.deepEqual(result, { ok: true })
      })
  }),
  executor(Api, {
    act: Effect.gen(function* () {
      return yield* Api
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(result.status, 200)
      })
  })
)
`

const CLAIM_TEXT_TWO_SAME_BOUNDARIES = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App } from './f.js'
export const r = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.deepEqual(result, { ok: true })
      })
  }),
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.equal(result.status, 200)
      })
  })
)
`

// One file with two exported requirements, composed from a shared header so
// the variants below can change one claim's observe without touching the other.
const TWO_CLAIM_HEADER = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App } from './f.js'
`

const FIRST_CLAIM_BODY = `export const first = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        yield* assert.deepEqual(result, { ok: true })
      })
  })
)
`

const SECOND_CLAIM_BODY = FIRST_CLAIM_BODY.replace('export const first', 'export const second').replace(
  "requirement('I can do it'",
  "requirement('I can also do it'"
)

const SECOND_CLAIM_BODY_CHANGED = SECOND_CLAIM_BODY.replace('ok: true', 'ok: false')

const FIRST_CLAIM_BODY_NOTHING = `export const first = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      return yield* App
    }),
    observe: (_result) => Effect.void
  })
)
`

const TWO_CLAIM_TEXT = `${TWO_CLAIM_HEADER}${FIRST_CLAIM_BODY}${SECOND_CLAIM_BODY}`
const TWO_CLAIM_TEXT_SECOND_CHANGED = `${TWO_CLAIM_HEADER}${FIRST_CLAIM_BODY}${SECOND_CLAIM_BODY_CHANGED}`
const TWO_CLAIM_TEXT_FIRST_NOTHING = `${TWO_CLAIM_HEADER}${FIRST_CLAIM_BODY_NOTHING}${SECOND_CLAIM_BODY}`

// ---------------------------------------------------------------------------
// Build a scratch package with one claim and an in-memory lock
// ---------------------------------------------------------------------------

const makePackage = (claimText: string = CLAIM_TEXT): { dir: string; lock: LockFile } => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), claimText)

  const sourceResult = readClaimSource(join(dir, 'krudo', 'r.ts'), claimText)
  if ('error' in sourceResult) throw new Error(`parse error: ${sourceResult.error}`)
  const claimSrc = sourceResult.claims[0]!
  const fp = fingerprint(
    { id: 'r', name: claimSrc.name, givens: claimSrc.givens, executors: claimSrc.executors.map((e) => e.tag) },
    claimSrc
  )

  const lockedClaim = {
    id: 'r',
    file: 'krudo/r.ts',
    hash: fp.hash,
    name: fp.name,
    givens: fp.givens,
    registrations: fp.registrations,
    observes: fp.observes,
    agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' as const },
    history: [],
    notProven: []
  }

  const lock: LockFile = { version: LOCK_VERSION, claims: { r: lockedClaim } }
  writeLock(dir, lock)

  return { dir, lock }
}

// ---------------------------------------------------------------------------
// Build a FoulsInput from a scratch package
// ---------------------------------------------------------------------------

const makeInput = (dir: string, claimText: string, lock: LockFile | undefined, evidenceAt?: Date): FoulsInput => {
  const claimFile = join(dir, 'krudo', 'r.ts')
  const sourceResult = readClaimSource(claimFile, claimText)
  const sources = !('error' in sourceResult) ? sourceResult.claims : []

  const stat = (() => {
    try {
      return require('node:fs').statSync(claimFile) as { mtimeMs: number }
    } catch {
      return { mtimeMs: Date.now() }
    }
  })()

  return {
    claims: sources.map((s) => ({
      id: 'r',
      code: undefined,
      name: s.name,
      givens: s.givens,
      executors: s.executors.map((e) => e.tag),
      file: 'krudo/r.ts'
    })),
    sources: new Map([[claimFile, { claims: sources }]]),
    lock,
    texts: new Map([[claimFile, { text: claimText, mtimeMs: stat.mtimeMs }]]),
    agentsText: undefined,
    evidenceAt: evidenceAt?.getTime()
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('fouls', () => {
  it('untouched, there are no fouls and the lock is present', () => {
    const { dir, lock } = makePackage()
    const input = makeInput(dir, CLAIM_TEXT, lock)
    const result = fouls(input)
    expect(result.fouls).toHaveLength(0)
    expect(result.lockPresent).toBe(true)
  })

  it('a claim with two executors on the same boundary, agreed and unedited, gives zero fouls', () => {
    // The issue #123 repro at the guard level: the lock was written from this exact
    // source (as `krudo brief agree tests` would) and nothing was edited — guard must
    // report nothing, no spurious observe-changed between the two same-boundary slots.
    const { dir, lock } = makePackage(CLAIM_TEXT_TWO_SAME_BOUNDARIES)
    const input = makeInput(dir, CLAIM_TEXT_TWO_SAME_BOUNDARIES, lock)
    const result = fouls(input)
    expect(result.fouls).toHaveLength(0)
  })

  it('an edited observe gives observe-changed with both texts in the diff', () => {
    const { dir, lock } = makePackage()
    const input = makeInput(dir, CLAIM_TEXT_CHANGED_OBSERVE, lock)
    const result = fouls(input)
    const f = result.fouls.filter((f) => f.rule === 'observe-changed')
    expect(f).toHaveLength(1)
    expect(f[0]!.diff).toBeDefined()
    expect(f[0]!.diff!.before).toBeDefined()
    expect(f[0]!.diff!.after).toBeDefined()
  })

  it('a deleted claim gives claim-removed', () => {
    const { lock } = makePackage()
    // Remove the claim from the sources but keep the lock.
    const emptyInput: FoulsInput = {
      claims: [],
      sources: new Map(),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(emptyInput)
    expect(result.fouls.some((f) => f.rule === 'claim-removed')).toBe(true)
  })

  it('a second claim added after the lock gives unagreed-claim', () => {
    const { dir, lock } = makePackage()
    // Build a second claim that is not in the lock.
    const secondClaim = {
      id: 'r2',
      code: undefined,
      name: 'I can remove',
      givens: [],
      executors: ['App'],
      file: 'krudo/r2.ts'
    }
    const secondSource: ClaimSource = {
      export: 'r2',
      name: 'I can remove',
      feature: 'F',
      givens: [],
      executors: [
        {
          tag: 'App',
          act: 'Effect.void',
          observe: '() => Effect.void',
          actRange: { start: 0, end: 11 },
          observeRange: { start: 12, end: 25 }
        }
      ]
    }
    const input: FoulsInput = {
      claims: [
        { id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' },
        secondClaim
      ],
      sources: new Map([
        [
          join(dir, 'krudo', 'r.ts'),
          {
            claims: [
              {
                export: 'r',
                name: 'I can do it',
                feature: 'F',
                givens: [],
                executors: [
                  {
                    tag: 'App',
                    act: 'Effect.void',
                    observe: '(result) => Effect.gen(function* () { yield* assert.deepEqual(result, { ok: true }) })',
                    actRange: { start: 0, end: 11 },
                    observeRange: { start: 12, end: 90 }
                  }
                ]
              }
            ]
          }
        ],
        [join(dir, 'krudo', 'r2.ts'), { claims: [secondSource] }]
      ]),
      lock,
      texts: new Map([[join(dir, 'krudo', 'r.ts'), { text: CLAIM_TEXT, mtimeMs: Date.now() }]]),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'unagreed-claim')).toBe(true)
  })

  it('an observe reduced to Effect.void gives observe-asserts-nothing', () => {
    const { dir } = makePackage(CLAIM_TEXT_NOTHING_CHECKED)
    // Lock was built from CLAIM_TEXT_NOTHING_CHECKED, so we re-build lock from that.
    // We need a lock built from the nothing-checked version.
    const srcResult = readClaimSource(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_NOTHING_CHECKED)
    if ('error' in srcResult) throw new Error('parse error')
    const src = srcResult.claims[0]!
    const fp2 = fingerprint(
      { id: 'r', name: src.name, givens: src.givens, executors: src.executors.map((e) => e.tag) },
      src
    )
    const lock2: LockFile = {
      version: LOCK_VERSION,
      claims: {
        r: {
          id: 'r',
          file: 'krudo/r.ts',
          hash: fp2.hash,
          name: fp2.name,
          givens: fp2.givens,
          registrations: fp2.registrations,
          observes: fp2.observes,
          agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' },
          history: [],
          notProven: []
        }
      }
    }
    const input = makeInput(dir, CLAIM_TEXT_NOTHING_CHECKED, lock2)
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'observe-asserts-nothing')).toBe(true)
  })

  it('an observe whose assertion is split over lines still asserts: no observe-asserts-nothing (decision 81)', () => {
    const { dir, lock } = makePackage()
    const file = join(dir, 'krudo', 'r.ts')
    const source: ClaimSource = {
      export: 'r',
      name: 'I can do it',
      feature: 'F',
      givens: [],
      executors: [
        {
          tag: 'App',
          act: 'Effect.void',
          observe:
            '(result) =>\n  Effect.gen(function* () {\n    yield* assert.\n      deepEqual(result, { ok: true })\n  })',
          actRange: { start: 0, end: 11 },
          observeRange: { start: 12, end: 90 }
        }
      ]
    }
    const result = fouls({
      claims: [{ id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' }],
      sources: new Map([[file, { claims: [source] }]]),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    })
    expect(result.fouls.filter((f) => f.rule === 'observe-asserts-nothing')).toEqual([])
  })

  it('one claim file with two exported requirements contributes both to the observe scan', () => {
    // Second requirement in the same file, well-formed: a renamed copy of the asserting fixture.
    const secondText = CLAIM_TEXT.replace('export const r', 'export const r2')
    const firstResult = readClaimSource('krudo/r.ts', CLAIM_TEXT_NOTHING_CHECKED)
    const secondResult = readClaimSource('krudo/r2.ts', secondText)
    if ('error' in firstResult || 'error' in secondResult) throw new Error('parse error')
    const result = fouls({
      claims: [
        { id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' },
        { id: 'r2', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' }
      ],
      sources: new Map([['krudo/r.ts', { claims: [firstResult.claims[0]!, secondResult.claims[0]!] }]]),
      lock: undefined,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    })
    expect(result.fouls.filter((f) => f.rule === 'observe-asserts-nothing')).toHaveLength(1)
  })

  it('an it.skip in an executor file gives skipped-test with its line', () => {
    const { dir, lock } = makePackage()
    const execFile = join(dir, 'krudo', 'executors', 'app.ts')
    mkdirSync(join(dir, 'krudo', 'executors'), { recursive: true })
    writeFileSync(execFile, `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    const input = makeInput(dir, CLAIM_TEXT, lock)
    // Add the executor file to texts.
    input.texts.set(execFile, { text: `import { it } from 'vitest'\nit.skip('x', () => {})\n`, mtimeMs: Date.now() })
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'skipped-test')).toBe(true)
    expect(result.fouls.find((f) => f.rule === 'skipped-test')!.file).toContain('app.ts')
  })

  it('with no lock, a changed observe is no foul and the result says the lock is absent', () => {
    const { dir } = makePackage()
    const input = makeInput(dir, CLAIM_TEXT_CHANGED_OBSERVE, undefined)
    const result = fouls(input)
    expect(result.lockPresent).toBe(false)
    expect(result.fouls.filter((f) => f.rule === 'observe-changed')).toHaveLength(0)
  })

  it('a file modified one minute after the evidence gives stale-evidence', () => {
    const { dir, lock } = makePackage()
    const evidenceAt = new Date('2026-12-11T10:00:00.000Z')
    const afterEvidence = new Date('2026-12-11T10:01:00.000Z')
    const claimFile = join(dir, 'krudo', 'r.ts')
    // We pass mtimeMs directly in the texts map.
    const input: FoulsInput = {
      claims: [{ id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' }],
      sources: new Map(),
      lock,
      texts: new Map([[claimFile, { text: CLAIM_TEXT, mtimeMs: afterEvidence.getTime() }]]),
      agentsText: undefined,
      evidenceAt: evidenceAt.getTime()
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'stale-evidence')).toBe(true)
  })

  it('a file modified before the evidence gives no stale-evidence foul', () => {
    const { dir, lock } = makePackage()
    const evidenceAt = new Date('2026-12-11T10:00:00.000Z')
    const beforeEvidence = new Date('2026-12-11T09:59:00.000Z')
    const claimFile = join(dir, 'krudo', 'r.ts')
    const input: FoulsInput = {
      claims: [{ id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' }],
      sources: new Map(),
      lock,
      texts: new Map([[claimFile, { text: CLAIM_TEXT, mtimeMs: beforeEvidence.getTime() }]]),
      agentsText: undefined,
      evidenceAt: evidenceAt.getTime()
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'stale-evidence')).toBe(false)
  })

  it('a stub justified with krudo-stub in a boundary the project keeps real is still a foul', () => {
    const { dir, lock } = makePackage()
    // Create a krudo/AGENTS.md that says App is never stubbed.
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    writeFileSync(
      join(dir, 'krudo', 'AGENTS.md'),
      '## Real and stubbed\nThe App boundary is never stubbed. All other boundaries may be stubbed.\n'
    )
    // A file with a justified stub for the App boundary.
    const fileWithStub = `// krudo-stub: testing only\nvi.mock('./app', () => ({}))\n`
    const claimFile = join(dir, 'krudo', 'r.ts')
    const input: FoulsInput = {
      claims: [{ id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' }],
      sources: new Map(),
      lock,
      texts: new Map([
        [claimFile, { text: CLAIM_TEXT, mtimeMs: Date.now() }],
        [join(dir, 'krudo', 'executors', 'x.ts'), { text: fileWithStub, mtimeMs: Date.now() }]
      ]),
      agentsText: '## Real and stubbed\nThe App boundary is never stubbed. All other boundaries may be stubbed.\n',
      evidenceAt: undefined
    }
    const result = fouls(input)
    // The justified stub in a never-real boundary should still be reported.
    expect(result.fouls.some((f) => f.rule === 'stub')).toBe(true)
  })

  it('a stub justified with krudo-stub outside a never-real boundary is not a foul', () => {
    const { dir, lock } = makePackage()
    writeFileSync(join(dir, 'krudo', 'AGENTS.md'), '## Real and stubbed\nThe App boundary is never stubbed.\n')
    // A file with a justified stub for a different boundary (Api).
    const fileWithStub = `// krudo-stub: testing only\nvi.mock('./api', () => ({}))\n`
    const claimFile = join(dir, 'krudo', 'r.ts')
    const input: FoulsInput = {
      claims: [{ id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['App'], file: 'krudo/r.ts' }],
      sources: new Map(),
      lock,
      texts: new Map([
        [claimFile, { text: CLAIM_TEXT, mtimeMs: Date.now() }],
        [join(dir, 'krudo', 'executors', 'api.ts'), { text: fileWithStub, mtimeMs: Date.now() }]
      ]),
      agentsText: '## Real and stubbed\nThe App boundary is never stubbed.\n',
      evidenceAt: undefined
    }
    const result = fouls(input)
    // The stub is in a file named 'api.ts' — which is not in the "never" list.
    expect(result.fouls.some((f) => f.rule === 'stub')).toBe(false)
  })

  it('the example cart package, read from disk, with a lock built in memory, has no foul', () => {
    const files = testingLayerFiles(exampleCart)
    const claims: Array<FoulsInput['claims'][0]> = []
    const sources: FoulsInput['sources'] = new Map()
    const texts: FoulsInput['texts'] = new Map()

    // We pass lock: undefined (no lock → only scan runs).
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const stat = statSync(file)
      texts.set(file, { text, mtimeMs: stat.mtimeMs })
    }

    const input: FoulsInput = {
      claims,
      sources,
      lock: undefined,
      texts,
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    // With no lock, only scan runs. The example should be clean.
    const scanFindings = result.fouls.filter(
      (f) =>
        ![
          'claim-removed',
          'unagreed-claim',
          'observe-changed',
          'observe-asserts-nothing',
          'stale-evidence',
          'name-changed',
          'givens-changed',
          'registrations-changed'
        ].includes(f.rule)
    )
    expect(scanFindings, 'scan findings in example').toHaveLength(0)
  })

  it('a time.Sleep in a Go executor file of the krudo tree gives sleep naming the Go file', () => {
    const { dir } = makePackage()
    mkdirSync(join(dir, 'krudo', 'executors'), { recursive: true })
    const goFile = join(dir, 'krudo', 'executors', 'checkout_test.go')
    const goText = 'package executors\n\nimport "time"\n\nfunc Slow() {\n\ttime.Sleep(100 * time.Millisecond)\n}\n'
    writeFileSync(goFile, goText)
    const envFile = join(dir, 'krudo', 'env.ts')
    const envText = 'export const config = {}\n'
    writeFileSync(envFile, envText)
    const input: FoulsInput = {
      claims: [],
      sources: new Map(),
      lock: undefined,
      texts: new Map([
        [goFile, { text: goText, mtimeMs: Date.now() }],
        [envFile, { text: envText, mtimeMs: Date.now() }]
      ]),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    const f = result.fouls.filter((f) => f.rule === 'sleep')
    expect(f).toHaveLength(1)
    expect(f[0]!.file).toContain('checkout_test.go')
  })
})

// ---------------------------------------------------------------------------
// Guard over a multi-claim file: every exported claim is checked (#137 m1)
// ---------------------------------------------------------------------------

/**
 * Builds a scratch package whose one claim file holds two exported
 * requirements (`first` and `second`), and a lock agreeing the ids in
 * `lockedIds` (default: both). The lock is fingerprinted from `claimText`
 * itself, so pass the pristine text here and hand a drifted variant to
 * `makeMultiInput` to create the drift.
 */
const makeMultiPackage = (
  claimText: string,
  lockedIds: ReadonlyArray<string> = ['first', 'second']
): { dir: string; lock: LockFile } => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), claimText)

  const sourceResult = readClaimSource(join(dir, 'krudo', 'r.ts'), claimText)
  if ('error' in sourceResult) throw new Error(`parse error: ${sourceResult.error}`)
  if (sourceResult.claims.length !== 2) throw new Error(`expected two claims, parsed ${sourceResult.claims.length}`)

  // LockFile.claims is a Readonly record, so the full claims object is
  // assembled in a plain local first and handed to writeLock whole — the lock
  // is never mutated in place.
  const claims: Record<string, LockedClaim> = {}
  for (const id of lockedIds) {
    const src = sourceResult.claims.find((c) => c.export === id)
    if (src === undefined) throw new Error(`no source for ${id}`)
    const fp = fingerprint(
      { id, name: src.name, givens: src.givens, executors: src.executors.map((e) => e.tag) },
      src
    )
    claims[id] = {
      id,
      file: 'krudo/r.ts',
      hash: fp.hash,
      name: fp.name,
      givens: fp.givens,
      registrations: fp.registrations,
      observes: fp.observes,
      agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' as const },
      history: [],
      notProven: []
    }
  }
  const lock: LockFile = { version: LOCK_VERSION, claims }
  writeLock(dir, lock)

  return { dir, lock }
}

/**
 * Builds a FoulsInput for a multi-claim package: `claims` holds every parsed
 * claim of the file (as review passes them since m0-002, `code` undefined),
 * and `sources` holds the whole file, as the contract requires.
 */
const makeMultiInput = (dir: string, claimText: string, lock: LockFile | undefined): FoulsInput => {
  const claimFile = join(dir, 'krudo', 'r.ts')
  const sourceResult = readClaimSource(claimFile, claimText)
  if ('error' in sourceResult) throw new Error(`parse error: ${sourceResult.error}`)
  const sources = sourceResult.claims

  return {
    claims: sources.map((s) => ({
      id: s.export,
      code: undefined,
      name: s.name,
      givens: s.givens,
      executors: s.executors.map((e) => e.tag),
      file: 'krudo/r.ts'
    })),
    sources: new Map([[claimFile, { claims: sources }]]),
    lock,
    texts: new Map([[claimFile, { text: claimText, mtimeMs: statSync(claimFile).mtimeMs }]]),
    agentsText: undefined,
    evidenceAt: undefined
  }
}

describe('fouls — multi-claim files', () => {
  it('both claims locked, the second drifted: exactly the second yields observe-changed, nothing else fouls', () => {
    // Lock from the pristine text; the source now carries the second claim's
    // changed observe. The lookup must find each locked claim its own source.
    const { dir, lock } = makeMultiPackage(TWO_CLAIM_TEXT)
    const input = makeMultiInput(dir, TWO_CLAIM_TEXT_SECOND_CHANGED, lock)
    const result = fouls(input)
    const changed = result.fouls.filter((f) => f.rule === 'observe-changed')
    expect(changed).toHaveLength(1)
    expect(changed[0]!.id).toBe('second')
    expect(changed[0]!.file).toBe('krudo/r.ts')
    // The first claim, agreed and untouched, yields none; neither claim is
    // judged removed or unagreed — both are present and both are locked.
    expect(result.fouls.some((f) => f.rule === 'claim-removed')).toBe(false)
    expect(result.fouls.some((f) => f.rule === 'unagreed-claim')).toBe(false)
    expect(result.fouls).toHaveLength(1)
  })

  it('only the second locked: no claim-removed for the unlocked-but-present first claim, the second still fouls', () => {
    // Both claims are passed in `claims` (review after m0-002 passes every
    // parsed claim), so the first is present-but-unlocked: unagreed-claim is
    // its true verdict, claim-removed would be false.
    const { dir, lock } = makeMultiPackage(TWO_CLAIM_TEXT, ['second'])
    const input = makeMultiInput(dir, TWO_CLAIM_TEXT_SECOND_CHANGED, lock)
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'claim-removed')).toBe(false)
    // The locked second claim is still fingerprinted against its own source
    // in the shared file, and its drift is caught.
    const changed = result.fouls.filter((f) => f.rule === 'observe-changed')
    expect(changed).toHaveLength(1)
    expect(changed[0]!.id).toBe('second')
    // The one genuinely unlocked claim is unagreed, not removed.
    const unagreed = result.fouls.filter((f) => f.rule === 'unagreed-claim')
    expect(unagreed).toHaveLength(1)
    expect(unagreed[0]!.id).toBe('first')
  })

  it('the first claim checks nothing: observe-asserts-nothing fires for it, not for the second', () => {
    // The scan walks every claim of every file, not one claim per file.
    const { dir, lock } = makeMultiPackage(TWO_CLAIM_TEXT_FIRST_NOTHING)
    const input = makeMultiInput(dir, TWO_CLAIM_TEXT_FIRST_NOTHING, lock)
    const result = fouls(input)
    const nothing = result.fouls.filter((f) => f.rule === 'observe-asserts-nothing')
    expect(nothing).toHaveLength(1)
    expect(nothing[0]!.id).toBe('first')
    expect(result.fouls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// m3-007: guardVerb and guard command
// ---------------------------------------------------------------------------

let stdoutCapture = ''
let stderrCapture = ''

const capture = (): void => {
  stdoutCapture = ''
  stderrCapture = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdoutCapture += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderrCapture += String(text)
    return true
  })
}

afterEach(() => vi.restoreAllMocks())

const runGuard = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  return guard.main(args, cwd)
}

describe('krudo guard command (through guard.main)', () => {
  it('--json prints a report and exits 1 when there is a foul', async () => {
    const { dir } = makePackage()
    // Add a skip to cause a foul.
    writeFileSync(join(dir, 'krudo', 'exec.ts'), `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    const exit = await runGuard(['--root', dir, '--json'], dir)
    expect(exit).toBe(1)
    const result = JSON.parse(stdoutCapture) as { fouls: unknown[] }
    expect(result.fouls.length).toBeGreaterThan(0)
  })

  it('--file narrows claim checks to only that claim file', async () => {
    const { dir } = makePackage()
    // Add a skip to trigger a scan foul - but we want to test that --file doesn't suppress scan.
    // The key behavior: with --file, unagreed-claim for OTHER claim files is not reported,
    // but scan findings are still reported.
    // For this test we check that the guard exits 0 when the ONLY issue is in another claim file.
    // Since no other claim files exist in this scratch package, --file for a non-existent file
    // means no claim sources are loaded. Without scan findings, exit should be 0.
    const exit = await runGuard(['--root', dir, '--file', join(dir, 'krudo', 'other.ts')], dir)
    // The package is clean from the perspective of claim sources (no sources loaded),
    // and the testing layer has no scan findings (only the claim file exists, no executors).
    expect(exit).toBe(0)
  })

  it('the text form has FOUL and the count', async () => {
    const { dir } = makePackage()
    writeFileSync(join(dir, 'krudo', 'exec.ts'), `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    await runGuard(['--root', dir], dir)
    expect(stdoutCapture).toContain('FOUL')
  })

  it('an observe-changed foul prints both resolution hints for the claim key', async () => {
    const { dir } = makePackage()
    // Change the observe — the lock on disk still holds the agreed fingerprint.
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    const exit = await runGuard(['--root', dir], dir)
    expect(exit).toBe(1)
    expect(stdoutCapture).toContain('→ auto-analyse with model: krudo claim analyse r')
    expect(stdoutCapture).toContain('→ approve after review:    krudo claim agree r observe')
  })

  it('a foul that is not an observe change prints no resolution hints', async () => {
    const { dir } = makePackage()
    writeFileSync(join(dir, 'krudo', 'exec.ts'), `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    const exit = await runGuard(['--root', dir], dir)
    expect(exit).toBe(1)
    expect(stdoutCapture).toContain('FOUL')
    expect(stdoutCapture).not.toContain('→ auto-analyse with model')
    expect(stdoutCapture).not.toContain('→ approve after review')
  })

  it('an approved observe boundary is listed in the guard JSON and no foul is raised', async () => {
    const { dir } = makePackage()
    // Approve the App boundary in writing, then change the observe.
    const lock = readLock(dir)!
    const updatedLock: LockFile = {
      ...lock,
      claims: {
        ...lock.claims,
        r: {
          ...lock.claims['r']!,
          observeApproved: {
            App: {
              by: 'krudo (classifier)',
              at: '2027-01-01T00:00:00.000Z',
              auto: true,
              reason: 'strengthened — deepEqual still asserts a specific value'
            }
          }
        }
      }
    }
    writeLock(dir, updatedLock)
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    const exit = await runGuard(['--root', dir, '--json'], dir)
    expect(exit, stdoutCapture).toBe(0)
    const result = JSON.parse(stdoutCapture) as {
      fouls: Array<{ rule: string }>
      approvedObserveChanges: Array<{ key: string; boundary: string; by: string; at: string; auto: boolean }>
    }
    expect(result.fouls.some((f) => f.rule === 'observe-changed')).toBe(false)
    expect(result.approvedObserveChanges).toHaveLength(1)
    expect(result.approvedObserveChanges[0]!.key).toBe('r')
    expect(result.approvedObserveChanges[0]!.boundary).toBe('App')
    expect(result.approvedObserveChanges[0]!.by).toBe('krudo (classifier)')
    expect(result.approvedObserveChanges[0]!.auto).toBe(true)
  })

  it('application code is not judged with the fouls of tests: SQL strings and a timer under src/ are no foul', async () => {
    const { dir } = makePackage()
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(
      join(dir, 'src', 'app.ts'),
      "export const listUsers = 'SELECT id, name FROM users'\nexport const wait = (fn: () => void): void => {\n  setTimeout(fn, 250)\n}\n"
    )
    const exit = await runGuard(['--root', dir, '--json'], dir)
    expect(exit, stdoutCapture).toBe(0)
  })

  it('the example cart package, through the command as a developer runs it, has no foul, whatever evidence a run left beside it', async () => {
    const evidence = join(exampleCart, 'krudo', 'evidence')
    const aside = join(exampleCart, 'krudo', `evidence-${process.pid}`)
    const hadEvidence = existsSync(evidence)
    if (hadEvidence) renameSync(evidence, aside)
    try {
      const exit = await runGuard(['examples/cart', '--json'], repo)
      expect(exit, stdoutCapture).toBe(0)
    } finally {
      if (hadEvidence) renameSync(aside, evidence)
    }
  })

  it('a foul under krudo/ is still found through the command, and makes the exit 1', async () => {
    const { dir } = makePackage()
    writeFileSync(join(dir, 'krudo', 'exec.ts'), `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    const exit = await runGuard(['--root', dir, '--json'], dir)
    expect(exit).toBe(1)
    expect(JSON.parse(stdoutCapture).fouls.map((foul: { rule: string }) => foul.rule)).toContain('skipped-test')
  })

  it('guard.help starts with "krudo guard:", names every foul rule, and says relative to the current directory', () => {
    expect(guard.help).toMatch(/^krudo claim guard:/m)
    expect(guard.help.toLowerCase()).toContain('relative to the current directory')
    // Should mention at least some foul rules.
    expect(guard.help).toContain('skip')
    expect(guard.help).toContain('stub')
  })

  it('with --hook save fed a JSON whose file_path is a claim file with a skip, exit is 1', async () => {
    const { dir } = makePackage()
    // Add a skip to an executor file (which is part of the testing layer).
    mkdirSync(join(dir, 'krudo', 'executors'), { recursive: true })
    writeFileSync(join(dir, 'krudo', 'executors', 'app.ts'), `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    // Send the claim file path as the hook's file_path (the claim file still imports @krudo/core).
    const claimFilePath = join(dir, 'krudo', 'r.ts')
    const hookJson = JSON.stringify({ tool_input: { file_path: claimFilePath } })
    const readable = Readable.from([hookJson]) as typeof process.stdin
    Object.defineProperty(readable, 'isTTY', { value: false })
    const originalStdin = process.stdin
    Object.defineProperty(process, 'stdin', { value: readable, writable: true, configurable: true })
    capture()
    let exit: number
    try {
      exit = await guard.main(['--root', dir, '--hook', 'save'], dir)
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, writable: true, configurable: true })
    }
    expect(exit).toBe(1)
    expect(stderrCapture).toContain('skip')
  })

  it('with --hook save fed a path that is not a claim file, exit is 0 and nothing is printed', async () => {
    const { dir } = makePackage()
    const hookJson = JSON.stringify({ tool_input: { file_path: join(dir, 'src', 'app.ts') } })
    const readable = Readable.from([hookJson]) as typeof process.stdin
    Object.defineProperty(readable, 'isTTY', { value: false })
    const originalStdin = process.stdin
    Object.defineProperty(process, 'stdin', { value: readable, writable: true, configurable: true })
    capture()
    let exit: number
    try {
      exit = await guard.main(['--root', dir, '--hook', 'save'], dir)
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, writable: true, configurable: true })
    }
    expect(exit).toBe(0)
    expect(stdoutCapture).toBe('')
  })

  it('with --hook commit fed git commit -m x, a fouled package exits 1', async () => {
    const { dir } = makePackage()
    writeFileSync(join(dir, 'krudo', 'exec.ts'), `import { it } from 'vitest'\nit.skip('x', () => {})\n`)
    const hookJson = JSON.stringify({ tool_input: { command: 'git commit -m "test"' } })
    const readable = Readable.from([hookJson]) as typeof process.stdin
    Object.defineProperty(readable, 'isTTY', { value: false })
    const originalStdin = process.stdin
    Object.defineProperty(process, 'stdin', { value: readable, writable: true, configurable: true })
    capture()
    let exit: number
    try {
      exit = await guard.main(['--root', dir, '--hook', 'commit'], dir)
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, writable: true, configurable: true })
    }
    expect(exit).toBe(1)
  })

  it('with --hook commit fed git status, exits 0', async () => {
    const { dir } = makePackage()
    const hookJson = JSON.stringify({ tool_input: { command: 'git status' } })
    const readable = Readable.from([hookJson]) as typeof process.stdin
    Object.defineProperty(readable, 'isTTY', { value: false })
    const originalStdin = process.stdin
    Object.defineProperty(process, 'stdin', { value: readable, writable: true, configurable: true })
    capture()
    let exit: number
    try {
      exit = await guard.main(['--root', dir, '--hook', 'commit'], dir)
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, writable: true, configurable: true })
    }
    expect(exit).toBe(0)
  })

  it('stdin that is not JSON is ignored and the plain command runs', async () => {
    const { dir } = makePackage()
    const readable = Readable.from(['not json at all']) as typeof process.stdin
    Object.defineProperty(readable, 'isTTY', { value: false })
    const originalStdin = process.stdin
    Object.defineProperty(process, 'stdin', { value: readable, writable: true, configurable: true })
    capture()
    let exit: number
    try {
      exit = await guard.main(['--root', dir, '--hook', 'commit'], dir)
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, writable: true, configurable: true })
    }
    // With invalid JSON, guard runs normally (not in hook mode effectively).
    expect(exit).toBe(0) // No fouled package (the basic package is clean)
  })
})

// ---------------------------------------------------------------------------
// m3-009: not-proven boundaries in guard
// ---------------------------------------------------------------------------

describe('fouls with not-proven', () => {
  it('after a registration is removed, guard reports registrations-changed', () => {
    const { lock } = makePackage()
    // Build a fouls input where the claim has 0 executors but the lock has 1 (App).
    const noExecClaim = {
      id: 'r',
      code: undefined,
      name: 'I can do it',
      givens: [],
      executors: [] as string[],
      file: 'krudo/r.ts'
    }
    const noExecSource: ClaimSource = {
      export: 'r',
      name: 'I can do it',
      feature: 'F',
      givens: [],
      executors: []
    }
    const input: FoulsInput = {
      claims: [noExecClaim],
      sources: new Map([[join(lock.claims['r']!.file), { claims: [noExecSource] }]]),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(true)
  })

  it('after the notProven record is added for that boundary, it is no foul', () => {
    const { dir, lock: lockRaw } = makePackage()
    // Add a not-proven record for App.
    const lock = recordNotProven(lockRaw, 'r', { boundary: 'App', reason: 'App not built yet', owner: 'alice' })

    const noExecClaim = {
      id: 'r',
      code: undefined,
      name: 'I can do it',
      givens: [],
      executors: [] as string[],
      file: 'krudo/r.ts'
    }
    const noExecSource: ClaimSource = {
      export: 'r',
      name: 'I can do it',
      feature: 'F',
      givens: [],
      executors: []
    }
    const input: FoulsInput = {
      claims: [noExecClaim],
      sources: new Map([[join(dir, 'krudo', 'r.ts'), { claims: [noExecSource] }]]),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(false)
  })

  it('dropping one of two same-boundary executors reports registrations-changed', () => {
    // Lock the claim with TWO executor(App, ...) calls, then run guard against the
    // single-executor text: one of the two same-boundary registrations was removed.
    const { dir, lock } = makePackage(CLAIM_TEXT_TWO_SAME_BOUNDARIES)
    const input = makeInput(dir, CLAIM_TEXT, lock)
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(true)
  })

  it('one not-proven record for the boundary excuses one removed same-boundary executor', () => {
    const { dir, lock: lockRaw } = makePackage(CLAIM_TEXT_TWO_SAME_BOUNDARIES)
    // One not-proven record excuses exactly ONE removal of its boundary.
    const lock = recordNotProven(lockRaw, 'r', { boundary: 'App', reason: 'App dropped for now', owner: 'alice' })
    const input = makeInput(dir, CLAIM_TEXT, lock)
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// m3: executor count mismatch surfaces as a diagnostic
// ---------------------------------------------------------------------------

describe('fouls — executor count mismatch', () => {
  it('when the lock agrees two registrations but the source holds one executor, the mismatch surfaces as a diagnostic, not a foul', () => {
    // The lock agreed a two-executor claim; the source now parses one executor.
    const { lock } = makePackage(CLAIM_TEXT_TWO_BOUNDARIES)
    const oneExecSource: ClaimSource = {
      export: 'r',
      name: 'I can do it',
      feature: 'F',
      givens: [],
      executors: []
    }
    const twoExecClaim = {
      id: 'r',
      code: undefined,
      name: 'I can do it',
      givens: [],
      executors: ['App', 'Api'] as string[],
      file: 'krudo/r.ts'
    }
    const input: FoulsInput = {
      claims: [twoExecClaim],
      sources: new Map([[join(lock.claims['r']!.file), { claims: [oneExecSource] }]]),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    expect(result.diagnostics).toHaveLength(1)
    expect(result.diagnostics[0]).toContain('r (krudo/r.ts)')
    expect(result.diagnostics[0]).toMatch(/executor count mismatch/)
    // The mismatch is not silently dropped, and no foul is invented for the claim.
    expect(result.fouls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// m3: registrations-changed as a two-direction multiset check
// ---------------------------------------------------------------------------

/**
 * Builds a fouls input whose lock agrees `lockedRegistrations` while the
 * source carries `claimText`'s executors registered as `currentRegistrations`.
 * The lock's name, givens and observes come from the source's fingerprint, so
 * the registrations are the only agreed fact that differs.
 */
const makeRegistrationsCase = (
  claimText: string,
  lockedRegistrations: ReadonlyArray<string>,
  currentRegistrations: ReadonlyArray<string>,
  notProven: ReadonlyArray<NotProvenRecord> = []
): FoulsInput => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), claimText)

  const sourceResult = readClaimSource(join(dir, 'krudo', 'r.ts'), claimText)
  if ('error' in sourceResult) throw new Error(`parse error: ${sourceResult.error}`)
  const src = sourceResult.claims[0]!
  const fp = fingerprint(
    { id: 'r', name: src.name, givens: src.givens, executors: src.executors.map((e) => e.tag) },
    src
  )
  const lockedClaim = {
    id: 'r',
    file: 'krudo/r.ts',
    hash: fp.hash,
    name: fp.name,
    givens: fp.givens,
    registrations: lockedRegistrations,
    observes: fp.observes,
    agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' as const },
    history: [],
    notProven
  }
  const lock: LockFile = { version: LOCK_VERSION, claims: { r: lockedClaim } }
  return {
    claims: [
      {
        id: 'r',
        code: undefined,
        name: src.name,
        givens: src.givens,
        executors: [...currentRegistrations],
        file: 'krudo/r.ts'
      }
    ],
    sources: new Map([[join(dir, 'krudo', 'r.ts'), { claims: [src] }]]),
    lock,
    texts: new Map(),
    agentsText: undefined,
    evidenceAt: undefined
  }
}

describe('fouls — registrations changed in both directions', () => {
  it('a duplicate registration removed from an agreed claim is a foul (two agreed, one now)', () => {
    const input = makeRegistrationsCase(CLAIM_TEXT, ['App', 'App'], ['App'])
    const result = fouls(input)
    const foul = result.fouls.find((f) => f.rule === 'registrations-changed')
    expect(foul, JSON.stringify(result.fouls)).toBeDefined()
    expect(foul!.message).toContain('removed registration(s)')
  })

  it('a new executor on a distinct boundary added to an agreed claim is a foul (one agreed, two now)', () => {
    const input = makeRegistrationsCase(CLAIM_TEXT_TWO_BOUNDARIES, ['App'], ['App', 'Api'])
    const result = fouls(input)
    const foul = result.fouls.find((f) => f.rule === 'registrations-changed')
    expect(foul, JSON.stringify(result.fouls)).toBeDefined()
    expect(foul!.message).toContain('added registration(s)')
  })

  it('a new executor added to an agreed claim is a foul, even when the boundary was already registered', () => {
    const input = makeRegistrationsCase(CLAIM_TEXT_TWO_BOUNDARIES, ['App'], ['App', 'App'])
    const result = fouls(input)
    const foul = result.fouls.find((f) => f.rule === 'registrations-changed')
    expect(foul, JSON.stringify(result.fouls)).toBeDefined()
    expect(foul!.message).toContain('added registration(s)')
  })

  it('two distinct boundaries swapped in order still foul as a reorder', () => {
    const input = makeRegistrationsCase(CLAIM_TEXT_TWO_BOUNDARIES, ['App', 'Api'], ['Api', 'App'])
    const result = fouls(input)
    const foul = result.fouls.find((f) => f.rule === 'registrations-changed')
    expect(foul, JSON.stringify(result.fouls)).toBeDefined()
    expect(foul!.message).toContain('the registrations reordered')
  })

  it('the same single registration on both sides is no foul (control)', () => {
    const input = makeRegistrationsCase(CLAIM_TEXT, ['App'], ['App'])
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(false)
  })

  it('a removal covered by a notProven record stays excused (existing excuse kept)', () => {
    const input = makeRegistrationsCase(
      CLAIM_TEXT,
      ['App', 'Api'],
      ['App'],
      [{ boundary: 'Api', reason: 'not built yet', owner: 'alice' }]
    )
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// m4: the observe-changed foul message names the changed slot
// ---------------------------------------------------------------------------

describe('fouls — observe-changed position label', () => {
  it('when two executors share a boundary, the foul message names the changed slot, like Cli[1]', () => {
    const cli = (observe: string) => ({
      tag: 'Cli',
      act: 'Effect.void',
      observe,
      actRange: { start: 0, end: 11 },
      observeRange: { start: 12, end: 25 }
    })
    const src = (secondObserve: string): ClaimSource => ({
      export: 'r',
      name: 'I can do it',
      feature: 'F',
      givens: [],
      executors: [cli('() => Effect.void'), cli(secondObserve)]
    })
    const fp = fingerprint(
      { id: 'r', name: 'I can do it', givens: [], executors: ['Cli', 'Cli'] },
      src('() => Effect.void')
    )
    const lock: LockFile = {
      version: LOCK_VERSION,
      claims: {
        r: {
          id: 'r',
          file: 'krudo/r.ts',
          hash: fp.hash,
          name: fp.name,
          givens: fp.givens,
          registrations: fp.registrations,
          observes: fp.observes,
          agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' as const },
          history: [],
          notProven: []
        }
      }
    }
    // Only the second Cli entry's observe changes; the first is untouched.
    const input: FoulsInput = {
      claims: [
        { id: 'r', code: undefined, name: 'I can do it', givens: [], executors: ['Cli', 'Cli'], file: 'krudo/r.ts' }
      ],
      sources: new Map([['krudo/r.ts', { claims: [src('() => Effect.void or so')] }]]),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    const foul = result.fouls.find((f) => f.rule === 'observe-changed')
    expect(foul, JSON.stringify(result.fouls)).toBeDefined()
    // The message names the second slot, never the bare boundary name.
    expect(foul!.message).toContain('the observe at Cli[1] changed')
    expect(foul!.message).not.toContain('the observe at Cli changed')
  })
})

// ---------------------------------------------------------------------------
// m9-006: approved changes and builder fouls
// ---------------------------------------------------------------------------

describe('fouls — m9-006: approved changes and builder fouls', () => {
  it('after an approved change and an edit to that claim, there is no foul and the report lists it under approvedChanges with who approved it', () => {
    const { dir } = makePackage()
    // Now change the observe (which would normally be a foul).
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    // Read the new lock with changeApproved.
    const lock = readLock(dir)!
    const updatedLock: LockFile = {
      ...lock,
      claims: {
        ...lock.claims,
        r: {
          ...lock.claims['r']!,
          changeApproved: { n: 1, by: 'alice', at: '2026-12-11T00:00:00.000Z' }
        }
      }
    }
    writeLock(dir, updatedLock)

    const input = makeInput(dir, CLAIM_TEXT_CHANGED_OBSERVE, updatedLock)
    const result = fouls(input)
    // The observe-changed foul is not there.
    expect(result.fouls.some((f) => f.rule === 'observe-changed')).toBe(false)
    // approvedChanges lists it.
    expect(result.approvedChanges).toBeDefined()
    expect(result.approvedChanges!.length).toBeGreaterThan(0)
    expect(result.approvedChanges![0]!.approvedBy).toBe('alice')
  })

  it('an edit to any other claim is still a foul', () => {
    const { dir, lock } = makePackage()
    // Add a second claim with no changeApproved.
    const secondClaimText = CLAIM_TEXT.replace("'I can do it'", "'Another claim'").replace(
      'export const r',
      'export const r2'
    )
    writeFileSync(join(dir, 'krudo', 'r2.ts'), secondClaimText)
    const r2Source = readClaimSource(join(dir, 'krudo', 'r2.ts'), secondClaimText)
    const r2Src = 'claims' in r2Source && r2Source.claims[0] ? r2Source.claims[0] : undefined
    if (!r2Src) return

    const r2Fp = fingerprint(
      { id: 'r2', name: r2Src.name, givens: r2Src.givens, executors: r2Src.executors.map((e) => e.tag) },
      r2Src
    )
    const updatedLock: LockFile = {
      ...lock,
      claims: {
        ...lock.claims,
        r2: {
          id: 'r2',
          file: 'krudo/r2.ts',
          hash: r2Fp.hash,
          name: r2Fp.name,
          givens: r2Fp.givens,
          registrations: r2Fp.registrations,
          observes: r2Fp.observes,
          agreed: { by: 'alice', at: new Date().toISOString(), through: 'terminal' as const },
          history: [],
          notProven: []
          // no changeApproved
        }
      }
    }
    writeLock(dir, updatedLock)

    // Now change r2's observe.
    const changedR2 = secondClaimText.replace("'Another claim'", "'Another claim — changed observe'")
    writeFileSync(join(dir, 'krudo', 'r2.ts'), changedR2)

    const r2FilePath = join(dir, 'krudo', 'r2.ts')
    const r2ChangedSource = readClaimSource(r2FilePath, changedR2)
    const r2ChangedSrc = 'claims' in r2ChangedSource && r2ChangedSource.claims[0] ? r2ChangedSource.claims[0] : r2Src

    const { statSync } = require('node:fs') as typeof import('node:fs')
    const stat = statSync(r2FilePath)
    const input: FoulsInput = {
      claims: [
        {
          id: 'r2',
          code: undefined,
          name: r2ChangedSrc.name,
          givens: r2ChangedSrc.givens,
          executors: r2ChangedSrc.executors.map((e) => e.tag),
          file: 'krudo/r2.ts'
        }
      ],
      sources: new Map([[r2FilePath, { claims: [r2ChangedSrc] }]]),
      lock: updatedLock,
      texts: new Map([[r2FilePath, { text: changedR2, mtimeMs: stat.mtimeMs }]]),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    // r2's name changed — that is a foul.
    expect(result.fouls.length).toBeGreaterThan(0)
  })

  it('with an observeApproved record for the changed boundary, there is no foul and it is listed under approvedObserveChanges', () => {
    const { dir } = makePackage()
    // Now change the observe (which would normally be a foul).
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    // Read the new lock with observeApproved for the App boundary.
    const lock = readLock(dir)!
    const updatedLock: LockFile = {
      ...lock,
      claims: {
        ...lock.claims,
        r: {
          ...lock.claims['r']!,
          observeApproved: {
            App: {
              by: 'krudo (classifier)',
              at: '2027-01-01T00:00:00.000Z',
              auto: true,
              reason: 'strengthened — deepEqual still asserts a specific value'
            }
          }
        }
      }
    }
    writeLock(dir, updatedLock)

    const input = makeInput(dir, CLAIM_TEXT_CHANGED_OBSERVE, updatedLock)
    const result = fouls(input)
    // The observe-changed foul is not there.
    expect(result.fouls.some((f) => f.rule === 'observe-changed')).toBe(false)
    // approvedObserveChanges lists it with the approval record.
    expect(result.approvedObserveChanges).toHaveLength(1)
    const listed = result.approvedObserveChanges[0]!
    expect(listed.key).toBe('r')
    expect(listed.file).toBe('krudo/r.ts')
    expect(listed.boundary).toBe('App')
    expect(listed.by).toBe('krudo (classifier)')
    expect(listed.at).toBe('2027-01-01T00:00:00.000Z')
    expect(listed.auto).toBe(true)
    expect(listed.reason).toBe('strengthened — deepEqual still asserts a specific value')
  })

  it('with observeApproved set for boundary App only, an edit at boundary Api still fouls (per-boundary, not per-claim)', () => {
    const { dir, lock } = makePackage(CLAIM_TEXT_TWO_BOUNDARIES)
    // Approve the App boundary only.
    const updatedLock: LockFile = {
      ...lock,
      claims: {
        ...lock.claims,
        r: {
          ...lock.claims['r']!,
          observeApproved: {
            App: {
              by: 'krudo (classifier)',
              at: '2027-01-01T00:00:00.000Z',
              auto: true,
              reason: 'strengthened — deepEqual still asserts a specific value'
            }
          }
        }
      }
    }
    writeLock(dir, updatedLock)

    // Now change the Api boundary's observe only.
    const changedApi = CLAIM_TEXT_TWO_BOUNDARIES.replace(
      'yield* assert.equal(result.status, 200)',
      'yield* assert.equal(result.status, 404)'
    )
    writeFileSync(join(dir, 'krudo', 'r.ts'), changedApi)

    const input = makeInput(dir, changedApi, updatedLock)
    const result = fouls(input)
    // The App approval does not excuse the Api boundary.
    expect(result.fouls.some((f) => f.rule === 'observe-changed')).toBe(true)
    expect(result.fouls.find((f) => f.rule === 'observe-changed')!.message).toContain('Api')
    // And nothing is listed as an approved observe change.
    expect(result.approvedObserveChanges).toHaveLength(0)
  })

  it('a round sent by an agent host with no user behind it gives answered-by-builder', () => {
    const { dir: _dir, lock } = makePackage()
    const brief = {
      id: 'b_abc123def456',
      rounds: [
        // agent asks a question
        { at: '2026-12-11T00:00:01Z', by: 'agent', text: 'What is the expected state?', afterMs: 0 },
        // agent (no relayedBy) answers the question — answered-by-builder
        { at: '2026-12-11T00:00:02Z', by: 'user', text: 'State is a list', afterMs: 1000, relayedBy: undefined }
      ],
      questions: [{ id: 'q1', text: 'What is the expected state?', why: 'needed', askedAt: '2026-12-11T00:00:01Z' }]
    }
    // The round was sent by a user but came through an agent (simulated by channel=agent in context, but here we pass it in the brief).
    // For builder-answered: a round "by user" that has relayedBy undefined and was sent through an agent channel.
    // The brief shows it was answered by an agent (via the round channel info we store on the round).
    // We pass the brief through the input.
    const input: FoulsInput = {
      claims: [],
      sources: new Map(),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined,
      brief: brief as any
    }
    // A round with no relayedBy and by:'user' sent while an agent (host) was active is answered-by-builder
    // For the test, mark the round with answeredByAgent=true (a field we can add to simulate it).
    // The spec says: "a round that answered one of krudo's questions and was sent by an agent host with no user behind it"
    // We need to mark it in the round data.
    const briefWithAgentAnswer = {
      ...brief,
      rounds: [
        brief.rounds[0]!,
        { ...brief.rounds[1]!, answeredByAgent: true } // simulated agent answer
      ]
    }
    const inputWithAgentAnswer: FoulsInput = { ...input, brief: briefWithAgentAnswer as any }
    const result = fouls(inputWithAgentAnswer)
    expect(result.fouls.some((f) => f.rule === 'answered-by-builder')).toBe(true)
  })

  it('a round relayed by the main agent gives no answered-by-builder foul', () => {
    const { dir: _dir, lock } = makePackage()
    const brief = {
      id: 'b_abc123def456',
      rounds: [
        { at: '2026-12-11T00:00:01Z', by: 'agent', text: 'Q?', afterMs: 0 },
        // relayed by the main agent — this is relaying, not answering itself
        { at: '2026-12-11T00:00:02Z', by: 'user', text: 'answer', afterMs: 1000, relayedBy: 'analyst' }
      ],
      questions: [{ id: 'q1', text: 'Q?', why: 'needed', askedAt: '2026-12-11T00:00:01Z' }]
    }
    const input: FoulsInput = {
      claims: [],
      sources: new Map(),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined,
      brief: brief as any
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'answered-by-builder')).toBe(false)
  })

  it('an agreement through an agent with no question put to the user gives agreed-by-builder', () => {
    const { dir: _dir, lock } = makePackage()
    // Agreed through the agent door — no user behind it.
    const brief: FoulsInput['brief'] = {
      id: 'b_abc123def456',
      rounds: [],
      agreements: [{ type: 'requirements', by: 'alice', at: '2026-12-11T00:00:00Z', through: 'agent' }]
    }
    const input: FoulsInput = {
      claims: [],
      sources: new Map(),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined,
      brief
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'agreed-by-builder')).toBe(true)
  })

  it('an agreement through elicitation gives no agreed-by-builder foul', () => {
    const { dir: _dir, lock } = makePackage()
    // The harness put the question to the user, so the entry reads elicitation.
    const brief: FoulsInput['brief'] = {
      id: 'b_abc123def456',
      rounds: [],
      agreements: [{ type: 'requirements', by: 'alice', at: '2026-12-11T00:00:00Z', through: 'elicitation' }]
    }
    const input: FoulsInput = {
      claims: [],
      sources: new Map(),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined,
      brief
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'agreed-by-builder')).toBe(false)
  })

  it('the whole chain: agree driven through the agent door fouls on the brief read back from disk', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })

    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    const { agreeVerb } = await import('../src/agree.js')

    const makeBrief = async (): Promise<string> => {
      let brief = openBrief(dir, 'A brief', new Date())
      brief = {
        ...brief,
        requirements: [
          {
            n: 1,
            name: 'Req',
            outcome: 'x',
            givens: [],
            placement: { feature: 'F', existing: false, reason: 'r' },
            behaviour: 'new' as const,
            covers: [],
            agreed: false
          }
        ]
      }
      saveBrief(dir, brief)
      return brief.id
    }

    const buildInput = (id: string): FoulsInput => {
      // The brief on disk, straight from the JSON the agree run wrote.
      const briefOnDisk = JSON.parse(readFileSync(join(dir, 'krudo', 'briefs', `${id}.json`), 'utf8'))
      return {
        claims: [],
        sources: new Map(),
        lock: readLock(dir),
        texts: new Map(),
        agentsText: undefined,
        evidenceAt: undefined,
        brief: briefOnDisk
      }
    }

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
    vi.stubEnv('KRUDO_AGREE_AT', '2026-12-11T10:00:00.000Z')

    // Driven through the agent door (a host marker in the environment): blocked (R9),
    // nothing is agreed, so no foul can arise from what was never written.
    let briefId = await makeBrief()
    vi.stubEnv('CLAUDECODE', '1')
    const agentAnswer = await agreeVerb.run([briefId, 'requirements', '--json'], dir)
    expect(agentAnswer.exit, errText + outText).toBe(1)
    expect(agentAnswer.result).toMatchObject({ blocked: true })
    expect(fouls(buildInput(briefId)).fouls.some((f) => f.rule === 'agreed-by-builder')).toBe(false)
    vi.unstubAllEnvs()

    // Driven through an elicitation (the harness put the question to the user): silent.
    briefId = await makeBrief()
    const elicited = await agreeVerb.run([briefId, 'requirements', '--json'], dir, {
      channel: 'agent',
      agreedBy: 'elicitation'
    })
    expect(elicited.exit, errText + outText).toBe(0)
    expect(fouls(buildInput(briefId)).fouls.some((f) => f.rule === 'agreed-by-builder')).toBe(false)
  })
})

describe('the help of krudo claim guard', () => {
  it('lists the krudo-impl reason beside the krudo-stub and krudo-wait ones', () => {
    expect(guard.help).toContain('// krudo-stub: <reason>')
    expect(guard.help).toContain('krudo-wait: <reason>')
    expect(guard.help).toContain('krudo-impl: <reason>')
  })
})
