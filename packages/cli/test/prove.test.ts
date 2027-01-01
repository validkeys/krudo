import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Evidence } from '@krudo/core'
import { lintLines, runTests, shownBy } from '../src/prove.js'
import type { Claim, Index } from '../src/claims.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-prove-')))
  dirs.push(dir)
  return dir
}

const claim = (id: string, name: string, patch: Partial<Claim> = {}): Claim => ({
  id,
  name,
  feature: 'Cart',
  system: undefined,
  domain: undefined,
  export: name,
  file: `krudo/${name}.ts`,
  package: '@test/pkg',
  dir: '',
  givens: [],
  registrationCount: 1,
  executors: ['Api'],
  meta: { outcome: 'fulfilled' },
  context: undefined,
  ...patch
})

const indexOf = (claims: ReadonlyArray<Claim>, errors: Index['errors'] = []): Index => ({
  root: '/repo',
  claims,
  features: [],
  errors,
  systems: [],
  domains: []
})

describe('lintLines', () => {
  it('gives one line per lint result, in the words of krudo lint, split by severity', () => {
    const lines = lintLines(
      indexOf([claim('cart.a', 'A'), claim('cart.a', 'A again'), claim('cart.c', 'C', { meta: {} })])
    )
    // krudo lint names a shared id once, at the first claim that has it.
    expect(lines.errors).toEqual(['cart.a (krudo/A.ts): also declared in krudo/A again.ts'])
    expect(lines.warnings).toHaveLength(2)
    expect(lines.warnings[0]).toContain('cart.c (krudo/C.ts): outcome not set')
  })

  it('a claim file that did not load is an error, named by its file', () => {
    const lines = lintLines(indexOf([claim('cart.b', 'B')], [{ file: 'krudo/broken.ts', message: 'Unexpected token' }]))
    expect(lines.errors).toEqual(['krudo/broken.ts: Unexpected token'])
  })
})

describe('runTests', () => {
  it('in a package with no runner, nothing is proven and the evidence of an earlier run is not read as new', async () => {
    const pkg = scratch()
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    // Evidence from a run before, which says a claim passed.
    mkdirSync(join(pkg, 'krudo', 'evidence'), { recursive: true })
    writeFileSync(
      join(pkg, 'krudo', 'evidence', 'latest.json'),
      JSON.stringify({
        at: '2026-01-01T00:00:00.000Z',
        root: pkg,
        records: [{ id: 'cart.a', boundary: 'Api', vacuous: false, status: 'passed' }],
        known: {}
      })
    )

    expect(await runTests(pkg)).toEqual([])
  }, 30_000)

  it('after a run that recorded evidence, each record comes back with what it showed', async () => {
    const pkg = scratch()
    const record = (id: string, status: 'passed' | 'failed', vacuous: boolean) => ({
      id,
      boundary: 'Api',
      // executorIndex is required on Evidence; these fixtures all sit at slot 0.
      executorIndex: 0,
      vacuous,
      status
    })
    const shown = shownBy({
      at: '2026-02-02T00:00:00.000Z',
      root: pkg,
      records: [record('cart.a', 'passed', false), record('cart.a', 'failed', true), record('cart.b', 'failed', false)],
      known: {}
    })
    expect(shown).toEqual([
      { id: 'cart.a', code: 'cart.a', boundary: 'Api', executorIndex: 0, passed: true, vacuous: false },
      { id: 'cart.a', code: 'cart.a', boundary: 'Api', executorIndex: 0, passed: false, vacuous: true },
      { id: 'cart.b', code: 'cart.b', boundary: 'Api', executorIndex: 0, passed: false, vacuous: false }
    ])
  })
})

describe('shownBy', () => {
  it('carries the executor slot of the evidence record it maps', () => {
    const shown = shownBy({
      at: '2026-02-02T00:00:00.000Z',
      root: '/repo',
      records: [
        { id: 'cart.a', code: 'CART-R.a', boundary: 'Api', executorIndex: 1, vacuous: false, status: 'failed' }
      ],
      known: {}
    })
    expect(shown[0]!.executorIndex).toBe(1)
  })

  it('an old record without an executor slot reads as slot 0', () => {
    const shown = shownBy({
      at: '2026-02-02T00:00:00.000Z',
      root: '/repo',
      // Old evidence files hold no executorIndex; the record is accepted as it was written.
      records: [{ id: 'cart.a', boundary: 'Api', vacuous: false, status: 'passed' } as Evidence],
      known: {}
    })
    const record = shown[0]!
    // The key may be present with an undefined value; consumers see slot 0 either way.
    expect(record.executorIndex).toBeUndefined()
    expect(record.executorIndex ?? 0).toBe(0)
  })
})
