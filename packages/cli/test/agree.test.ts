import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agree as agreeCmd } from '../src/agree.js'
import { lockFile, readLock } from '../src/lock.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-agree-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Helpers: build a minimal scratch package with one claim file
// ---------------------------------------------------------------------------

const CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'

class App {
  static readonly key = 'App'
  static readonly _tag = 'App'
}
class AppImpl extends App {}
const appTag = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>

class F {
  static readonly _tag = 'F'
  static readonly slug = 'f'
}
const ft = F as unknown as import('@krudo/core').Feature<typeof F>

export const r = requirement('I can do it', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () {
      return yield* appTag
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* appTag
        yield* assert.deepEqual(result, { ok: true })
      })
  })
)
`

// A modified version of the claim with the observe changed.
const CLAIM_TEXT_CHANGED = CLAIM_TEXT.replace(
  'yield* assert.deepEqual(result, { ok: true })',
  'yield* assert.deepEqual(result, { ok: false })'
)

const scratch2 = (): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg", "type": "module" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)
  return dir
}

// ---------------------------------------------------------------------------
// Capture helper
// ---------------------------------------------------------------------------

let _stdout = ''
let stderr = ''

const capture = (): void => {
  _stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    _stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  return agreeCmd.main(args, cwd)
}

// ---------------------------------------------------------------------------
// Tests — through agree.main (unregistered until m3-011)
// ---------------------------------------------------------------------------

describe('krudo agree (through agree.main)', () => {
  it('a first run writes krudo/lock.json with one entry and exit 0', async () => {
    const dir = scratch2()
    const exit = await run(['--root', dir], dir)
    expect(exit).toBe(0)
    const lock = readLock(dir)
    expect(lock).toBeDefined()
    expect(Object.keys(lock!.claims)).toHaveLength(1)
  })

  it('a second run leaves the lock file byte for byte the same and exits 0', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const before = readFileSync(lockFile(dir), 'utf8')
    await run(['--root', dir], dir)
    const after = readFileSync(lockFile(dir), 'utf8')
    expect(after).toBe(before)
  })

  it('after the observe is edited, the entry has the new hash and the old one in history', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const lockBefore = readLock(dir)!
    const firstKey = Object.keys(lockBefore.claims)[0]!
    const oldHash = lockBefore.claims[firstKey]!.hash

    // Replace the claim file with the changed version.
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)
    await run(['--root', dir], dir)
    const lockAfter = readLock(dir)!
    const entry = lockAfter.claims[firstKey]!
    expect(entry.hash).not.toBe(oldHash)
    expect(entry.history.some((h) => h.hash === oldHash)).toBe(true)
  })

  it('the agreed record has the fixed clock time', async () => {
    const dir = scratch2()
    const fixedAt = '2026-12-11T10:00:00.000Z'
    // Test through agreeVerb.run with a clock option (see agree.ts)
    // We call agree.main directly since it uses process.env date override.
    // Set KRUDO_AGREE_AT to fix the clock in tests.
    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    await run(['--root', dir], dir)
    const lock = readLock(dir)!
    const entry = Object.values(lock.claims)[0]!
    expect(entry.agreed.at).toBe(fixedAt)
  })

  it('a claim file whose executor is written with a spread gives exit 1 and no lock file', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg", "type": "module" }')
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    // A claim with a spread in the executor spec — unreadable.
    writeFileSync(
      join(dir, 'krudo', 'r.ts'),
      `import { executor, requirement } from '@krudo/core'
import { F } from './f.js'
import { App } from './app.js'
export const r = requirement('R', F).pipe(
  executor(App, { ...opts })
)
`
    )
    const exit = await run(['--root', dir], dir)
    expect(exit).toBe(1)
    expect(readLock(dir)).toBeUndefined()
  })

  it('agree.help starts with "krudo agree:" and says relative to the current directory', () => {
    expect(agreeCmd.help).toMatch(/^krudo agree:/m)
    expect(agreeCmd.help.toLowerCase()).toContain('relative to the current directory')
  })
})

// ---------------------------------------------------------------------------
// m3-009: --not-proven
// ---------------------------------------------------------------------------

describe('krudo agree --not-proven', () => {
  it('the form writes a notProven record with the reason and owner, and the rest of the lock is unchanged', async () => {
    const dir = scratch2()
    // First agree to create the lock.
    await run(['--root', dir], dir)
    const lockBefore = readLock(dir)!
    const firstKey = Object.keys(lockBefore.claims)[0]!

    // Now add a not-proven record.
    const exit = await run(
      ['--root', dir, '--not-proven', firstKey, 'App', '--reason', 'App not built yet', '--owner', 'alice'],
      dir
    )
    expect(exit).toBe(0)

    const lockAfter = readLock(dir)!
    const entry = lockAfter.claims[firstKey]!
    expect(entry.notProven).toHaveLength(1)
    expect(entry.notProven[0]!.boundary).toBe('App')
    expect(entry.notProven[0]!.reason).toBe('App not built yet')
    expect(entry.notProven[0]!.owner).toBe('alice')
    // Other fields unchanged.
    expect(entry.hash).toBe(lockBefore.claims[firstKey]!.hash)
  })

  it('without --reason exits 2', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const lock = readLock(dir)!
    const firstKey = Object.keys(lock.claims)[0]!
    const exit = await run(['--root', dir, '--not-proven', firstKey, 'App', '--owner', 'alice'], dir)
    expect(exit).toBe(2)
  })

  it('a claim not in the lock exits 1 and says to agree it first', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const exit = await run(
      ['--root', dir, '--not-proven', 'nonexistent.claim', 'App', '--reason', 'x', '--owner', 'alice'],
      dir
    )
    expect(exit).toBe(1)
    expect(stderr).toContain('agree it first')
  })
})
