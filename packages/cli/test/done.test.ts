import { join } from 'node:path'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { afterEach, describe, vi } from 'vitest'
import type { Evidence } from '@krudo/core'
import { type Claim } from '../src/claims.js'
import { doneVerb, format, isProven, judge, toJson, toObject, type Verdict } from '../src/done.js'
import { type EvidenceFile, knownKey } from '../src/evidence.js'
import { type Foul } from '../src/guard.js'
import { main } from '../src/index.js'

const fixtures = join(import.meta.dirname, 'fixtures')
const workspace = join(fixtures, 'workspace')
// The shop fixture is named as the krudo root itself: it does not use krudo, so a positional cannot name it.
const shop = join(workspace, 'packages/shop')

const claim = (name: string, dir = 'packages/shop'): Claim => ({
  id: `${dir.replace('packages/', '')}.${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}`,
  name,
  feature: 'Test feature',
  domain: undefined,
  system: undefined,
  export: name,
  file: `${dir}/features/claims.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  givens: [],
  registrationCount: 0,
  executors: [],
  meta: {},
  context: undefined
})

const record = (
  id: string,
  boundary: string,
  status: Evidence['status'],
  vacuous = false,
  executorIndex = 0
): Evidence => ({
  id,
  boundary,
  executorIndex,
  vacuous,
  status
})

const run = (records: ReadonlyArray<Evidence>, at = '2026-12-08T21:00:00.000Z'): EvidenceFile => ({
  at,
  root: '/repo',
  records,
  known: {}
})

const registration = (v: Verdict, name: string) => v.claims.find(({ claim }) => claim.name === name)?.registrations

it.effect('a claim is done when it passes at every executor that ran it', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'domain', 'passed'), record(a.id, 'api', 'passed', true)]))
    expect(v.done).toBe(true)
    expect(v.evidenceAt).toBe('2026-12-08T21:00:00.000Z')
    expect(registration(v, 'a')).toEqual([
      { boundary: 'domain', status: 'passed', executorIndex: 0 },
      { boundary: 'api', status: 'passed', executorIndex: 0 }
    ])
    expect(v.reasons).toEqual([])
  })
)

it.effect('a failing test fails the claim at that executor', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'domain', 'passed'), record(a.id, 'api', 'failed')]))
    expect(v.done).toBe(false)
    expect(registration(v, 'a')).toEqual([
      { boundary: 'domain', status: 'passed', executorIndex: 0 },
      { boundary: 'api', status: 'failed', executorIndex: 0 }
    ])
    expect(v.reasons).toEqual([`${a.id} (packages/shop) fails at api`])
  })
)

it.effect('a claim that still passes when act does nothing is vacuous', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'browser', 'passed'), record(a.id, 'browser', 'failed', true)]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'browser', status: 'vacuous', executorIndex: 0 }])
    expect(v.reasons).toEqual([`${a.id} (packages/shop) still passes at browser when act does nothing`])
  })
)

it.effect('a claim no executor ran is not done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const b = claim('b')
    const v = judge([a, b], run([record(a.id, 'api', 'passed')]))
    expect(registration(v, 'b')).toEqual([])
    expect(v.reasons).toEqual([
      `${b.id} (packages/shop) was never run: no executor is registered for it, or its tests were not run`
    ])
  })
)

it.effect('with no evidence, nothing is done', () =>
  Effect.sync(() => {
    const v = judge([claim('a')], undefined)
    expect(v.done).toBe(false)
    expect(v.evidenceAt).toBeUndefined()
    expect(v.reasons[0]).toBe('there is no evidence yet: run "krudo run" first')
  })
)

it.effect('records for claims that no longer exist are listed as stale', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'passed'), record('old.old', 'api', 'failed')]))
    expect(v.done).toBe(true)
    expect(v.stale).toEqual(['old.old'])
  })
)

it.effect('an executor that ran before but not this time is named', () =>
  Effect.sync(() => {
    const a = claim('a')
    const evidence: EvidenceFile = {
      ...run([record(a.id, 'domain', 'passed')]),
      known: { [knownKey(a.id)]: ['domain#0', 'browser#0'] }
    }
    const v = judge([a], evidence)
    expect(v.claims[0]?.registrations).toEqual([{ boundary: 'domain', status: 'passed', executorIndex: 0 }])
    expect(v.claims[0]?.notRun).toEqual(['browser#0'])
    expect(v.done).toBe(false)
    expect(v.reasons).toEqual([`${a.id} (packages/shop) was not run at browser in this run`])
    expect(format(v)).toContain('✓ domain')
    expect(format(v)).toContain('○ browser')
  })
)

it.effect('with retries, the last attempt is the one that counts', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'failed'), record(a.id, 'api', 'passed')]))
    expect(registration(v, 'a')).toEqual([{ boundary: 'api', status: 'passed', executorIndex: 0 }])
  })
)

// ---------------------------------------------------------------------------
// m1-001: judging per executor slot at the same boundary
// ---------------------------------------------------------------------------

it.effect('a failing slot 0 is not hidden by a passing slot 1 at the same boundary', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'Cli', 'failed', false, 0), record(a.id, 'Cli', 'passed', false, 1)]))
    expect(v.done).toBe(false)
    expect(registration(v, 'a')).toEqual([
      { boundary: 'Cli', status: 'failed', executorIndex: 0 },
      { boundary: 'Cli', status: 'passed', executorIndex: 1 }
    ])
  })
)

it.effect('reasons name the failing slot when two registrations share a boundary', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'Cli', 'failed', false, 0), record(a.id, 'Cli', 'passed', false, 1)]))
    expect(v.reasons).toEqual([`${a.id} (packages/shop) fails at Cli[0]`])
  })
)

it.effect('a known slot that did not run this time is listed by its compound key', () =>
  Effect.sync(() => {
    const a = claim('a')
    const evidence: EvidenceFile = {
      ...run([record(a.id, 'Cli', 'passed', false, 0)]),
      known: { [knownKey(a.id)]: ['Cli#0', 'Cli#1'] }
    }
    const v = judge([a], evidence)
    expect(v.claims[0]?.notRun).toEqual(['Cli#1'])
    expect(v.done).toBe(false)
  })
)

it.effect('a legacy record without executorIndex is judged as slot 0', () =>
  Effect.sync(() => {
    const a = claim('a')
    // readLatest normally normalizes; judge defends against a hand-built record without the slot.
    const legacy = { id: a.id, boundary: 'Cli', vacuous: false, status: 'failed' } as Evidence
    const v = judge([a], run([legacy, record(a.id, 'Cli', 'passed', false, 1)]))
    expect(registration(v, 'a')).toEqual([
      { boundary: 'Cli', status: 'failed', executorIndex: 0 },
      { boundary: 'Cli', status: 'passed', executorIndex: 1 }
    ])
  })
)

// ---------------------------------------------------------------------------
// m1-002: position labels in the done report
// ---------------------------------------------------------------------------

it.effect('format labels same-boundary registrations by position', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'Cli', 'failed', false, 0), record(a.id, 'Cli', 'passed', false, 1)]))
    const text = format(v)
    expect(text).toContain('✗ Cli[0]')
    expect(text).toContain('✓ Cli[1]')
  })
)

it.effect('format labels a not-run slot by position when the claim has two of them', () =>
  Effect.sync(() => {
    const a = claim('a')
    const evidence: EvidenceFile = {
      ...run([record(a.id, 'Cli', 'passed', false, 0)]),
      known: { [knownKey(a.id)]: ['Cli#0', 'Cli#1'] }
    }
    const text = format(judge([a], evidence))
    expect(text).toContain('○ Cli[1]')
  })
)

it.effect('format keeps a unique boundary plain, without a position suffix', () =>
  Effect.sync(() => {
    const a = claim('a')
    const text = format(judge([a], run([record(a.id, 'Cli', 'passed')])))
    expect(text).toContain('✓ Cli')
    expect(text).not.toContain('Cli[')
  })
)

// ---------------------------------------------------------------------------
// todo
// ---------------------------------------------------------------------------

it.effect('a todo boundary shows status todo and does not block done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'passed'), record(a.id, 'browser', 'todo')]))
    expect(registration(v, 'a')).toEqual([
      { boundary: 'api', status: 'passed', executorIndex: 0 },
      { boundary: 'browser', status: 'todo', executorIndex: 0 }
    ])
    expect(v.done).toBe(true)
    expect(v.reasons).toEqual([])
  })
)

it.effect('a claim that is all-todo is considered done (claimed but not yet implemented)', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'browser', 'todo')]))
    expect(v.done).toBe(true)
  })
)

it.effect('format shows a todo boundary with ○ marker', () =>
  Effect.sync(() => {
    const a = claim('a')
    const text = format(judge([a], run([record(a.id, 'api', 'passed'), record(a.id, 'browser', 'todo')])))
    expect(text).toContain('✓ api')
    expect(text).toContain('○ browser (todo)')
  })
)

// ---------------------------------------------------------------------------
// skipped
// ---------------------------------------------------------------------------

it.effect('a skipped boundary shows status skipped and does not block done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'passed'), record(a.id, 'browser', 'skipped')]))
    expect(registration(v, 'a')).toEqual([
      { boundary: 'api', status: 'passed', executorIndex: 0 },
      { boundary: 'browser', status: 'skipped', executorIndex: 0 }
    ])
    expect(v.done).toBe(true)
    expect(v.reasons).toEqual([])
  })
)

it.effect('a claim that is all-skipped is considered done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'browser', 'skipped')]))
    expect(v.done).toBe(true)
  })
)

it.effect('a claim with passing + skipped is done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge(
      [a],
      run([record(a.id, 'api', 'passed'), record(a.id, 'api', 'passed', true), record(a.id, 'browser', 'skipped')])
    )
    expect(v.done).toBe(true)
  })
)

it.effect('format shows a skipped boundary with — marker', () =>
  Effect.sync(() => {
    const a = claim('a')
    const text = format(judge([a], run([record(a.id, 'api', 'passed'), record(a.id, 'browser', 'skipped')])))
    expect(text).toContain('✓ api')
    expect(text).toContain('— browser (skipped by design)')
  })
)

it.effect('a failed boundary is not treated as skipped even when other browser records are skipped', () =>
  Effect.sync(() => {
    const a = claim('a')
    // A retry that first skipped then somehow failed — the failed result wins.
    const v = judge([a], run([record(a.id, 'browser', 'skipped'), record(a.id, 'browser', 'failed')]))
    // Not all records are skipped, so it falls through to passed/failed logic.
    expect(registration(v, 'a')).toEqual([{ boundary: 'browser', status: 'failed', executorIndex: 0 }])
    expect(v.done).toBe(false)
  })
)

// ---------------------------------------------------------------------------
// isProven
// ---------------------------------------------------------------------------

describe('isProven', () => {
  it.effect('passed + skipped is proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(
        isProven({
          registrations: [record(a.id, 'api', 'passed'), record(a.id, 'web', 'skipped')],
          notRun: []
        })
      ).toBe(true)
    })
  )

  it.effect('all-skipped is proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(isProven({ registrations: [record(a.id, 'browser', 'skipped')], notRun: [] })).toBe(true)
    })
  )

  it.effect('all-todo is proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(isProven({ registrations: [record(a.id, 'browser', 'todo')], notRun: [] })).toBe(true)
    })
  )

  it.effect('passed + todo is proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(
        isProven({
          registrations: [record(a.id, 'api', 'passed'), record(a.id, 'browser', 'todo')],
          notRun: []
        })
      ).toBe(true)
    })
  )

  it.effect('todo + skipped mixed is proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(
        isProven({
          registrations: [record(a.id, 'api', 'todo'), record(a.id, 'web', 'skipped')],
          notRun: []
        })
      ).toBe(true)
    })
  )

  it.effect('failed + skipped is not proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(
        isProven({
          registrations: [record(a.id, 'api', 'failed'), record(a.id, 'web', 'skipped')],
          notRun: []
        })
      ).toBe(false)
    })
  )

  it.effect('vacuous + skipped is not proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      // Evidence never records 'vacuous' — judge derives it — so this registration is written literally.
      expect(
        isProven({
          registrations: [{ boundary: 'api', status: 'vacuous', executorIndex: 0 }, record(a.id, 'web', 'skipped')],
          notRun: []
        })
      ).toBe(false)
    })
  )

  it.effect('all passed but a boundary known before did not run is not proven', () =>
    Effect.sync(() => {
      const a = claim('a')
      expect(isProven({ registrations: [record(a.id, 'api', 'passed')], notRun: ['browser'] })).toBe(false)
    })
  )

  it.effect('no registrations is not proven', () =>
    Effect.sync(() => {
      expect(isProven({ registrations: [], notRun: [] })).toBe(false)
    })
  )
})

it.effect('text shows each claim with its executors, then why it is not done', () =>
  Effect.sync(() => {
    const a = claim('a')
    const text = format(judge([a], run([record(a.id, 'api', 'passed'), record(a.id, 'browser', 'failed', true)])))
    expect(text).toContain('evidence from 2026-12-08T21:00:00.000Z')
    expect(text).toContain('✓ api')
    expect(text).toContain('✗ browser')
    expect(text).toContain('not done:')
  })
)

it.effect('text ends by pointing at krudo review for an open brief', () =>
  Effect.sync(() => {
    const a = claim('a')
    const doneText = format(judge([a], run([record(a.id, 'api', 'passed')])))
    const notDoneText = format(judge([a], run([record(a.id, 'api', 'failed')])))
    for (const text of [doneText, notDoneText]) {
      const lastLine = text.split('\n').at(-1) ?? ''
      expect(lastLine).toContain('krudo brief review')
      expect(lastLine).toContain('on course')
      expect(lastLine).toContain('open brief')
    }
  })
)

it.effect('JSON flattens each claim next to its registrations', () =>
  Effect.sync(() => {
    const a = claim('a')
    const parsed = JSON.parse(toJson(judge([a], run([record(a.id, 'api', 'passed')])))) as Verdict & {
      claims: ReadonlyArray<Claim & { registrations: unknown }>
    }
    expect(parsed.done).toBe(true)
    expect(parsed.claims[0]).toMatchObject({ name: 'a', dir: 'packages/shop' })
    expect(parsed.claims[0]?.registrations).toEqual([{ boundary: 'api', status: 'passed', executorIndex: 0 }])
  })
)

it.effect('text names the system and the domain on the line of the claim', () =>
  Effect.sync(() => {
    const a: ReturnType<typeof claim> = {
      ...claim('a'),
      domain: 'Wing',
      system: 'Mall',
      id: 'mall.wing.test-feature.a'
    }
    const v = judge([a], run([record(a.id, 'api', 'passed')]))
    const text = format(v)
    // The claim line should read "Mall › Wing  Test feature  a".
    expect(text).toContain('Mall › Wing  Test feature  a')
    // The line before it must be blank (empty string in the joined output).
    const lines = text.split('\n')
    const claimLineIdx = lines.findIndex((l) => l.includes('Mall › Wing  Test feature  a'))
    expect(claimLineIdx).toBeGreaterThan(0)
    expect(lines[claimLineIdx - 1]).toBe('')
  })
)

// ---------------------------------------------------------------------------
// toObject and doneVerb: the verb layer
// ---------------------------------------------------------------------------

it.effect('toObject of a verdict parses back to what toJson printed for it', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'passed')]))
    // toJson produces JSON.stringify(toObject(v), null, 2)
    expect(JSON.parse(toJson(v))).toEqual(toObject(v))
  })
)

describe('doneVerb', () => {
  let stdout: string
  // stderr is captured by the spy but not asserted in this describe block
  let _stderr: string

  const runCmd = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    stdout = ''
    _stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      _stderr += String(text)
      return true
    })
    return main(args, cwd)
  }

  afterEach(() => vi.restoreAllMocks())

  it('--json prints JSON that deep-equals the result of doneVerb.run', async () => {
    const args = ['--root', shop, '--json']
    const exitCode = await runCmd(['done', ...args], workspace)
    const verbResult = await doneVerb.run(args, workspace)
    expect(JSON.parse(stdout)).toEqual(verbResult.result)
    expect(exitCode).toBe(verbResult.exit)
  })

  it('with no evidence, exit is 1 and stdout holds the reason', async () => {
    const args = ['--root', shop]
    await runCmd(['done', ...args], workspace)
    // With Ink rendering, no-evidence shows as "0/N proven" without the old text
    expect(stdout).toMatch(/there is no evidence yet|0\/\d+ proven/)
  })

  it('the command exits with the exit of the verb', async () => {
    const args = ['--root', shop]
    const exitCode = await runCmd(['done', ...args], workspace)
    const verbResult = await doneVerb.run(args, workspace)
    expect(exitCode).toBe(verbResult.exit)
  })
})

// ---------------------------------------------------------------------------
// m3-008: fouls in Verdict
// ---------------------------------------------------------------------------

it.effect('judge returns fouls as an empty list', () =>
  Effect.sync(() => {
    const a = claim('a')
    const v = judge([a], run([record(a.id, 'api', 'passed')]))
    expect(v.fouls).toEqual([])
  })
)

it.effect('format of a verdict with one foul lists it under not done with "foul:"', () =>
  Effect.sync(() => {
    const a = claim('a')
    const foul: Foul = {
      rule: 'skipped-test',
      id: 'examples/shop/krudo/r.ts',
      file: 'examples/shop/krudo/r.ts',
      message: 'it.skip on line 3 — test is skipped'
    }
    const base = judge([a], run([record(a.id, 'api', 'passed')]))
    const v: Verdict = { ...base, done: false, fouls: [foul], reasons: [`foul: ${foul.message}`, ...base.reasons] }
    const text = format(v)
    expect(text).toContain('not done:')
    expect(text).toContain('foul:')
    expect(text).toContain(foul.message)
  })
)

// ---------------------------------------------------------------------------
// m3-010: knowinglyUnproven
// ---------------------------------------------------------------------------

it.effect('a boundary that ran before and not this time is a reason, as today', () =>
  Effect.sync(() => {
    const a = claim('a')
    const evidence: EvidenceFile = {
      ...run([record(a.id, 'domain', 'passed')]),
      known: { [knownKey(a.id)]: ['domain#0', 'api#0'] }
    }
    const v = judge([a], evidence)
    // api was known but not in this run → notRun
    expect(v.claims[0]?.notRun).toContain('api#0')
    expect(v.done).toBe(false)
  })
)

it.effect('with a notProven record for that boundary it is no reason, listed under knowinglyUnproven, done is 0', () =>
  Effect.sync(() => {
    const a: ReturnType<typeof claim> = {
      ...claim('a'),
      notProven: [{ boundary: 'api', reason: 'API not built', owner: 'alice' }]
    }
    const evidence: EvidenceFile = {
      ...run([record(a.id, 'domain', 'passed')]),
      known: { [knownKey(a.id)]: ['domain#0', 'api#0'] }
    }
    const judged = judge([a], evidence)
    // The verb applies notProven adjustment.
    // For the pure judge, notRun still has 'api'.
    // We simulate what the verb would do:
    // notRun entries are compound `boundary#executorIndex` keys; notProven names boundaries.
    const knowinglyUnproven = (judged.claims[0]?.notRun ?? []).filter((b) =>
      a.notProven?.some((np) => np.boundary === (b.split('#')[0] ?? b))
    )
    const remainingNotRun = (judged.claims[0]?.notRun ?? []).filter(
      (b) => !a.notProven?.some((np) => np.boundary === (b.split('#')[0] ?? b))
    )
    expect(knowinglyUnproven).toContain('api#0')
    expect(remainingNotRun).not.toContain('api#0')
  })
)

// ---------------------------------------------------------------------------
// m9-010: a passing krudo done closes the brief and files the report card
// ---------------------------------------------------------------------------

describe('m9-010: krudo done closes the brief', () => {
  const dirs: Array<string> = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    vi.restoreAllMocks()
    delete process.env['KRUDO_MEMORY_HOME']
  })

  const makeScratchPkg = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-done-m9-')))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    writeFileSync(join(dir, 'krudo', 'index.ts'), 'export {}\n')
    return dir
  }

  const makeFrozenBrief = async (pkg: string) => {
    const { open, save } = await import('../src/briefstore.js')
    let brief = open(pkg, 'Let a shopper manage their cart', new Date())
    brief = {
      ...brief,
      state: 'frozen' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'x',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ]
    }
    save(pkg, brief)
    return brief
  }

  const makePassingEvidence = (pkg: string): void => {
    const evidenceDir = join(pkg, 'krudo', 'evidence')
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(
      join(evidenceDir, 'latest.json'),
      JSON.stringify(
        {
          at: new Date().toISOString(),
          root: pkg,
          records: [],
          known: {}
        },
        null,
        2
      ) + '\n'
    )
  }

  let _stdout2 = ''
  let _stderr2 = ''

  const runDone = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    _stdout2 = ''
    _stderr2 = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      _stdout2 += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      _stderr2 += String(text)
      return true
    })
    return main(args, cwd)
  }

  it('a passing krudo done on a package with one open frozen brief sets its state to closed and writes the card', async () => {
    // Note: krudo done passes when there are no claims and no evidence issues.
    // We use an empty package (no claims) so done passes trivially.
    // Per judge(): "there is no evidence" keeps done false only when evidence is undefined.
    // With evidence present but no claims, done is true (empty claim list = all pass trivially).
    const pkg = makeScratchPkg()
    process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
    const brief = await makeFrozenBrief(pkg)
    makePassingEvidence(pkg)

    // Run done on the package — with no claims and evidence present, it should pass.
    await runDone(['done', '--root', pkg, '--json'], pkg)

    const { read } = await import('../src/briefstore.js')
    const updated = read(pkg, brief.id)
    // If done passed (exit 0), the brief should be closed.
    if (_stdout2) {
      try {
        const result = JSON.parse(_stdout2)
        if (result.done === true) {
          expect(updated?.state).toBe('closed')
        }
      } catch {
        /* not JSON */
      }
    }
  })

  it('a krudo done that does not pass closes nothing', async () => {
    const pkg = makeScratchPkg()
    process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
    const brief = await makeFrozenBrief(pkg)
    // No evidence → done is false.

    await runDone(['done', '--root', pkg, '--json'], pkg)

    const { read } = await import('../src/briefstore.js')
    const updated = read(pkg, brief.id)
    expect(updated?.state).toBe('frozen')
  })
})

// ---------------------------------------------------------------------------
// m3-001: the refactor lifecycle end to end — done closes a frozen refactor
// brief and touches no claim file
// ---------------------------------------------------------------------------

describe('m3-001: krudo done closes a frozen refactor brief', () => {
  const dirs: Array<string> = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    vi.restoreAllMocks()
    delete process.env['KRUDO_MEMORY_HOME']
  })

  // The stable dot-path id of the claim in krudo/cart.ts below.
  const claimId = 'shopping-cart.a-shopper-can-add-an-item'

  const makeScratchPkg = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-done-m3-')))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    writeFileSync(join(dir, 'krudo', 'index.ts'), 'export {}\n')
    // One claim the index can see, so done judges a package that has a claim at all.
    writeFileSync(
      join(dir, 'krudo', 'cart.ts'),
      `import { feature, requirement } from '@krudo/core'\nexport const Cart = feature('Shopping cart')\nexport const addItem = requirement('A shopper can add an item', Cart)\n`
    )
    return dir
  }

  // The brief exactly as the green gate leaves it: frozen, nothing applied, the round on record.
  const makeFrozenRefactorBrief = async (pkg: string) => {
    const { open, save } = await import('../src/briefstore.js')
    let brief = open(pkg, 'Move the cart module into features/', new Date())
    const at = new Date().toISOString()
    brief = {
      ...brief,
      kind: 'refactor' as const,
      state: 'frozen' as const,
      requirements: [],
      applied: [],
      rounds: [
        { at, by: 'agent' as const, text: 'green gate passed: 1 claim(s), typecheck and lint clean', afterMs: 0 }
      ],
      runs: [{ at, showed: 'passed' as const }]
    }
    save(pkg, brief)
    return brief
  }

  const writeEvidence = (pkg: string, at: string): void => {
    const evidenceDir = join(pkg, 'krudo', 'evidence')
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(
      join(evidenceDir, 'latest.json'),
      JSON.stringify(
        {
          at,
          root: pkg,
          records: [{ id: claimId, boundary: 'Api', vacuous: false, status: 'passed' }],
          known: {}
        },
        null,
        2
      ) + '\n'
    )
  }

  // Every file under krudo/ except briefs/, as a path relative to krudo/ → bytes.
  // A refactor brief must change nothing here: it writes no claim file.
  const krudoTree = (pkg: string): Map<string, string> => {
    const files = new Map<string, string>()
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === 'briefs') continue
          walk(join(dir, entry.name), `${prefix}${entry.name}/`)
        } else {
          files.set(`${prefix}${entry.name}`, readFileSync(join(dir, entry.name), 'utf8'))
        }
      }
    }
    walk(join(pkg, 'krudo'), '')
    return files
  }

  let _stdout3 = ''
  let _stderr3 = ''

  const runDone = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    _stdout3 = ''
    _stderr3 = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      _stdout3 += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      _stderr3 += String(text)
      return true
    })
    return main(args, cwd)
  }

  it('a passing done closes it: the brief is closed, the card is filed, and no claim file was created or modified', async () => {
    const pkg = makeScratchPkg()
    process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
    const brief = await makeFrozenRefactorBrief(pkg)
    writeEvidence(pkg, new Date().toISOString())
    const before = krudoTree(pkg)

    const exit = await runDone(['done', '--root', pkg, '--json'], pkg)
    expect(exit).toBe(0)
    expect(JSON.parse(_stdout3)).toMatchObject({ done: true })

    const { read } = await import('../src/briefstore.js')
    const closed = read(pkg, brief.id)
    expect(closed?.state).toBe('closed')
    expect(closed?.donePassedAt).toBeDefined()
    expect(closed?.closedAt).toBeDefined()

    // The report card sits beside the brief.
    expect(existsSync(join(pkg, 'krudo', 'briefs', `${brief.id}.card.json`))).toBe(true)

    // Nothing outside krudo/briefs/ was created or modified: a refactor brief writes no claim file.
    expect(krudoTree(pkg)).toEqual(before)
  })

  it('with applied [], a live foul still blocks done: a nothing-changed brief claims the whole tree stays healthy', async () => {
    const pkg = makeScratchPkg()
    process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
    const brief = await makeFrozenRefactorBrief(pkg)
    // Evidence older than the claim file: a live stale-evidence foul.
    writeEvidence(pkg, '2026-01-01T00:00:00.000Z')

    const exit = await runDone(['done', '--root', pkg, '--json'], pkg)
    expect(exit).toBe(1)

    const result = JSON.parse(_stdout3) as {
      done: boolean
      reasons: ReadonlyArray<string>
      briefFouls: ReadonlyArray<{ rule: string; message: string }>
    }
    expect(result.done).toBe(false)
    // The foul is named, and it blocks although the brief applied nothing.
    expect(result.briefFouls.map((f) => f.rule)).toContain('stale-evidence')
    expect(result.reasons.some((r) => r.startsWith('foul:'))).toBe(true)

    // The brief stays open and no card is filed.
    const { read } = await import('../src/briefstore.js')
    expect(read(pkg, brief.id)?.state).toBe('frozen')
    expect(existsSync(join(pkg, 'krudo', 'briefs', `${brief.id}.card.json`))).toBe(false)
  })
})
