import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Effect } from 'effect'
import type { ModelPort } from '@krudo/agents'
import { makeAnalyse } from '../src/analyse.js'
import { fouls, type FoulsInput } from '../src/guard.js'
import { fingerprint, type LockFile, LOCK_VERSION, readLock, writeLock } from '../src/lock.js'
import { readClaimSource } from '../src/source.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-analyse-')))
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

// ---------------------------------------------------------------------------
// Build a scratch package with one claim and a lock agreed on the ORIGINAL observe
// ---------------------------------------------------------------------------

const makePackage = (): { dir: string; lock: LockFile } => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)

  const sourceResult = readClaimSource(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)
  if ('error' in sourceResult) throw new Error(`parse error: ${sourceResult.error}`)
  const claimSrc = sourceResult.claims[0]!
  const fp = fingerprint(
    { id: 'r', name: claimSrc.name, givens: claimSrc.givens, executors: claimSrc.executors.map((e) => e.tag) },
    claimSrc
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
        agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' },
        history: [],
        notProven: []
      }
    }
  }
  writeLock(dir, lock)
  return { dir, lock }
}

// ---------------------------------------------------------------------------
// A restricted fouls() input, the way guard's tests build one
// ---------------------------------------------------------------------------

const makeFoulsInput = (dir: string, claimText: string, lock: LockFile | undefined): FoulsInput => {
  const claimFile = join(dir, 'krudo', 'r.ts')
  const sourceResult = readClaimSource(claimFile, claimText)
  const sources = !('error' in sourceResult) ? sourceResult.claims : []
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
    texts: new Map([[claimFile, { text: claimText, mtimeMs: 0 }]]),
    agentsText: undefined,
    evidenceAt: undefined
  }
}

// ---------------------------------------------------------------------------
// A scripted port that counts its asks
// ---------------------------------------------------------------------------

const makePort = (answers: Array<unknown>): ModelPort & { calls: () => number } => {
  let index = 0
  let calls = 0
  return {
    calls: () => calls,
    ask: () =>
      Effect.sync(() => {
        calls++
        const answer = answers[index++]
        if (answer instanceof Error) throw answer
        return answer
      })
  }
}

// ---------------------------------------------------------------------------
// The verb under test, with the injected port
// ---------------------------------------------------------------------------

const runAnalyse = async (port: ModelPort, args: ReadonlyArray<string>, dir: string) =>
  makeAnalyse({ modelPort: port }).run([...args], dir)

describe('krudo claim analyse (through makeAnalyse with an injected port)', () => {
  it('a strengthened verdict clears the foul: exit 0, observeApproved.App written with auto true, and a follow-up fouls() is quiet', async () => {
    const { dir } = makePackage()
    // The observe changed after the agreement — an observe-changed foul exists.
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    const port = makePort([
      {
        verdict: 'strengthened',
        reason: 'assert.equal now checks exitCode where the old observe called a non-existent method'
      }
    ])
    const result = await runAnalyse(port, ['--root', dir, 'r'], dir)
    expect(result.exit).toBe(0)
    // The lock on disk now records the approval for the App boundary.
    const lock = readLock(dir)!
    const approved = lock.claims['r']!.observeApproved!.App!
    expect(approved.by).toBe('krudo (classifier)')
    expect(approved.auto).toBe(true)
    expect(approved.reason).toContain('strengthened')
    expect(typeof approved.at).toBe('string')
    // A follow-up fouls() call no longer reports observe-changed for that boundary.
    const after = fouls(makeFoulsInput(dir, CLAIM_TEXT_CHANGED_OBSERVE, readLock(dir)))
    expect(after.fouls.some((f) => f.rule === 'observe-changed')).toBe(false)
    expect(port.calls()).toBe(1)
    // The cleared boundary is named in the JSON result.
    expect(result.result.cleared).toBe(1)
    expect(result.result.analysed[0]!.boundary).toBe('App')
    expect(result.result.analysed[0]!.cleared).toBe(true)
  })

  it('a weakened verdict blocks: exit 1, the analysis is printed, and the lock on disk is unchanged', async () => {
    const { dir } = makePackage()
    const before = readLock(dir)
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    const port = makePort([
      {
        verdict: 'weakened',
        reason: 'assert.deepEqual now expects { ok: false } where the old observe expected { ok: true }'
      }
    ])
    const result = await runAnalyse(port, ['--root', dir, 'r'], dir)
    expect(result.exit).toBe(1)
    expect([...result.diagnostics, result.text].join('\n')).toContain('weakened')
    expect(result.result.blocked).toBe(1)
    expect(result.result.cleared).toBe(0)
    // The lock file on disk is untouched — no observeApproved.
    const after = readLock(dir)!
    expect(after.claims['r']!.observeApproved).toBeUndefined()
    expect(after).toEqual(before)
    expect(result.result.next).toContain('krudo claim agree r observe')
  })

  it('an ambiguous verdict blocks the same way: exit 1 and no mutation', async () => {
    const { dir } = makePackage()
    const before = readLock(dir)
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    const port = makePort([{ verdict: 'ambiguous', reason: 'the helper moved but the assertions read the same' }])
    const result = await runAnalyse(port, ['--root', dir, 'r'], dir)
    expect(result.exit).toBe(1)
    expect([...result.diagnostics, result.text].join('\n')).toContain('ambiguous')
    expect(result.result.blocked).toBe(1)
    const after = readLock(dir)!
    expect(after.claims['r']!.observeApproved).toBeUndefined()
    expect(after).toEqual(before)
  })

  it('a boundary already in observeApproved is skipped with no model call and exit 0', async () => {
    const { dir } = makePackage()
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED_OBSERVE)
    // Approve the App boundary in writing before the verb runs.
    const lock = readLock(dir)!
    writeLock(dir, {
      ...lock,
      claims: {
        ...lock.claims,
        r: {
          ...lock.claims['r']!,
          observeApproved: {
            App: { by: 'bob', at: '2027-01-01T00:00:00.000Z', auto: false, reason: 'reviewed by hand' }
          }
        }
      }
    })
    const port = makePort([])
    const result = await runAnalyse(port, ['--root', dir, 'r'], dir)
    expect(port.calls()).toBe(0)
    expect(result.exit).toBe(0)
    expect(result.result.skipped).toBe(1)
    expect(result.result.analysed[0]!.verdict).toBe('already-approved')
    // The existing approval is left exactly as it was.
    const after = readLock(dir)!
    expect(after.claims['r']!.observeApproved!.App!.by).toBe('bob')
  })

  it('no fouls: the observe matches the lock, exit 0 with a nothing-to-analyse message and zero model calls', async () => {
    const { dir } = makePackage()
    const port = makePort([])
    const result = await runAnalyse(port, ['--root', dir, 'r'], dir)
    expect(port.calls()).toBe(0)
    expect(result.exit).toBe(0)
    expect(result.text).toContain('nothing to analyse')
    expect(result.result.analysed).toHaveLength(0)
  })

  it('an unknown claim exits 1 with a diagnostic naming it and zero model calls', async () => {
    const { dir } = makePackage()
    const port = makePort([])
    const result = await runAnalyse(port, ['--root', dir, 'no-such-claim'], dir)
    expect(port.calls()).toBe(0)
    expect(result.exit).toBe(1)
    expect(result.diagnostics.join(' ')).toContain('no-such-claim')
  })
})
