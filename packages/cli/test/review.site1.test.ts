import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeReview, type ReviewResult } from '../src/review.js'
import { open as openBrief, save as saveBrief } from '../src/briefstore.js'
import type { Brief } from '../src/briefstore.js'
import { writeLock, LOCK_VERSION, fingerprint } from '../src/lock.js'
import { readClaimSource } from '../src/source.js'

// Site 1 of the missing-Referee paths: roleContext itself fails, so the model
// config is never read and the real runRole is never called.
vi.mock('../src/rolecontext.js', () => ({
  roleContext: async () => {
    throw new Error('no context in this test')
  }
}))

// These tests recall project memory, which runs git and opens the memory store
// as processes: about a second each when the machine is idle, more under the
// full suite, past the default limit of five.
vi.setConfig({ testTimeout: 30_000 })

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-review-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Package helpers (copied from review.test.ts; they are not exported)
// ---------------------------------------------------------------------------

const CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
class F { static _tag = 'F'; static slug = 'f' }
const ft = F as any
class App { static key = 'App'; static _tag = 'App' }
const appTag = App as any
export const r = requirement('I can do it', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () { return yield* appTag }),
    observe: (result) => Effect.gen(function* () {
      const { assert } = yield* appTag
      yield* assert.deepEqual(result, { ok: true })
    })
  })
)
`

const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)
  return dir
}

const makeFrozenBrief = (pkg: string): Brief => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'frozen',
    requirements: [
      {
        n: 1,
        name: 'I can do it',
        outcome: 'It is done',
        givens: [],
        placement: { feature: 'Shopping', existing: false, reason: 'r' },
        behaviour: 'new',
        covers: [],
        agreed: true
      }
    ]
  }
  saveBrief(pkg, brief)
  return brief
}

/** Agree the claim file (write a lock entry). */
const agreeClaimFile = (pkg: string): void => {
  const claimPath = join(pkg, 'krudo', 'r.ts')
  const src = readClaimSource(claimPath, CLAIM_TEXT)
  if (!('claims' in src) || src.claims.length === 0) return
  const claimSrc = src.claims[0]!
  const fp = fingerprint(
    { id: 'r', name: claimSrc.name, givens: claimSrc.givens, executors: claimSrc.executors.map((e) => e.tag) },
    claimSrc
  )
  writeLock(pkg, {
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
        agreed: { by: 'alice', at: new Date().toISOString(), through: 'terminal' },
        history: [],
        notProven: []
      }
    }
  })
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

const run = async (
  args: ReadonlyArray<string>,
  cwd: string,
  deps: { gitChanged: () => ReadonlyArray<string>; runRole?: unknown }
): Promise<number> => {
  capture()
  const review = makeReview(deps as any)
  return review.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo review (site 1: roleContext fails)', () => {
  it('when the Referee cannot even be prepared, the result says the guard rails were not checked', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)

    const deps = {
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>,
      runRole: undefined as any
    }

    const _exit = await run([brief.id, '--json'], pkg, deps)

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.refereeSkipped).toBe(
      'no model configured for the Referee — run `krudo setup config ai:register <provider>` to enable guard rails'
    )
    expect(stderr).toContain('krudo setup config')
  })
})
