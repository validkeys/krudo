import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuleVerdict } from '@krudo/agents'
import {
  CHANGE_FILES,
  CHANGE_ID,
  changeDir,
  changeFile,
  changeGateNames,
  changesDir,
  decisionsOf,
  listChanges,
  newChangeId,
  nextOf,
  readChange,
  readRun,
  record,
  renderSummaryMd,
  saveRun,
  saveTarget,
  type ChangeRecord,
  type ChangeRun,
  type Target
} from '../src/changestore.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-change-'))
  dirs.push(dir)
  return dir
}

const target = (given = 'branch:feat'): Target => ({
  given,
  kind: 'branch',
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  baseLabel: 'main',
  headLabel: 'feat',
  files: [
    { path: 'internal/domain/order.go', status: 'M' },
    { path: 'internal/storage/old.go', status: 'D' }
  ]
})

const change = (overrides: Partial<ChangeRecord> = {}): ChangeRecord => ({
  id: 'c_0123456789ab',
  openedAt: '2026-12-23T10:00:00.000Z',
  state: 'opened',
  target: target(),
  ...overrides
})

const run = (overrides: Partial<ChangeRun> = {}): ChangeRun => ({
  at: '2026-12-23T10:00:00.000Z',
  revision: 'b'.repeat(40),
  gates: [{ gate: 'rules', status: 'clean' }],
  items: [],
  contract: [],
  coverage: [],
  sources: [],
  passedOver: [],
  ...overrides
})

const reviewed = (overrides: Partial<NonNullable<ChangeRun['review']>> = {}): ChangeRun =>
  run({
    review: {
      at: '2026-12-23T10:05:00.000Z',
      revision: 'b'.repeat(40),
      summary: 'The domain saves through a port.',
      digest: [{ path: 'internal/domain/order.go', digest: 'Declares Save.' }],
      findings: [{ path: 'internal/domain/order.go', line: 11, severity: 'warning', text: 'Nil for now.' }],
      ...overrides
    }
  })

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

describe('krudo change store', () => {
  it('an id is c_ and twelve hex, and the four files are named as C12 names them', () => {
    for (let i = 0; i < 20; i++) expect(newChangeId()).toMatch(/^c_[0-9a-f]{12}$/)
    expect(CHANGE_ID.test('c_0123456789ab')).toBe(true)
    expect(CHANGE_ID.test('d_0123456789ab')).toBe(false)
    expect(CHANGE_ID.test('c_0123456789ABC')).toBe(false)
    expect([...CHANGE_FILES].sort()).toEqual(['decisions.jsonl', 'findings.json', 'summary.md', 'target.json'])
    expect(changeFile('c_0123456789ab', 'summary.md')).toBe('krudo/changes/c_0123456789ab/summary.md')
  })

  it('a change is written to target.json and reads back the same, with the folder created', () => {
    const root = scratch()
    saveTarget(root, change({ design: 'd_0123456789ab', brief: 'b_0123456789ab' }))
    expect(existsSync(join(root, 'krudo/changes/c_0123456789ab/target.json'))).toBe(true)
    expect(readChange(root, 'c_0123456789ab')).toEqual({
      ok: true,
      change: change({ design: 'd_0123456789ab', brief: 'b_0123456789ab' })
    })
    // A state change is the same record, written again.
    saveTarget(root, change({ state: 'agreed' }))
    expect(readChange(root, 'c_0123456789ab')).toEqual({ ok: true, change: change({ state: 'agreed' }) })
  })

  it('an unknown id, a folder that is not there and a record that does not read are refused, naming the file', () => {
    const root = scratch()
    expect(readChange(root, 'nope')).toEqual({
      ok: false,
      message: '"nope" is not a change id (c_ and twelve hex characters)'
    })
    expect(readChange(root, 'c_000000000000')).toEqual({
      ok: false,
      message: 'no change c_000000000000 under the krudo root'
    })
    mkdirSync(changeDir(root, 'c_000000000000'), { recursive: true })
    writeFileSync(join(changeDir(root, 'c_000000000000'), 'target.json'), '{not json')
    expect(readChange(root, 'c_000000000000')).toEqual({
      ok: false,
      message: 'krudo/changes/c_000000000000/target.json has no readable record'
    })
  })

  it('a delivers list krudo cannot read stops the record: a present but invalid delivers is never delivers nothing', () => {
    const root = scratch()
    // ["T1", ""] on the record would read as a change that delivers nothing,
    // which holds it to every task — the opposite of what it says.
    saveTarget(root, change({ design: 'd_0123456789ab' }))
    const file = join(changeDir(root, 'c_0123456789ab'), 'target.json')
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const write = (delivers: unknown): void => {
      writeFileSync(file, `${JSON.stringify({ ...record, delivers }, null, 2)}\n`)
    }
    write(['T1', ''])
    expect(readChange(root, 'c_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/changes/c_0123456789ab/target.json has no delivers krudo knows (task ids)'
    })
    // The same for an empty list and a list that is not strings; the list is the change's word.
    write([])
    expect(readChange(root, 'c_0123456789ab')).toMatchObject({ ok: false })
    write('T1')
    expect(readChange(root, 'c_0123456789ab')).toMatchObject({ ok: false })
    // A list that reads is kept, and its change is named by the list as invalid nowhere.
    write(['T1', 'T3'])
    expect(readChange(root, 'c_0123456789ab')).toMatchObject({ ok: true, change: { delivers: ['T1', 'T3'] } })
    // The list verb names the folder and never stops for it.
    saveTarget(root, change({ id: 'c_111111111111', openedAt: '2026-12-23T11:00:00.000Z' }))
    write(['T1', ''])
    const listed = listChanges(root)
    expect(listed.invalid).toEqual([
      {
        path: 'krudo/changes/c_0123456789ab',
        reason: 'krudo/changes/c_0123456789ab/target.json has no delivers krudo knows (task ids)'
      }
    ])
    expect(listed.changes.map((c) => c.id)).toEqual(['c_111111111111'])
  })

  it('a record that delivers but names no design stops the read: the hand-edited word gets an answer', () => {
    const root = scratch()
    // krudo itself never writes delivers without design (change open refuses
    // --delivers with no --design); only a hand-edited target.json gets here.
    saveTarget(root, change({ delivers: ['T1'] }))
    expect(readChange(root, 'c_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/changes/c_0123456789ab/target.json has delivers but no design: add design to target.json'
    })
    // A record that names the design still reads, delivers and all.
    saveTarget(root, change({ design: 'd_0123456789ab', delivers: ['T1'] }))
    expect(readChange(root, 'c_0123456789ab')).toMatchObject({
      ok: true,
      change: { design: 'd_0123456789ab', delivers: ['T1'] }
    })
  })

  it('the gate run is written to findings.json and reads back; a run that does not read is none', () => {
    const root = scratch()
    saveTarget(root, change())
    saveRun(root, 'c_0123456789ab', reviewed())
    expect(readRun(root, 'c_0123456789ab')).toEqual(reviewed())
    expect(readRun(root, 'c_ffffffffffff')).toBeUndefined()
    writeFileSync(join(changeDir(root, 'c_0123456789ab'), 'findings.json'), '[]')
    expect(readRun(root, 'c_0123456789ab')).toBeUndefined()
  })

  it('rules-verdict is a gate, listed between contract and claims', () => {
    expect(changeGateNames).toEqual(['rules', 'guard', 'scope', 'contract', 'rules-verdict', 'claims', 'review'])
  })

  it('a review with ruleVerdicts saves and reads back through findings.json unchanged', () => {
    const root = scratch()
    saveTarget(root, change())
    const verdicts: ReadonlyArray<RuleVerdict> = [
      { id: 'R1', kept: true, evidence: 'internal/domain/order.go:4 keeps it' },
      { id: 'R2', kept: false, evidence: 'internal/domain/order.go:3 drops it' }
    ]
    const run = reviewed({ ruleVerdicts: verdicts })
    saveRun(root, 'c_0123456789ab', run)
    expect(readRun(root, 'c_0123456789ab')).toEqual(run)
  })

  it('decisions.jsonl only appends: a second process reopening the folder finds the first line before the second', () => {
    const root = scratch()
    const first = {
      at: '2026-12-23T10:00:00.000Z',
      actor: 'Kay',
      channel: 'terminal' as const,
      decision: 'opened' as const,
      targets: ['branch:feat']
    }
    record(root, 'c_0123456789ab', first)
    const before = readFileSync(join(changesDir(root), 'c_0123456789ab', 'decisions.jsonl'), 'utf8')
    const second = { ...first, at: '2026-12-23T10:01:00.000Z', decision: 'reviewed' as const }
    record(root, 'c_0123456789ab', second)
    const after = readFileSync(join(changesDir(root), 'c_0123456789ab', 'decisions.jsonl'), 'utf8')
    expect(after.startsWith(before)).toBe(true)
    expect(decisionsOf(root, 'c_0123456789ab').map((d) => d.decision)).toEqual(['opened', 'reviewed'])
    expect(decisionsOf(root, 'c_ffffffffffff')).toEqual([])
    // A line that is not JSON counts as none.
    writeFileSync(join(changesDir(root), 'c_0123456789ab', 'decisions.jsonl'), `${after}not json\n`)
    expect(decisionsOf(root, 'c_0123456789ab')).toHaveLength(2)
  })

  it('list names every change newest first with its state and next step, and a folder that cannot be read with its reason', () => {
    const root = scratch()
    saveTarget(root, change({ id: 'c_000000000001', openedAt: '2026-12-23T09:00:00.000Z' }))
    saveRun(
      root,
      'c_000000000001',
      run({
        items: [{ n: 1, kind: 'finding', gate: 'rules', key: 'rules:x', severity: 'error', text: 'A violation.' }]
      })
    )
    saveTarget(root, change({ id: 'c_000000000002', openedAt: '2026-12-23T11:00:00.000Z', state: 'agreed' }))
    saveTarget(root, change({ id: 'c_000000000003', openedAt: '2026-12-23T10:00:00.000Z' }))
    saveRun(root, 'c_000000000003', reviewed())
    saveTarget(root, change({ id: 'c_000000000004', openedAt: '2026-12-23T08:00:00.000Z', state: 'rejected' }))
    mkdirSync(join(changesDir(root), 'junk'), { recursive: true })
    mkdirSync(join(changesDir(root), 'c_000000000005'), { recursive: true })
    const listed = listChanges(root)
    expect(listed.changes.map((c) => [c.id, c.state, c.head, c.next])).toEqual([
      ['c_000000000002', 'agreed', 'b'.repeat(40), 'The change is agreed; nothing further.'],
      ['c_000000000003', 'opened', 'b'.repeat(40), 'krudo change agree c_000000000003'],
      ['c_000000000001', 'opened', 'b'.repeat(40), 'krudo change lint c_000000000001'],
      [
        'c_000000000004',
        'rejected',
        'b'.repeat(40),
        'Address what the rejection named, then run krudo change review c_000000000004.'
      ]
    ])
    expect(listed.invalid).toEqual([
      { path: 'krudo/changes/c_000000000005', reason: 'krudo/changes/c_000000000005/target.json is not there' },
      { path: 'krudo/changes/junk', reason: '"junk" is not a change id (c_ and twelve hex characters)' }
    ])
    expect(listChanges(scratch())).toEqual({ changes: [], invalid: [] })
  })

  it('a review at another head does not count: the change waits to be reviewed again; a recorded run with an open item waits for the lint', () => {
    expect(nextOf(change(), reviewed({ revision: 'c'.repeat(40) }).review, undefined)).toBe(
      'krudo change review c_0123456789ab'
    )
    expect(nextOf(change(), reviewed().review, reviewed())).toBe('krudo change agree c_0123456789ab')
    expect(nextOf(change(), undefined, undefined)).toBe('krudo change review c_0123456789ab')
    // The review is at the head and says nothing, but the gates left a finding open: the lint comes first.
    const open = run({
      ...reviewed(),
      items: [{ n: 1, kind: 'finding', gate: 'rules', key: 'rules:x', severity: 'error', text: 'A violation.' }]
    })
    expect(nextOf(change(), open.review, open)).toBe('krudo change lint c_0123456789ab')
  })

  it('summary.md carries the target, the summary and one digest per file, at the head it was written', () => {
    const text = renderSummaryMd(change(), reviewed().review!)
    for (const word of [
      '# Change c_0123456789ab: branch:feat',
      'bbbbbbb',
      'The domain saves through a port.',
      'internal/domain/order.go',
      'Declares Save.',
      'internal/storage/old.go'
    ]) {
      expect(text, word).toContain(word)
    }
    // Rendering writes nothing: the verb that renders saves it itself.
    const fresh = scratch()
    renderSummaryMd(change({ id: newChangeId() }), reviewed().review!)
    expect(existsSync(join(fresh, 'krudo'))).toBe(false)
  })

  it('summary.md says what each role took when the review records it, and says nothing about it when the review predates that', () => {
    const legacy = renderSummaryMd(change(), reviewed().review!)
    expect(legacy).not.toContain('was asked')
    const both = renderSummaryMd(change(), {
      ...reviewed().review!,
      effort: { summarizer: { attempts: 1, seconds: 20 }, reviewer: { attempts: 3, seconds: 61 } }
    })
    expect(both).toContain('The Summarizer was asked 1 time in 20 s; the Reviewer 3 times in 61 s.')
    const reviewerOnly = renderSummaryMd(change(), {
      ...reviewed().review!,
      effort: { reviewer: { attempts: 2, seconds: 0 } }
    })
    expect(reviewerOnly).toContain('The Reviewer was asked 2 times.')
    expect(reviewerOnly).not.toContain('Summarizer was')
  })

  it('an unfinished summary is marked as no review before its reasons, and is never dated as reviewed', () => {
    const text = renderSummaryMd(
      change(),
      { ...reviewed().review!, findings: [] },
      'The Reviewer refused (3 attempts):\n  - "pkg/wire.go" is cited, and is not a file of the diff.'
    )
    expect(text).toContain(
      '**The review did not finish.** This is not a review: krudo change agree waits for one. The Reviewer refused (3 attempts):'
    )
    expect(text).toContain('\n  - "pkg/wire.go" is cited')
    expect(text).not.toContain('Reviewed at')
    expect(text).toContain('Summarized at')
  })
})
