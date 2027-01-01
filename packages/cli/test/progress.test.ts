import { render } from 'ink'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyProgress,
  batchStage,
  formatElapsed,
  initialRows,
  progressStages,
  reviserStage,
  type ProgressRow
} from '../src/ui.js'
import { resetChecklistForTesting, startChecklist } from '../src/command.js'
import { quiet } from '../src/style.js'

// Ink never really mounts in these tests: the plain-port cases short-circuit
// through the guards, and the singleton case mocks render away.
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>()
  return { ...actual, render: vi.fn(() => ({ unmount: () => {} })) }
})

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

describe('startChecklist', () => {
  let captured = ''
  let savedIsTTY: boolean | undefined

  const capture = (): void => {
    captured = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      captured += String(text)
      return true
    })
  }

  const withTTY = (tty: boolean | undefined): void => {
    // Cast: @types/node types isTTY as plain boolean, but at runtime it is
    // undefined on a piped stderr, and the afterEach must be able to restore that.
    ;(process.stderr as unknown as { isTTY: boolean | undefined }).isTTY = tty
  }

  beforeEach(() => {
    savedIsTTY = process.stderr.isTTY
  })

  afterEach(() => {
    withTTY(savedIsTTY)
    delete process.env['KRUDO_PLAIN_PROGRESS']
    delete process.env['TERM']
    vi.restoreAllMocks()
    resetChecklistForTesting()
  })

  it('on non-TTY stderr log writes the message to stderr, and the other methods are safe no-ops', () => {
    withTTY(false)
    capture()
    const port = startChecklist('b_123')

    port.log('Author — batch 1 of 2')
    expect(captured).toContain(quiet('Author — batch 1 of 2'))

    expect(() => {
      port.onStageStart(progressStages.lint)
      port.onStageDone(progressStages.lint)
      port.onBatchDone(1, 2, ['a.ts'])
      port.onReviserAttempt(1, 2, 'SHOP-R.1')
      port.onGateResult('lint', true)
      port.finish(['Done.'])
    }).not.toThrow()
    // The no-ops wrote nothing.
    expect(captured).toContain(quiet('Author — batch 1 of 2'))
    expect(captured.match(/Author/g)).toHaveLength(1)
  })

  it('KRUDO_PLAIN_PROGRESS=1 keeps the plain log even on a TTY', () => {
    withTTY(true)
    process.env['KRUDO_PLAIN_PROGRESS'] = '1'
    capture()
    const port = startChecklist('b_123')

    port.log('Lint')
    expect(captured).toContain(quiet('Lint'))
  })

  it('TERM=dumb keeps the plain log even on a TTY', () => {
    withTTY(true)
    process.env['TERM'] = 'dumb'
    capture()
    const port = startChecklist('b_123')

    port.log('Typecheck')
    expect(captured).toContain(quiet('Typecheck'))
  })

  it('a second live view is refused until resetChecklistForTesting', () => {
    withTTY(true)
    delete process.env['KRUDO_PLAIN_PROGRESS']
    delete process.env['TERM']
    capture()

    // The first start mounts the (mocked) live view; its log is silent —
    // the checklist IS the view.
    const first = startChecklist('b_123')
    const viewsAfterFirst = vi.mocked(render).mock.calls.length
    expect(viewsAfterFirst).toBeGreaterThan(0)
    first.log('quiet on the live view')
    expect(captured).toBe('')

    // A second start in one process is refused: the plain port comes back.
    const second = startChecklist('b_123')
    expect(vi.mocked(render).mock.calls.length).toBe(viewsAfterFirst)
    second.log('plain again')
    expect(captured).toContain(quiet('plain again'))

    // After the reset, a live view can start again.
    resetChecklistForTesting()
    capture()
    const third = startChecklist('b_123')
    expect(vi.mocked(render).mock.calls.length).toBe(viewsAfterFirst + 1)
    third.log('quiet again')
    expect(captured).toBe('')
  })
})
