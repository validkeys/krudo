import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type Claim } from '../src/claims.js'
import {
  agree,
  diffFingerprint,
  fingerprint,
  lockFile,
  LockError,
  lockKey,
  parseLock,
  readLock,
  recordObserveApproved,
  sha256,
  squash,
  writeLock,
  type LockFile
} from '../src/lock.js'
import { type ClaimSource } from '../src/source.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-lock-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Helpers: build a minimal claim and claim source for tests
// ---------------------------------------------------------------------------

const makeClaim = (overrides: Partial<Claim> = {}): Claim => ({
  id: 'shop.add',
  code: undefined,
  featureCode: undefined,
  name: 'I can add',
  feature: 'Shop',
  domain: undefined,
  system: undefined,
  export: 'addToCart',
  file: 'krudo/SHOP-R.add.ts',
  package: '@shop/app',
  dir: 'examples/shop',
  givens: ['shopper'],
  registrationCount: 1,
  executors: ['App'],
  meta: {},
  context: undefined,
  ...overrides
})

const makeSource = (overrides: Partial<ClaimSource> = {}): ClaimSource => ({
  export: 'addToCart',
  name: 'I can add',
  feature: 'Shop',
  givens: ['shopper'],
  executors: [
    {
      tag: 'App',
      act: 'Effect.void',
      observe: '() => Effect.gen(function* () { yield* assert.deepEqual(x, y) })',
      actRange: { start: 0, end: 11 },
      observeRange: { start: 12, end: 60 }
    }
  ],
  ...overrides
})

// ---------------------------------------------------------------------------
// squash and sha256
// ---------------------------------------------------------------------------

describe('squash', () => {
  it('collapses whitespace and trims ends', () => {
    expect(squash('  a  b\n  c  ')).toBe('a b c')
  })

  it('the same content with different indentation gives the same result', () => {
    const a = squash('observe: (result) =>\n  Effect.gen(function* () {\n    yield* assert.deepEqual(x, y)\n  })')
    const b = squash('observe: (result) => Effect.gen(function* () { yield* assert.deepEqual(x, y) })')
    expect(a).toBe(b)
  })
})

describe('sha256', () => {
  it('gives a hex string of 64 characters', () => {
    const h = sha256('hello')
    expect(h).toMatch(/^[0-9a-f]{64}$/)
  })

  it('the same input always gives the same hash', () => {
    expect(sha256('hello')).toBe(sha256('hello'))
  })
})

// ---------------------------------------------------------------------------
// fingerprint
// ---------------------------------------------------------------------------

describe('fingerprint', () => {
  it('the same claim with its observe re-indented gives the same hash', () => {
    const c = makeClaim()
    const s1 = makeSource()
    const s2 = makeSource({
      executors: [
        {
          ...makeSource().executors[0]!,
          observe: '() => Effect.gen(function* () {\n  yield* assert.deepEqual(x, y)\n})'
        }
      ]
    })
    const fp1 = fingerprint(c, s1)
    const fp2 = fingerprint(c, s2)
    expect(fp1.hash).toBe(fp2.hash)
  })

  it('a changed observe gives a different hash, and only that observe hash differs', () => {
    const c = makeClaim()
    const s1 = makeSource()
    const s2 = makeSource({
      executors: [
        {
          ...makeSource().executors[0]!,
          observe: '() => Effect.gen(function* () { yield* assert.deepEqual(x, z) })'
        }
      ]
    })
    const fp1 = fingerprint(c, s1)
    const fp2 = fingerprint(c, s2)
    expect(fp1.hash).not.toBe(fp2.hash)
    expect(fp1.observes[0]!.hash).not.toBe(fp2.observes[0]!.hash)
    // The name and givens did not change.
    expect(fp1.name).toBe(fp2.name)
    expect(fp1.givens).toEqual(fp2.givens)
  })

  it('a renamed claim gives a different hash', () => {
    const fp1 = fingerprint(makeClaim(), makeSource())
    const fp2 = fingerprint(makeClaim({ name: 'I can remove' }), makeSource({ name: 'I can remove' }))
    expect(fp1.hash).not.toBe(fp2.hash)
  })

  it('a reordered given gives a different hash', () => {
    const fp1 = fingerprint(makeClaim({ givens: ['a', 'b'] }), makeSource({ givens: ['a', 'b'] }))
    const fp2 = fingerprint(makeClaim({ givens: ['b', 'a'] }), makeSource({ givens: ['b', 'a'] }))
    expect(fp1.hash).not.toBe(fp2.hash)
  })

  it('a removed registration gives a different hash', () => {
    const twoExecutors: ClaimSource = makeSource({
      executors: [
        makeSource().executors[0]!,
        {
          tag: 'Api',
          act: 'Effect.void',
          observe: '() => Effect.gen(function* () { yield* assert.equal(x, 1) })',
          actRange: { start: 0, end: 11 },
          observeRange: { start: 12, end: 60 }
        }
      ]
    })
    const fp1 = fingerprint(makeClaim({ executors: ['App', 'Api'] }), twoExecutors)
    const fp2 = fingerprint(makeClaim({ executors: ['App'] }), makeSource())
    expect(fp1.hash).not.toBe(fp2.hash)
  })

  it('executor counts that differ throw LockError', () => {
    const c = makeClaim({ executors: ['App', 'Api'] })
    const s = makeSource() // only 1 executor
    expect(() => fingerprint(c, s)).toThrow(LockError)
  })
})

// ---------------------------------------------------------------------------
// lockKey
// ---------------------------------------------------------------------------

describe('lockKey', () => {
  it('a claim with a code is keyed by its code', () => {
    const c = makeClaim({ code: 'SHOP-R.add' })
    expect(lockKey(c)).toBe('SHOP-R.add')
  })

  it('a claim without a code is keyed by its id', () => {
    const c = makeClaim({ code: undefined })
    expect(lockKey(c)).toBe('shop.add')
  })
})

// ---------------------------------------------------------------------------
// writeLock / readLock
// ---------------------------------------------------------------------------

describe('writeLock / readLock', () => {
  it('writeLock then readLock gives back the same lock', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    const lock: LockFile = {
      version: 1,
      claims: {
        'SHOP-R.add': {
          id: 'shop.add',
          file: 'krudo/SHOP-R.add.ts',
          hash: 'abc123',
          name: 'I can add',
          givens: ['shopper'],
          registrations: ['App'],
          observes: [{ boundary: 'App', hash: 'xyz', text: '() => Effect.void' }],
          agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' },
          history: [],
          notProven: []
        }
      }
    }
    writeLock(dir, lock)
    const read = readLock(dir)
    expect(read).toEqual(lock)
  })

  it('readLock of a folder with no lock returns undefined', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    expect(readLock(dir)).toBeUndefined()
  })

  it('readLock of a lock that is not JSON returns undefined', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    writeFileSync(lockFile(dir), 'not json at all')
    expect(readLock(dir)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// diffFingerprint
// ---------------------------------------------------------------------------

describe('diffFingerprint', () => {
  const baseRecord = (): import('../src/lock.js').LockedClaim => ({
    id: 'shop.add',
    file: 'krudo/SHOP-R.add.ts',
    hash: fingerprint(makeClaim(), makeSource()).hash,
    name: squash(makeClaim().name),
    givens: makeClaim().givens.map((g) => (g === null ? '' : squash(g))),
    registrations: ['App'],
    observes: fingerprint(makeClaim(), makeSource()).observes,
    agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' },
    history: [],
    notProven: []
  })

  // Issue #123: two executors registered on the same boundary ('Cli') must be compared
  // independently — the old Map-by-boundary compare deduplicated them into one slot.
  const cliExecutorOne = {
    ...makeSource().executors[0]!,
    tag: 'Cli',
    observe: '() => Effect.gen(function* () { yield* assert.equal(r.exitCode, 0) })'
  }
  const cliExecutorTwo = {
    ...makeSource().executors[0]!,
    tag: 'Cli',
    observe: '() => Effect.gen(function* () { yield* assert.notEqual(r.exitCode, 0) })'
  }
  const twoCliClaim = (): Claim => makeClaim({ executors: ['Cli', 'Cli'] })
  const twoCliSource = (): ClaimSource => makeSource({ executors: [cliExecutorOne, cliExecutorTwo] })
  const twoCliRecord = (): import('../src/lock.js').LockedClaim => ({
    id: 'shop.add',
    file: 'krudo/SHOP-R.add.ts',
    hash: fingerprint(twoCliClaim(), twoCliSource()).hash,
    name: squash(twoCliClaim().name),
    givens: twoCliClaim().givens.map((g) => (g === null ? '' : squash(g))),
    registrations: ['Cli', 'Cli'],
    observes: fingerprint(twoCliClaim(), twoCliSource()).observes,
    agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' },
    history: [],
    notProven: []
  })

  it('an unchanged fingerprint gives no changes', () => {
    const fp = fingerprint(makeClaim(), makeSource())
    const changes = diffFingerprint('shop.add', baseRecord(), fp)
    expect(changes).toHaveLength(0)
  })

  it('a changed observe gives observe-changed with the boundary and both texts', () => {
    const newSource = makeSource({
      executors: [
        { ...makeSource().executors[0]!, observe: '() => Effect.gen(function* () { yield* assert.deepEqual(x, z) })' }
      ]
    })
    const fp = fingerprint(makeClaim(), newSource)
    const locked = baseRecord()
    const changes = diffFingerprint('shop.add', locked, fp)
    expect(changes).toHaveLength(1)
    expect(changes[0]!.kind).toBe('observe-changed')
    const c = changes[0] as import('../src/lock.js').Change & { kind: 'observe-changed' }
    expect(c.boundary).toBe('App')
    expect(c.before).toBeDefined()
    expect(c.after).toBeDefined()
    // A unique boundary keeps its plain name as the label.
    expect(c.label).toBe('App')
  })

  it('with two observes on one boundary, a change to the second carries the position-qualified label', () => {
    const twoApp = makeSource({ executors: [makeSource().executors[0]!, { ...makeSource().executors[0]! }] })
    const claim = makeClaim({ executors: ['App', 'App'] })
    const locked: import('../src/lock.js').LockedClaim = {
      ...baseRecord(),
      registrations: ['App', 'App'],
      observes: fingerprint(claim, twoApp).observes
    }
    // The SECOND executor's observe changes.
    const changed = makeSource({
      executors: [
        makeSource().executors[0]!,
        { ...makeSource().executors[0]!, observe: '() => Effect.gen(function* () { yield* assert.deepEqual(x, z) })' }
      ]
    })
    const changes = diffFingerprint('shop.add', locked, fingerprint(claim, changed))
    const c = changes.find((ch) => ch.kind === 'observe-changed') as import('../src/lock.js').Change & {
      kind: 'observe-changed'
    }
    expect(c.label).toBe('App[1]')
    // `boundary` stays the raw name — it keys observeApproved.
    expect(c.boundary).toBe('App')
  })

  it('with two observes on one boundary, a change to the first is labelled App[0]', () => {
    const twoApp = makeSource({ executors: [makeSource().executors[0]!, { ...makeSource().executors[0]! }] })
    const claim = makeClaim({ executors: ['App', 'App'] })
    const locked: import('../src/lock.js').LockedClaim = {
      ...baseRecord(),
      registrations: ['App', 'App'],
      observes: fingerprint(claim, twoApp).observes
    }
    // The FIRST executor's observe changes.
    const changed = makeSource({
      executors: [
        { ...makeSource().executors[0]!, observe: '() => Effect.gen(function* () { yield* assert.deepEqual(x, z) })' },
        makeSource().executors[0]!
      ]
    })
    const changes = diffFingerprint('shop.add', locked, fingerprint(claim, changed))
    const c = changes.find((ch) => ch.kind === 'observe-changed') as import('../src/lock.js').Change & {
      kind: 'observe-changed'
    }
    expect(c.label).toBe('App[0]')
  })

  it('two executors on one boundary: a changed observe labels its position, like Cli[1]', () => {
    const claim = makeClaim({ executors: ['Cli', 'Cli'] })
    const cliExec = (observe: string) => ({ ...makeSource().executors[0]!, tag: 'Cli', observe })
    const lockedFp = fingerprint(
      claim,
      makeSource({ executors: [cliExec('() => Effect.void'), cliExec('() => Effect.void')] })
    )
    // Only the second Cli entry's observe changes; the first is untouched.
    const fp = fingerprint(
      claim,
      makeSource({ executors: [cliExec('() => Effect.void'), cliExec('() => Effect.void or so')] })
    )
    const changes = diffFingerprint('shop.add', lockedFp, fp)
    expect(changes).toHaveLength(1)
    expect(changes[0]!.kind).toBe('observe-changed')
    const c = changes[0] as import('../src/lock.js').Change & { kind: 'observe-changed' }
    expect(c.boundary).toBe('Cli')
    expect(c.label).toBe('Cli[1]')
  })

  it('a single executor on a boundary keeps the plain label', () => {
    const claim = makeClaim({ executors: ['Cli'] })
    const cliExec = (observe: string) => ({ ...makeSource().executors[0]!, tag: 'Cli', observe })
    const lockedFp = fingerprint(claim, makeSource({ executors: [cliExec('() => Effect.void')] }))
    const fp = fingerprint(claim, makeSource({ executors: [cliExec('() => Effect.void or so')] }))
    const changes = diffFingerprint('shop.add', lockedFp, fp)
    expect(changes).toHaveLength(1)
    expect(changes[0]!.kind).toBe('observe-changed')
    const c = changes[0] as import('../src/lock.js').Change & { kind: 'observe-changed' }
    expect(c.boundary).toBe('Cli')
    expect(c.label).toBe('Cli')
  })

  it('a new name gives name-changed', () => {
    const fp = fingerprint(makeClaim({ name: 'I can remove' }), makeSource({ name: 'I can remove' }))
    const changes = diffFingerprint('shop.add', baseRecord(), fp)
    expect(changes.some((c) => c.kind === 'name-changed')).toBe(true)
  })

  it('other givens gives givens-changed', () => {
    const fp = fingerprint(makeClaim({ givens: ['user'] }), makeSource({ givens: ['user'] }))
    const changes = diffFingerprint('shop.add', baseRecord(), fp)
    expect(changes.some((c) => c.kind === 'givens-changed')).toBe(true)
  })

  it('another registration gives registrations-changed', () => {
    const twoExec: ClaimSource = makeSource({
      executors: [
        makeSource().executors[0]!,
        {
          tag: 'Api',
          act: 'Effect.void',
          observe: '() => Effect.void',
          actRange: { start: 0, end: 11 },
          observeRange: { start: 12, end: 25 }
        }
      ]
    })
    const fp = fingerprint(makeClaim({ executors: ['App', 'Api'] }), twoExec)
    const changes = diffFingerprint('shop.add', baseRecord(), fp)
    expect(changes.some((c) => c.kind === 'registrations-changed')).toBe(true)
  })

  it('changing only the first of two same-boundary observes gives exactly one observe-changed with the first locked text', () => {
    const firstAfter = '() => Effect.gen(function* () { yield* assert.equal(r.exitCode, 1) })'
    const edited = makeSource({ executors: [{ ...cliExecutorOne, observe: firstAfter }, cliExecutorTwo] })
    const changes = diffFingerprint('shop.add', twoCliRecord(), fingerprint(twoCliClaim(), edited))
    expect(changes).toHaveLength(1)
    expect(changes[0]!.kind).toBe('observe-changed')
    const c = changes[0] as import('../src/lock.js').Change & { kind: 'observe-changed' }
    expect(c.boundary).toBe('Cli')
    // The literal issue repro: before must be executor ONE's locked text, not executor two's.
    expect(c.before).toBe(cliExecutorOne.observe)
    expect(c.after).toBe(firstAfter)
  })

  it('changing only the second of two same-boundary observes gives exactly one observe-changed', () => {
    const secondAfter = '() => Effect.gen(function* () { yield* assert.notEqual(r.exitCode, 9) })'
    const edited = makeSource({ executors: [cliExecutorOne, { ...cliExecutorTwo, observe: secondAfter }] })
    const changes = diffFingerprint('shop.add', twoCliRecord(), fingerprint(twoCliClaim(), edited))
    expect(changes).toHaveLength(1)
    expect(changes[0]!.kind).toBe('observe-changed')
    const c = changes[0] as import('../src/lock.js').Change & { kind: 'observe-changed' }
    expect(c.boundary).toBe('Cli')
    expect(c.before).toBe(cliExecutorTwo.observe)
    expect(c.after).toBe(secondAfter)
  })

  it('two unchanged same-boundary observes give no changes', () => {
    const changes = diffFingerprint('shop.add', twoCliRecord(), fingerprint(twoCliClaim(), twoCliSource()))
    expect(changes).toHaveLength(0)
  })

  it('one of two same-boundary executors turned todo gives no changes', () => {
    const todoFirst = makeSource({
      executors: [{ ...cliExecutorOne, todo: 'not yet', observe: '' }, cliExecutorTwo]
    })
    const changes = diffFingerprint('shop.add', twoCliRecord(), fingerprint(twoCliClaim(), todoFirst))
    expect(changes).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// agree
// ---------------------------------------------------------------------------

describe('agree', () => {
  const agreeRecord: import('../src/lock.js').AgreeRecord = {
    by: 'alice',
    at: '2026-12-11T00:00:00.000Z',
    through: 'terminal'
  }

  it('a first run writes every entry with changed: false', async () => {
    const dir = scratch()
    const fp = fingerprint(makeClaim(), makeSource())
    const result = await agree({
      pkgPath: dir,
      entries: [{ claim: makeClaim(), fp, file: 'krudo/SHOP-R.add.ts' }],
      agreed: agreeRecord
    })
    const lock = readLock(dir)
    expect(lock).toBeDefined()
    expect(lock!.claims['shop.add']).toBeDefined()
    expect(result[0]!.changed).toBe(false)
  })

  it('a second run leaves the file byte for byte the same', async () => {
    const dir = scratch()
    const fp = fingerprint(makeClaim(), makeSource())
    const entries = [{ claim: makeClaim(), fp, file: 'krudo/SHOP-R.add.ts' }]
    await agree({ pkgPath: dir, entries, agreed: agreeRecord })
    const before = readFileSync(lockFile(dir), 'utf8')
    await agree({ pkgPath: dir, entries, agreed: agreeRecord })
    const after = readFileSync(lockFile(dir), 'utf8')
    expect(after).toBe(before)
  })

  it('after one observe changed, the entry has the new hash and the old one in history', async () => {
    const dir = scratch()
    const fp1 = fingerprint(makeClaim(), makeSource())
    await agree({
      pkgPath: dir,
      entries: [{ claim: makeClaim(), fp: fp1, file: 'krudo/SHOP-R.add.ts' }],
      agreed: agreeRecord
    })
    const newSource = makeSource({
      executors: [
        { ...makeSource().executors[0]!, observe: '() => Effect.gen(function* () { yield* assert.deepEqual(x, z) })' }
      ]
    })
    const fp2 = fingerprint(makeClaim(), newSource)
    const result = await agree({
      pkgPath: dir,
      entries: [{ claim: makeClaim(), fp: fp2, file: 'krudo/SHOP-R.add.ts' }],
      agreed: { ...agreeRecord, at: '2026-12-12T00:00:00.000Z' }
    })
    expect(result[0]!.changed).toBe(true)
    const lock = readLock(dir)
    const entry = lock!.claims['shop.add']!
    expect(entry.hash).toBe(fp2.hash)
    expect(entry.history.some((h) => h.hash === fp1.hash)).toBe(true)
    // The first agreement date is in history, not overwritten.
    expect(entry.agreed.at).toBe('2026-12-12T00:00:00.000Z')
  })

  it('a claim missing from the new entries is still in the file', async () => {
    const dir = scratch()
    const fp = fingerprint(makeClaim(), makeSource())
    await agree({
      pkgPath: dir,
      entries: [{ claim: makeClaim(), fp, file: 'krudo/SHOP-R.add.ts' }],
      agreed: agreeRecord
    })
    // Agree with no entries.
    await agree({ pkgPath: dir, entries: [], agreed: agreeRecord })
    const lock = readLock(dir)
    expect(lock!.claims['shop.add']).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// observeApproved
// ---------------------------------------------------------------------------

describe('observeApproved', () => {
  const cleared = {
    by: 'krudo (classifier)',
    at: '2027-01-01T00:00:00.000Z',
    auto: true,
    reason: 'strengthened — deepEqual on the cart total still asserts a specific value'
  }
  const userApproved = { by: 'bob', at: '2027-01-02T00:00:00.000Z', auto: false, reason: 'reviewed by hand' }

  // One agreed claim with two executor boundaries, `App` and `Api`.
  const twoBoundaryLock = (): LockFile => ({
    version: 1,
    claims: {
      'SHOP-R.add': {
        id: 'shop.add',
        file: 'krudo/SHOP-R.add.ts',
        hash: 'abc123',
        name: 'I can add',
        givens: ['shopper'],
        registrations: ['App', 'Api'],
        observes: [
          { boundary: 'App', hash: 'xyz-app', text: '() => Effect.void' },
          { boundary: 'Api', hash: 'xyz-api', text: '() => Effect.void' }
        ],
        agreed: { by: 'alice', at: '2026-12-11T00:00:00.000Z', through: 'terminal' },
        history: [],
        notProven: []
      }
    }
  })

  it('writes the record under the named boundary key only', () => {
    const updated = recordObserveApproved(twoBoundaryLock(), 'SHOP-R.add', 'App', cleared)
    expect(updated.claims['SHOP-R.add']!.observeApproved).toEqual({ App: cleared })
    expect(updated.claims['SHOP-R.add']!.observeApproved!['Api']).toBeUndefined()
  })

  it('a second boundary adds a second key and leaves the first untouched', () => {
    const lock = twoBoundaryLock()
    const once = recordObserveApproved(lock, 'SHOP-R.add', 'App', cleared)
    const twice = recordObserveApproved(once, 'SHOP-R.add', 'Api', userApproved)
    expect(twice.claims['SHOP-R.add']!.observeApproved).toEqual({ App: cleared, Api: userApproved })
    // The input lock is untouched — the helper is pure.
    expect(lock.claims['SHOP-R.add']!.observeApproved).toBeUndefined()
  })

  it('a key not in the lock returns the lock unchanged', () => {
    const lock = twoBoundaryLock()
    expect(recordObserveApproved(lock, 'no-such-key', 'App', cleared)).toBe(lock)
  })

  it('writeLock then readLock preserves observeApproved exactly', () => {
    const dir = scratch()
    let lock = recordObserveApproved(twoBoundaryLock(), 'SHOP-R.add', 'App', cleared)
    lock = recordObserveApproved(lock, 'SHOP-R.add', 'Api', userApproved)
    writeLock(dir, lock)
    expect(readLock(dir)).toEqual(lock)
  })

  it('a lock written without observeApproved reads back with it undefined', () => {
    const dir = scratch()
    writeLock(dir, twoBoundaryLock())
    const read = parseLock(readFileSync(lockFile(dir), 'utf8'))
    expect(read!.claims['SHOP-R.add']!.observeApproved).toBeUndefined()
    // Back-compat without a version bump: the same JSON parses as version 1.
    expect(read!.version).toBe(1)
  })
})
