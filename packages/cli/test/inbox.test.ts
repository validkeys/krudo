import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeInbox, type InboxResult } from '../src/inbox.js'
import { open as openBrief, save as saveBrief, type Brief } from '../src/briefstore.js'
import { makeChange } from '../src/change.js'
import {
  change as commit,
  failing,
  noGh,
  repo,
  runRole,
  SAVES,
  saveNineTaskDesign,
  scriptedAsk
} from './changefixture.js'
import {
  record as recordDesign,
  saveDesign,
  saveGateRun,
  type Design,
  type GateItem,
  type GateRun
} from '../src/designstore.js'
import {
  record as recordChange,
  saveRun,
  saveTarget,
  type ChangeItem,
  type ChangeRecord,
  type ChangeRun,
  type Target
} from '../src/changestore.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-inbox-')))
  dirs.push(dir)
  return dir
}

/** A krudo root: a package of its own, so the workspace resolves to it. */
const root = (): string => {
  const dir = scratch()
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@krudo/example', type: 'module' }))
  return dir
}

// ---------------------------------------------------------------------------
// Fixtures — written with the real stores, so the verb reads what the verbs write
// ---------------------------------------------------------------------------

/** A brief in the state the test names, saved under the package. */
const brief = (pkg: string, text: string, openedAt: string, mutate: (b: Brief) => Brief = (b) => b): Brief => {
  let b = openBrief(pkg, text, new Date(openedAt))
  b = { ...mutate({ ...b, openedAt }), openedAt }
  saveBrief(pkg, b)
  return b
}

const design = (overrides: Partial<Design> = {}): Design => ({
  id: 'd_0123456789ab',
  goal: 'Let a shopper remove an item',
  openedAt: '2026-12-23T10:00:00.000Z',
  baseCommit: 'a'.repeat(40),
  source: 'planner',
  state: 'proposed',
  summary: 'A Remove button.',
  decisions: [],
  interfaces: [],
  phases: [],
  ...overrides
})

const gateItem = (n: number, kind: 'finding' | 'unverified', text: string): GateItem => ({
  n,
  kind,
  gate: 'blast-radius',
  key: `k${n}`,
  severity: 'error',
  text,
  ...(kind === 'unverified' ? { verifiedBy: 'a source in designs.sources' } : {})
})

const designRun = (items: ReadonlyArray<GateItem>): GateRun => ({
  at: '2026-12-23T10:05:00.000Z',
  revision: 'a'.repeat(40),
  gates: [],
  items,
  callers: [],
  coverage: [],
  sources: [],
  passedOver: []
})

const target = (): Target => ({
  given: 'branch:feat',
  kind: 'branch',
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  baseLabel: 'main',
  headLabel: 'feat',
  files: []
})

const change = (id: string, overrides: Partial<ChangeRecord> = {}): ChangeRecord => ({
  id,
  openedAt: '2026-12-23T10:00:00.000Z',
  state: 'opened',
  target: target(),
  ...overrides
})

const changeItem = (n: number, kind: 'finding' | 'unverified', text: string): ChangeItem => ({
  n,
  kind,
  gate: 'guard',
  key: `k${n}`,
  severity: 'error',
  text,
  ...(kind === 'unverified' ? { verifiedBy: 'a source in designs.sources' } : {})
})

const changeRun = (items: ReadonlyArray<ChangeItem>, overrides: Partial<ChangeRun> = {}): ChangeRun => ({
  at: '2026-12-23T10:05:00.000Z',
  revision: 'b'.repeat(40),
  gates: [],
  items,
  contract: [],
  coverage: [],
  sources: [],
  passedOver: [],
  ...overrides
})

const decision = <K extends string>(decision: K, targets: ReadonlyArray<string> = ['1']) => ({
  at: '2026-12-23T10:30:00.000Z',
  actor: 'Kay',
  channel: 'terminal' as const,
  decision,
  targets
})

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<{ exit: 0 | 1 | 2; result: InboxResult }> => {
  const { run } = makeInbox()
  const answer = await run(args, cwd)
  return { exit: answer.exit, result: answer.result }
}

const rowsOf = (result: InboxResult) => result.rows.map((r) => [r.noun, r.id, r.blocked, r.next])

// ---------------------------------------------------------------------------
// The rows (I1, decision 89)
// ---------------------------------------------------------------------------

describe('krudo inbox list — the rows', () => {
  it('a brief waiting for its requirements is one row: answer when the last round is the agent’s, agree when it is the user’s', async () => {
    const dir = root()
    const pkg = dir
    const asked = brief(pkg, 'Add a remove button', '2026-12-23T09:00:00.000Z')
    const answered = brief(pkg, 'Add a coupon field', '2026-12-23T09:30:00.000Z', (b) => ({
      ...b,
      rounds: [{ at: '2026-12-23T09:31:00.000Z', by: 'user' as const, text: 'coupons only', afterMs: 5000 }]
    }))
    const { exit, result } = await run(['--json', '--root', dir], dir)
    expect(exit).toBe(0)
    expect(rowsOf(result)).toEqual([
      ['brief', asked.id, true, `krudo brief answer ${asked.id} "<your words>"`],
      ['brief', answered.id, true, `krudo brief agree ${answered.id} requirements`]
    ])
    expect(result.rows.map((r) => r.title)).toEqual(['Add a remove button', 'Add a coupon field'])
  })

  it('a brief with pending gaps agrees the proposals, a proposed brief agrees the tests, and the rest wait on nobody', async () => {
    const dir = root()
    const pkg = dir
    const gaps = brief(pkg, 'Gap brief', '2026-12-23T09:00:00.000Z', (b) => ({
      ...b,
      state: 'gap-check' as const,
      proposals: [{ status: 'pending' as const, why: 'a missing claim', changeRequests: [] }]
    }))
    const tests = brief(pkg, 'Tests brief', '2026-12-23T09:10:00.000Z', (b) => ({ ...b, state: 'proposed' as const }))
    brief(pkg, 'Agreed brief', '2026-12-23T09:20:00.000Z', (b) => ({ ...b, state: 'agreed' as const }))
    brief(pkg, 'Generating brief', '2026-12-23T09:25:00.000Z', (b) => ({ ...b, state: 'generating' as const }))
    brief(pkg, 'Frozen brief', '2026-12-23T09:30:00.000Z', (b) => ({ ...b, state: 'frozen' as const }))
    brief(pkg, 'Closed brief', '2026-12-23T09:35:00.000Z', (b) => ({ ...b, state: 'closed' as const }))
    brief(pkg, 'Archived brief', '2026-12-23T09:40:00.000Z', (b) => ({ ...b, archived: true }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      ['brief', gaps.id, true, `krudo brief agree ${gaps.id} proposals --pass <n,n>`],
      ['brief', tests.id, true, `krudo brief agree ${tests.id} tests`]
    ])
  })

  it('a gap-check brief with no pending gap waits for nobody', async () => {
    const dir = root()
    brief(dir, 'Settled gaps', '2026-12-23T09:00:00.000Z', (b) => ({ ...b, state: 'gap-check' as const }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(result.rows).toEqual([])
  })

  it('a refactor brief in agreed or frozen waits on nobody: the green gate and krudo done need no word from the user (issue 143)', async () => {
    const dir = root()
    brief(dir, 'Refactor agreed', '2026-12-23T09:00:00.000Z', (b) => ({
      ...b,
      kind: 'refactor' as const,
      state: 'agreed' as const,
      requirements: []
    }))
    brief(dir, 'Refactor frozen', '2026-12-23T09:10:00.000Z', (b) => ({
      ...b,
      kind: 'refactor' as const,
      state: 'frozen' as const,
      requirements: [],
      applied: []
    }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(result.rows).toEqual([])
  })

  it('a design not fully agreed is one row with the part still to agree; an agreed design is none', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'proposed' }))
    saveDesign(dir, design({ id: 'd_bbbbbbbbbbbb', state: 'shape-agreed', goal: 'The second' }))
    saveDesign(dir, design({ id: 'd_cccccccccccc', state: 'tasks-agreed', goal: 'The third' }))
    saveDesign(dir, design({ id: 'd_dddddddddddd', state: 'agreed', goal: 'The fourth' }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      ['design', 'd_aaaaaaaaaaaa', true, 'krudo feature agree d_aaaaaaaaaaaa shape'],
      ['design', 'd_bbbbbbbbbbbb', true, 'krudo feature agree d_bbbbbbbbbbbb tasks'],
      ['design', 'd_cccccccccccc', true, 'krudo feature agree d_cccccccccccc shape']
    ])
    expect(result.rows.map((r) => r.title)).toEqual(['Let a shopper remove an item', 'The second', 'The third'])
  })

  it('a change opened with nothing open and no review at head waits for a review an agent may run', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    saveTarget(dir, change('c_bbbbbbbbbbbb', { openedAt: '2026-12-23T11:00:00.000Z' }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      ['change', 'c_aaaaaaaaaaaa', false, 'krudo change review c_aaaaaaaaaaaa'],
      ['change', 'c_bbbbbbbbbbbb', false, 'krudo change review c_bbbbbbbbbbbb']
    ])
  })

  it('a change reviewed at the recorded head waits for the user to agree', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    saveRun(
      dir,
      'c_aaaaaaaaaaaa',
      changeRun([], {
        review: {
          at: '2026-12-23T11:00:00.000Z',
          revision: 'b'.repeat(40),
          summary: 'It saves.',
          digest: [],
          findings: []
        }
      })
    )
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([['change', 'c_aaaaaaaaaaaa', true, 'krudo change agree c_aaaaaaaaaaaa']])
  })

  it('a change that delivers one task of nine shows only what its run holds: the work of the other eight tasks is no one’s decision here', async () => {
    const dir = root()
    // The design has nine tasks; the change delivers T1, and its run holds the items of T1 alone.
    saveDesign(
      dir,
      design({
        id: 'd_aaaaaaaaaaaa',
        state: 'agreed',
        interfaces: [
          {
            name: 'Save',
            signature: 'Save(key string): Promise<void>',
            path: 'internal/domain/order.go',
            new: false,
            rules: []
          }
        ],
        phases: [
          {
            name: 'All',
            goal: '',
            tasks: [
              { id: 'T1', title: 'Save', paths: [{ path: 'internal/domain/order.go', new: false }] },
              ...Array.from({ length: 8 }, (_, i) => ({
                id: `T${i + 2}`,
                title: `Next ${i + 2}`,
                paths: [{ path: `internal/domain/t${i + 2}.go`, new: true }]
              }))
            ]
          }
        ]
      })
    )
    saveTarget(
      dir,
      change('c_aaaaaaaaaaaa', { design: 'd_aaaaaaaaaaaa', delivers: ['T1'], openedAt: '2026-12-23T11:00:00.000Z' })
    )
    saveRun(dir, 'c_aaaaaaaaaaaa', changeRun([changeItem(1, 'unverified', 'no source is configured')]))
    const { result } = await run(['--json', '--root', dir], dir)
    // One item, one row: the eight tasks the change does not deliver make no rows.
    expect(rowsOf(result)).toEqual([['change', 'c_aaaaaaaaaaaa', false, 'a source in designs.sources']])
  })

  it('end to end: change open --delivers T1 on the nine-task design gives one row, and without --delivers nine', async () => {
    // The real flow, no seed: open a change against the nine-task design and read the inbox it lands in.
    const scenario = async (delivers: ReadonlyArray<string> | undefined) => {
      const { root } = repo()
      commit(root, { 'internal/domain/order.go': SAVES })
      saveNineTaskDesign(root)
      const { open } = makeChange({ runRole, modelPort: failing(), ask: scriptedAsk().ask, gh: noGh })
      const args = ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab']
      const answer = await open.run(
        [...args, ...(delivers === undefined ? [] : ['--delivers', delivers.join(',')])],
        root
      )
      expect(answer.exit).toBe(1)
      // No source is configured, so the contract check of each asked interface is an unverified item.
      expect(answer.result.items).toHaveLength(delivers === undefined ? 9 : 1)
      const { result } = await run(['--json', '--root', root], root)
      return rowsOf(result).filter((row) => row[1] === answer.result.change)
    }
    const one = await scenario(['T1'])
    expect(one).toEqual([['change', expect.any(String), false, 'a source in designs.sources']])
    expect(await scenario(undefined)).toHaveLength(9)
  })

  it('a change agreed or rejected waits on nobody', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa', { state: 'agreed' }))
    saveTarget(dir, change('c_bbbbbbbbbbbb', { state: 'rejected' }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(result.rows).toEqual([])
  })

  it('an open item of the last run is one row each: a finding waits on the user, an unverified check on the step that verifies it; the thing itself is not listed', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'proposed', openedAt: '2026-12-23T10:00:00.000Z' }))
    saveGateRun(dir, 'd_aaaaaaaaaaaa', designRun([gateItem(1, 'finding', 'who calls removeItem could not be asked')]))
    saveDesign(
      dir,
      design({ id: 'd_bbbbbbbbbbbb', state: 'tasks-agreed', goal: 'The second', openedAt: '2026-12-23T09:00:00.000Z' })
    )
    saveGateRun(dir, 'd_bbbbbbbbbbbb', designRun([gateItem(2, 'unverified', 'no source is configured')]))
    saveTarget(dir, change('c_aaaaaaaaaaaa', { openedAt: '2026-12-23T11:00:00.000Z' }))
    saveRun(
      dir,
      'c_aaaaaaaaaaaa',
      changeRun([changeItem(1, 'finding', 'a skipped test'), changeItem(2, 'finding', 'a stub')])
    )
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      [
        'design',
        'd_aaaaaaaaaaaa',
        true,
        'Fix what item 1 names, or krudo feature agree d_aaaaaaaaaaaa shape --pass 1 --reason "<why>"'
      ],
      [
        'change',
        'c_aaaaaaaaaaaa',
        true,
        'Fix what item 1 names, or krudo change agree c_aaaaaaaaaaaa --pass 1 --reason "<why>"'
      ],
      [
        'change',
        'c_aaaaaaaaaaaa',
        true,
        'Fix what item 2 names, or krudo change agree c_aaaaaaaaaaaa --pass 2 --reason "<why>"'
      ],
      // The unverified check is not the user's decision: it comes after theirs, with the step that verifies it.
      ['design', 'd_bbbbbbbbbbbb', false, 'a source in designs.sources']
    ])
    expect(result.rows.map((r) => r.item)).toEqual([
      { number: 1, kind: 'finding', gate: 'blast-radius', text: 'who calls removeItem could not be asked' },
      { number: 1, kind: 'finding', gate: 'guard', text: 'a skipped test' },
      { number: 2, kind: 'finding', gate: 'guard', text: 'a stub' },
      { number: 2, kind: 'unverified', gate: 'blast-radius', text: 'no source is configured' }
    ])
    expect(result.rows.every((r) => r.item !== undefined)).toBe(true)
  })

  it('an unverified check is one row for the step that verifies it, which an agent may run: a change’s review item names the review', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    saveRun(
      dir,
      'c_aaaaaaaaaaaa',
      changeRun([
        {
          ...changeItem(1, 'unverified', 'no review exists at the head'),
          gate: 'review',
          verifiedBy: 'krudo change review c_aaaaaaaaaaaa'
        }
      ])
    )
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa' }))
    saveGateRun(dir, 'd_aaaaaaaaaaaa', designRun([gateItem(1, 'unverified', 'no source is configured')]))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      ['change', 'c_aaaaaaaaaaaa', false, 'krudo change review c_aaaaaaaaaaaa'],
      ['design', 'd_aaaaaaaaaaaa', false, 'a source in designs.sources']
    ])
  })

  it('a finding waits on the user: its row says fix first, then the pass-over', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    saveRun(dir, 'c_aaaaaaaaaaaa', changeRun([changeItem(1, 'finding', 'a skipped test')]))
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'shape-agreed' }))
    saveGateRun(dir, 'd_aaaaaaaaaaaa', designRun([gateItem(1, 'finding', 'who calls removeItem could not be asked')]))
    const { result } = await run(['--json', '--root', dir], dir)
    // Both wait on the user and opened at the same minute: the order falls to the id.
    expect(rowsOf(result)).toEqual([
      [
        'change',
        'c_aaaaaaaaaaaa',
        true,
        'Fix what item 1 names, or krudo change agree c_aaaaaaaaaaaa --pass 1 --reason "<why>"'
      ],
      [
        'design',
        'd_aaaaaaaaaaaa',
        true,
        'Fix what item 1 names, or krudo feature agree d_aaaaaaaaaaaa tasks --pass 1 --reason "<why>"'
      ]
    ])
  })

  it('an unverified check that names no verifying step waits on the user, as a finding does', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    const { verifiedBy: _named, ...unnamed } = changeItem(1, 'unverified', 'the head is not in this repository')
    saveRun(dir, 'c_aaaaaaaaaaaa', changeRun([unnamed]))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      [
        'change',
        'c_aaaaaaaaaaaa',
        true,
        'Fix what item 1 names, or krudo change agree c_aaaaaaaaaaaa --pass 1 --reason "<why>"'
      ]
    ])
  })

  it('the text of an item row says what the item says', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    saveRun(
      dir,
      'c_aaaaaaaaaaaa',
      changeRun([changeItem(1, 'finding', 'sleep: timer = setTimeout(fn, 250) — sleep or wait found')])
    )
    const { run: verb } = makeInbox()
    const answer = await verb(['--root', dir], dir)
    expect(answer.text).toContain('— item 1 (finding, guard): sleep: timer = setTimeout(fn, 250) — sleep or wait found')
  })

  it('a passed-over item is not open; a run older than the pass-over is not read back', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa' }))
    saveGateRun(dir, 'd_aaaaaaaaaaaa', {
      ...designRun([gateItem(1, 'finding', 'who calls removeItem could not be asked')]),
      items: [
        {
          ...gateItem(1, 'finding', 'who calls removeItem could not be asked'),
          passed: { reason: 'Known', at: '2026-12-23T11:00:00.000Z', by: 'Kay' }
        }
      ]
    })
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('passed over', ['1']))
    saveDesign(dir, design({ id: 'd_bbbbbbbbbbbb', state: 'tasks-agreed', goal: 'The second' }))
    const { result } = await run(['--json', '--root', dir], dir)
    // The passed-over item is no longer open, so the design itself is the row again.
    expect(rowsOf(result)).toEqual([
      ['design', 'd_aaaaaaaaaaaa', true, 'krudo feature agree d_aaaaaaaaaaaa shape'],
      ['design', 'd_bbbbbbbbbbbb', true, 'krudo feature agree d_bbbbbbbbbbbb shape']
    ])
  })
})

// ---------------------------------------------------------------------------
// The order (I2, decision 90)
// ---------------------------------------------------------------------------

describe('krudo inbox list — the order', () => {
  it('the user’s own decisions come first, then what an agent may run, each oldest first, ties by id; next is the first row’s', async () => {
    const dir = root()
    const pkg = dir
    const proposed = brief(pkg, 'Proposed tests', '2026-12-23T12:00:00.000Z', (b) => ({
      ...b,
      state: 'proposed' as const
    }))
    saveTarget(dir, change('c_bbbbbbbbbbbb', { openedAt: '2026-12-23T08:00:00.000Z' }))
    saveTarget(dir, change('c_aaaaaaaaaaaa', { openedAt: '2026-12-23T09:00:00.000Z' }))
    // The same openedAt breaks by id.
    saveTarget(dir, change('c_dddddddddddd', { openedAt: '2026-12-23T08:00:00.000Z' }))
    saveTarget(dir, change('c_cccccccccccc', { openedAt: '2026-12-23T08:00:00.000Z' }))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(rowsOf(result)).toEqual([
      ['brief', proposed.id, true, `krudo brief agree ${proposed.id} tests`],
      ['change', 'c_bbbbbbbbbbbb', false, 'krudo change review c_bbbbbbbbbbbb'],
      ['change', 'c_cccccccccccc', false, 'krudo change review c_cccccccccccc'],
      ['change', 'c_dddddddddddd', false, 'krudo change review c_dddddddddddd'],
      ['change', 'c_aaaaaaaaaaaa', false, 'krudo change review c_aaaaaaaaaaaa']
    ])
    expect(result.next).toBe(`krudo brief agree ${proposed.id} tests`)
  })

  it('an empty screen says nothing waits, exit 0', async () => {
    const dir = root()
    const { exit, result } = await run(['--json', '--root', dir], dir)
    expect(exit).toBe(0)
    expect(result.rows).toEqual([])
    expect(result.next).toBe('Nothing is waiting on the user.')
  })
})

// ---------------------------------------------------------------------------
// What it reads (decision 91)
// ---------------------------------------------------------------------------

describe('krudo inbox list — what it reads', () => {
  it('it is a read: no git, no gh — the fixture is not even a repository, and a review counts at the recorded head', async () => {
    const dir = root()
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    saveRun(
      dir,
      'c_aaaaaaaaaaaa',
      changeRun([], {
        review: {
          at: '2026-12-23T11:00:00.000Z',
          revision: 'c'.repeat(40),
          summary: 'Stale review',
          digest: [],
          findings: []
        }
      })
    )
    const { exit, result } = await run(['--json', '--root', dir], dir)
    expect(exit).toBe(0)
    // The review is not at the recorded head (bbb…), so the next step is the review again.
    expect(rowsOf(result)).toEqual([['change', 'c_aaaaaaaaaaaa', false, 'krudo change review c_aaaaaaaaaaaa']])
  })

  it('a folder that is not a design or a change is named in invalid, never fatal to the rows', async () => {
    const dir = root()
    mkdirSync(join(dir, 'krudo', 'designs', 'junk'), { recursive: true })
    mkdirSync(join(dir, 'krudo', 'changes', 'junk'), { recursive: true })
    saveTarget(dir, change('c_aaaaaaaaaaaa'))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(result.invalid.map((i) => i.path)).toEqual(['krudo/changes/junk', 'krudo/designs/junk'])
    expect(rowsOf(result)).toEqual([['change', 'c_aaaaaaaaaaaa', false, 'krudo change review c_aaaaaaaaaaaa']])
  })

  it('a --root that is not there is usage, exit 2', async () => {
    const { exit } = await run(['--json', '--root', '/nope/inbox'], '/tmp')
    expect(exit).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// The first-pass rate (L3, decision 93)
// ---------------------------------------------------------------------------

describe('krudo inbox list — the rate', () => {
  it('an agreed design or change is first-pass when its ledger holds no pass-over and no refusal or rejection', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'agreed', goal: 'Clean' }))
    saveDesign(dir, design({ id: 'd_bbbbbbbbbbbb', state: 'agreed', goal: 'Passed over once' }))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('shape agreed', ['shape']))
    recordDesign(dir, 'd_bbbbbbbbbbbb', decision('passed over', ['1']))
    recordDesign(dir, 'd_bbbbbbbbbbbb', decision('shape agreed', ['shape']))
    saveDesign(dir, design({ id: 'd_cccccccccccc', state: 'proposed', goal: 'Not agreed' }))
    // A design whose shape alone is agreed is not agreed, so it counts in neither.
    saveDesign(dir, design({ id: 'd_dddddddddddd', state: 'shape-agreed', goal: 'Shape only' }))
    recordDesign(dir, 'd_dddddddddddd', decision('shape agreed', ['shape']))
    saveTarget(dir, change('c_aaaaaaaaaaaa', { state: 'agreed' }))
    recordChange(dir, 'c_aaaaaaaaaaaa', decision('rejected'))
    recordChange(dir, 'c_aaaaaaaaaaaa', decision('agreed'))
    const { exit, result } = await run(['--json', '--root', dir], dir)
    expect(exit).toBe(0)
    expect(result.rates).toEqual([
      { noun: 'design', agreed: 2, firstPass: 1 },
      { noun: 'change', agreed: 1, firstPass: 0 }
    ])
  })

  it('a change agreed after a refused agree is not first-pass, as a design is not', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'agreed', goal: 'Refused once' }))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('agree refused', ['1']))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('shape agreed', ['shape']))
    saveTarget(dir, change('c_aaaaaaaaaaaa', { state: 'agreed' }))
    recordChange(dir, 'c_aaaaaaaaaaaa', decision('agree refused', ['1']))
    recordChange(dir, 'c_aaaaaaaaaaaa', decision('agreed'))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(result.rates).toEqual([
      { noun: 'design', agreed: 1, firstPass: 0 },
      { noun: 'change', agreed: 1, firstPass: 0 }
    ])
  })

  it('an assignment on the ledger is neither a pass-over nor a refusal: the design stays first-pass', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'agreed', goal: 'Clean' }))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('shape agreed', ['shape']))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('tasks agreed', ['tasks']))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('assigned', ['shipper']))
    const { result } = await run(['--json', '--root', dir], dir)
    expect(result.rates[0]).toEqual({ noun: 'design', agreed: 1, firstPass: 1 })
  })

  it('an empty root reads 0/0, and the text names both rows on one line', async () => {
    const dir = root()
    const { run: verb } = makeInbox()
    const answer = await verb(['--root', dir], dir)
    expect(answer.result.rates).toEqual([
      { noun: 'design', agreed: 0, firstPass: 0 },
      { noun: 'change', agreed: 0, firstPass: 0 }
    ])
    expect(answer.text).toContain('first-pass designs 0/0, changes 0/0')
  })

  it('the text names the rates of a fuller screen on one line', async () => {
    const dir = root()
    saveDesign(dir, design({ id: 'd_aaaaaaaaaaaa', state: 'agreed', goal: 'Clean' }))
    recordDesign(dir, 'd_aaaaaaaaaaaa', decision('shape agreed', ['shape']))
    const { run: verb } = makeInbox()
    const answer = await verb(['--root', dir], dir)
    expect(answer.text).toContain('first-pass designs 1/1, changes 0/0')
  })
})
