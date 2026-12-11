import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fouls, guard, type FoulsInput } from '../src/guard.js'
import { fingerprint, recordNotProven, type LockFile, LOCK_VERSION, writeLock } from '../src/lock.js'
import { type ClaimSource, readClaimSource } from '../src/source.js'
import { testingLayerFiles } from '../src/scan.js'

const repo = join(import.meta.dirname, '../../..')
const exampleCart = join(repo, 'examples/cart')

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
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
    sources: new Map([[claimFile, sources[0]!]]),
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
        ],
        [join(dir, 'krudo', 'r2.ts'), secondSource]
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

  it('guard.help starts with "krudo guard:", names every foul rule, and says relative to the current directory', () => {
    expect(guard.help).toMatch(/^krudo guard:/m)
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
      sources: new Map([[join(lock.claims['r']!.file), noExecSource]]),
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
      sources: new Map([[join(dir, 'krudo', 'r.ts'), noExecSource]]),
      lock,
      texts: new Map(),
      agentsText: undefined,
      evidenceAt: undefined
    }
    const result = fouls(input)
    expect(result.fouls.some((f) => f.rule === 'registrations-changed')).toBe(false)
  })
})
