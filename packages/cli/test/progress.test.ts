import { describe, expect, it } from 'vitest'
import {
  applyProgress,
  batchStage,
  formatElapsed,
  initialRows,
  progressStages,
  reviserStage,
  type ProgressRow
} from '../src/ui.js'

// ---------------------------------------------------------------------------
// initialRows
// ---------------------------------------------------------------------------

describe('initialRows', () => {
  it('seeds skipped rows for gap-check', () => {
    expect(initialRows('gap-check')).toEqual([
      { name: progressStages.gapCheck, status: 'skipped', detail: 'settled earlier' },
      { name: progressStages.settle, status: 'skipped', detail: 'settled earlier' }
    ])
  })

  it('is empty without a resume point', () => {
    expect(initialRows(undefined)).toEqual([])
    expect(initialRows()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// applyProgress — stage transitions
// ---------------------------------------------------------------------------

describe('applyProgress — stage-start', () => {
  it('appends a running row with a startedAt timestamp', () => {
    const rows = applyProgress([], { type: 'stage-start', stage: progressStages.lint })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: progressStages.lint, status: 'running' })
    expect(rows[0]!.startedAt).toBeTypeOf('number')
  })

  it('re-start marks the existing row running again and clears its detail', () => {
    const started = applyProgress([], { type: 'stage-start', stage: progressStages.lint })
    const done = applyProgress(started, { type: 'stage-done', stage: progressStages.lint, detail: '3 errors' })
    expect(done[0]).toMatchObject({ status: 'done', detail: '3 errors' })

    const restarted = applyProgress(done, { type: 'stage-start', stage: progressStages.lint })
    expect(restarted).toHaveLength(1)
    expect(restarted[0]).toMatchObject({ name: progressStages.lint, status: 'running', detail: undefined })
    expect(restarted[0]!.startedAt).toBeTypeOf('number')
  })
})

describe('applyProgress — stage-done', () => {
  it('marks the row done with detail', () => {
    const started = applyProgress([], { type: 'stage-start', stage: progressStages.typecheck })
    const rows = applyProgress(started, { type: 'stage-done', stage: progressStages.typecheck, detail: 'clean' })
    expect(rows[0]).toMatchObject({ name: progressStages.typecheck, status: 'done', detail: 'clean' })
  })

  it('marks the row failed when failed is true', () => {
    const started = applyProgress([], { type: 'stage-start', stage: progressStages.typecheck })
    const rows = applyProgress(started, {
      type: 'stage-done',
      stage: progressStages.typecheck,
      failed: true,
      detail: '2 errors'
    })
    expect(rows[0]).toMatchObject({ name: progressStages.typecheck, status: 'failed', detail: '2 errors' })
  })
})

// ---------------------------------------------------------------------------
// applyProgress — batch and reviser rows
// ---------------------------------------------------------------------------

describe('applyProgress — batch-done', () => {
  it('marks the started batch row done, counts the files, appends children', () => {
    const running = applyProgress([], { type: 'stage-start', stage: batchStage(2, 4) })
    const rows = applyProgress(running, { type: 'batch-done', index: 2, total: 4, placedNames: ['a.ts', 'b.ts'] })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: batchStage(2, 4), status: 'done', detail: '2 files placed' })
    expect(rows[0]!.children).toEqual([
      { name: 'a.ts', status: 'done' },
      { name: 'b.ts', status: 'done' }
    ])
  })

  it('appends the done row when no batch row was started (defensive)', () => {
    const rows = applyProgress([], { type: 'batch-done', index: 1, total: 1, placedNames: ['one.ts'] })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: batchStage(1, 1), status: 'done', detail: '1 file placed' })
    expect(rows[0]!.children).toEqual([{ name: 'one.ts', status: 'done' }])
  })
})

describe('applyProgress — reviser-attempt', () => {
  it('appends the templated row as running', () => {
    const rows = applyProgress([], { type: 'reviser-attempt', claimName: 'SHOP-R.1', attempt: 2, max: 3 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: reviserStage('SHOP-R.1', 2, 3), status: 'running' })
    expect(rows[0]!.startedAt).toBeTypeOf('number')
  })

  it('keeps one row per attempt name: a matching row is marked running again', () => {
    const first = applyProgress([], { type: 'reviser-attempt', claimName: 'SHOP-R.1', attempt: 1, max: 2 })
    const again = applyProgress(first, { type: 'reviser-attempt', claimName: 'SHOP-R.1', attempt: 1, max: 2 })
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ name: reviserStage('SHOP-R.1', 1, 2), status: 'running' })
    expect(again[0]!.startedAt).toBeTypeOf('number')
  })
})

// ---------------------------------------------------------------------------
// applyProgress — gate results
// ---------------------------------------------------------------------------

describe('applyProgress — gate-result', () => {
  it('marks lint, typecheck and tests rows done or failed', () => {
    let rows: ReadonlyArray<ProgressRow> = []
    rows = applyProgress(rows, { type: 'gate-result', kind: 'lint', passed: true })
    rows = applyProgress(rows, { type: 'gate-result', kind: 'typecheck', passed: true, detail: 'clean' })
    rows = applyProgress(rows, { type: 'gate-result', kind: 'tests', passed: false, detail: '1 failing' })

    expect(rows.map((r) => r.name)).toEqual([
      progressStages.lint,
      progressStages.typecheck,
      progressStages.tests
    ])
    expect(rows[0]).toMatchObject({ status: 'done' })
    expect(rows[1]).toMatchObject({ status: 'done', detail: 'clean' })
    expect(rows[2]).toMatchObject({ status: 'failed', detail: '1 failing' })
  })

  it('updates an existing gate row in place', () => {
    let rows: ReadonlyArray<ProgressRow> = []
    rows = applyProgress(rows, { type: 'gate-result', kind: 'tests', passed: false, detail: '1 failing' })
    const updated = applyProgress(rows, { type: 'gate-result', kind: 'tests', passed: true })
    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({ name: progressStages.tests, status: 'done' })
  })
})

// ---------------------------------------------------------------------------
// formatElapsed
// ---------------------------------------------------------------------------

describe('formatElapsed', () => {
  it('formats 0s, 59s and 222s', () => {
    expect(formatElapsed(0)).toBe('0s')
    expect(formatElapsed(59_000)).toBe('59s')
    expect(formatElapsed(222_000)).toBe('3m42s')
  })
})

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------

describe('applyProgress — purity', () => {
  it('never mutates its input', () => {
    const frozen: ReadonlyArray<ProgressRow> = Object.freeze(
      initialRows('gap-check').map((row) => Object.freeze({ ...row }))
    )
    const snapshot = JSON.parse(JSON.stringify(frozen)) as ReadonlyArray<ProgressRow>

    let rows = applyProgress(frozen, { type: 'stage-start', stage: progressStages.gapCheck })
    rows = applyProgress(rows, { type: 'stage-done', stage: progressStages.gapCheck, detail: 'ok' })
    rows = applyProgress(rows, { type: 'batch-done', index: 1, total: 2, placedNames: ['x.ts'] })
    rows = applyProgress(rows, { type: 'reviser-attempt', claimName: 'c', attempt: 1, max: 2 })
    rows = applyProgress(rows, { type: 'gate-result', kind: 'tests', passed: true })

    expect(rows).not.toBe(frozen)
    expect(frozen).toEqual(snapshot)
    expect(frozen).toHaveLength(2)
    expect(frozen[0]).toMatchObject({ status: 'skipped', detail: 'settled earlier' })
  })
})
