import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeClaimBrief, type ClaimBriefResult } from '../src/claimbrief.js'

// ---------------------------------------------------------------------------
// Environment
//
// The krudo root lives under packages/cli/test (not the OS temp dir) so the
// claim files resolve effect and @krudo/core by walking up to
// packages/cli/node_modules, exactly like the parity fixture copies do:
// `claim brief` indexes the workspace, and indexing imports the files.
// ---------------------------------------------------------------------------

const here = import.meta.dirname

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
})

const scratch = (): string => {
  const dir = mkdtempSync(join(here, '.claimbrief-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/brief', type: 'module' }))
  return dir
}

// ---------------------------------------------------------------------------
// Package helpers
// ---------------------------------------------------------------------------

const ACT_FIRST = `Effect.gen(function* () {
  const cli = yield* Cli
  return { which: 'first', out: cli.out }
})`
const ACT_SECOND = `Effect.gen(function* () {
  const two = yield* CliTwo
  return { which: 'second', out: two.out }
})`
const OBS = `Effect.gen(function* () {
  assert.deepEqual(result, { ok: true })
})`

/**
 * A claim file with two executors at the same boundary `Cli`: two classes, one
 * key. The acts differ, so which act a brief or a model picks tells the slot.
 */
const makeClaimFile = (root: string): string => {
  const krudoDir = join(root, 'krudo')
  mkdirSync(krudoDir, { recursive: true })
  const claimPath = join(krudoDir, 'cart.feature.ts')
  writeFileSync(
    claimPath,
    `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'

const assert = { deepEqual: (actual: unknown, expected: unknown): void => undefined }

class Cli extends Context.Service<Cli, { readonly out: string }>()('Cli') {}
class CliTwo extends Context.Service<CliTwo, { readonly out: string }>()('Cli') {}

export const Cart = feature('Cart')

export const addItem = requirement('I can add an item', Cart).pipe(
  executor(Cli, {
    act: ${ACT_FIRST},
    observe: ${OBS}
  }),
  executor(CliTwo, {
    act: ${ACT_SECOND},
    observe: ${OBS}
  })
)

export const removeItem = requirement('I can remove an item', Cart).pipe(
  meta({ outcome: 'fulfilled' }),
  executor(Cli, {
    act: ${ACT_FIRST},
    observe: ${OBS}
  }),
  executor(CliTwo, {
    act: ${ACT_SECOND},
    observe: ${OBS}
  })
)
`
  )
  return claimPath
}

type Slot = 0 | 1

/** One evidence record for the claim at one executor slot. */
const record = (id: string, slot: Slot, status: 'passed' | 'failed', error?: string): Record<string, unknown> => ({
  id,
  boundary: 'Cli',
  executorIndex: slot,
  vacuous: false,
  status,
  ...(error !== undefined ? { error } : {})
})

/** Hand-writes the latest evidence: what the last run showed, slot by slot. */
const writeEvidence = (root: string, records: Array<Record<string, unknown>>): void => {
  const evidenceDir = join(root, 'krudo', 'evidence')
  mkdirSync(evidenceDir, { recursive: true })
  const latest = {
    at: '2027-01-01T00:00:00.000Z',
    root,
    records,
    known: {
      'cart.i-can-add-an-item': ['Cli#0', 'Cli#1'],
      'cart.i-can-remove-an-item': ['Cli#0', 'Cli#1']
    }
  }
  writeFileSync(join(evidenceDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n')
}

// ---------------------------------------------------------------------------
// Run helper
// ---------------------------------------------------------------------------

const run = async (args: ReadonlyArray<string>, root: string): Promise<ClaimBriefResult> => {
  const brief = makeClaimBrief()
  const answer = await brief.run([...args, '--root', root], root)
  return answer.result
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo claim brief — two executors at one boundary', () => {
  it('each executor reads its own slot: slot 0 failed shows its failure, slot 1 passed', async () => {
    const root = scratch()
    makeClaimFile(root)
    writeEvidence(root, [
      record('cart.i-can-add-an-item', 0, 'failed', 'expected the status line to say Added to cart'),
      record('cart.i-can-add-an-item', 1, 'passed')
    ])

    const brief = await run(['addItem'], root)
    expect(brief.executors).toHaveLength(2)
    expect(brief.executors[0]).toMatchObject({ boundary: 'Cli', tag: 'Cli', status: 'failed' })
    expect(brief.executors[0]?.failure).toBe('expected the status line to say Added to cart')
    expect(brief.executors[1]).toMatchObject({ boundary: 'Cli', tag: 'CliTwo', status: 'passed' })
    expect(brief.done).toBe(false)
    expect(brief.failingBoundaries).toEqual(['Cli'])
  })

  it('the model is the fulfilled claim at the failing slot: slot 1 failed picks the second executor', async () => {
    const root = scratch()
    makeClaimFile(root)
    writeEvidence(root, [
      record('cart.i-can-add-an-item', 0, 'passed'),
      record('cart.i-can-add-an-item', 1, 'failed', 'the second button is disabled'),
      record('cart.i-can-remove-an-item', 0, 'passed'),
      record('cart.i-can-remove-an-item', 1, 'passed')
    ])

    const brief = await run(['addItem'], root)
    expect(brief.executors[0]).toMatchObject({ boundary: 'Cli', status: 'passed' })
    expect(brief.executors[1]).toMatchObject({ boundary: 'Cli', status: 'failed' })
    expect(brief.executors[1]?.failure).toBe('the second button is disabled')
    expect(brief.done).toBe(false)
    // The model comes from the candidate's second executor — the one whose slot
    // failed — not from whatever shares the bare boundary name.
    expect(brief.model).toMatchObject({ name: 'I can remove an item', boundary: 'Cli', act: ACT_SECOND })
  })
})
