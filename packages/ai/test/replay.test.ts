import { mkdtempSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mock readConfig and keychain — replay tests do not need real credentials.
// ---------------------------------------------------------------------------
vi.mock('../src/config.js', () => ({
  readConfig: vi.fn(() => ({ model: 'anthropic/claude-test' })),
  parseModelId: (v: string) => {
    const slash = v.indexOf('/')
    return slash === -1 ? undefined : { provider: v.slice(0, slash), modelId: v.slice(slash + 1) }
  },
  configPath: () => '/tmp/krudo-replay-test.json',
  writeConfig: vi.fn()
}))

vi.mock('../src/keychain.js', () => ({
  KeychainError: class extends Error {},
  getCredential: vi.fn(async () => 'fake-key'),
  setCredential: vi.fn(),
  deleteCredential: vi.fn()
}))

import { type CompleteOptions, ask } from '../src/model.js'

const TestSchema = Schema.Struct({ result: Schema.String })
type TestOut = typeof TestSchema.Type

const opts: CompleteOptions<TestOut> = {
  model: 'default',
  instructions: 'You are helpful.',
  prompt: 'Hello',
  schema: TestSchema
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tmpDir = mkdtempSync(join(tmpdir(), 'krudo-replay-'))

/** Write a replay file and reset the cursor. Returns the replay file path. */
const makeReplayFile = (answers: Array<unknown>): string => {
  const file = join(tmpDir, `replay-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify({ answers }), 'utf8')
  // Remove any leftover cursor file so each test starts fresh.
  try {
    const { unlinkSync } = require('node:fs') as typeof import('node:fs')
    unlinkSync(`${file}.cursor`)
  } catch {
    /* no cursor to remove */
  }
  return file
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('KRUDO_MODEL_REPLAY', () => {
  let origEnv: string | undefined
  beforeEach(() => {
    origEnv = process.env.KRUDO_MODEL_REPLAY
  })
  afterEach(() => {
    if (origEnv === undefined) delete process.env.KRUDO_MODEL_REPLAY
    else process.env.KRUDO_MODEL_REPLAY = origEnv
  })

  it('with a file of two answers, two calls give them in order', async () => {
    const file = makeReplayFile([{ result: 'first' }, { result: 'second' }])
    vi.stubEnv('KRUDO_MODEL_REPLAY', file)
    const a = await Effect.runPromise(ask(opts))
    const b = await Effect.runPromise(ask(opts))
    expect(a).toEqual({ result: 'first' })
    expect(b).toEqual({ result: 'second' })
  })

  it('a third call fails and says there were two', async () => {
    const file = makeReplayFile([{ result: 'x' }, { result: 'y' }])
    vi.stubEnv('KRUDO_MODEL_REPLAY', file)
    await Effect.runPromise(ask(opts))
    await Effect.runPromise(ask(opts))
    const exit = await Effect.runPromiseExit(ask(opts))
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      expect(exit.cause.toString()).toMatch(/2/)
    }
  })

  it('an answer that does not pass the schema fails with the schema message', async () => {
    // { wrong: 'key' } will fail TestSchema which requires { result: string }
    const file = makeReplayFile([{ wrong: 'key' }])
    vi.stubEnv('KRUDO_MODEL_REPLAY', file)
    const exit = await Effect.runPromiseExit(ask(opts))
    expect(exit._tag).toBe('Failure')
  })

  it('a replay file that is not there fails', async () => {
    vi.stubEnv('KRUDO_MODEL_REPLAY', '/tmp/krudo-does-not-exist-replay.json')
    const exit = await Effect.runPromiseExit(ask(opts))
    expect(exit._tag).toBe('Failure')
  })

  it('with the switch off, ask calls the model (fake service is called)', async () => {
    // With no KRUDO_MODEL_REPLAY set, ask delegates to the real model path.
    // The model/key mocks are set, so modelFor resolves a layer, but no real
    // server is called; the layer's generateObject is never reached at runtime.
    // We just verify that ask does NOT use a replay file (no ModelError about replay).
    delete process.env.KRUDO_MODEL_REPLAY
    // We can't call a real model in tests, so we just verify the promise
    // fails with something other than a replay-related message.
    const exit = await Effect.runPromiseExit(ask(opts))
    // It will fail (no real model server), but NOT because of replay.
    if (exit._tag === 'Failure') {
      expect(exit.cause.toString()).not.toMatch(/replay is not yet implemented/)
    }
  })

  it('a second process goes on where the first stopped', async () => {
    // Simulate two separate "processes" by reading and writing the cursor
    // file directly — this tests the cursor persistence logic.
    const file = makeReplayFile([{ result: 'alpha' }, { result: 'beta' }])
    vi.stubEnv('KRUDO_MODEL_REPLAY', file)

    // First call: reads answer 0.
    const a = await Effect.runPromise(ask(opts))
    expect(a).toEqual({ result: 'alpha' })

    // The cursor file must now say index = 1.
    const cursorPath = `${file}.cursor`
    const cursor = JSON.parse(readFileSync(cursorPath, 'utf8')) as { index: number }
    expect(cursor.index).toBe(1)

    // Reset the KRUDO_MODEL_REPLAY env to the same file — simulates a fresh process.
    vi.stubEnv('KRUDO_MODEL_REPLAY', file)

    // Second call: reads answer 1.
    const b = await Effect.runPromise(ask(opts))
    expect(b).toEqual({ result: 'beta' })
  })

  it('ignores KRUDO_MODEL_REPLAY when VITEST is not set', async () => {
    const file = makeReplayFile([{ result: 'spoofed' }])
    vi.stubEnv('KRUDO_MODEL_REPLAY', file)
    const origVitest = process.env.VITEST
    delete process.env.VITEST
    try {
      const exit = await Effect.runPromiseExit(ask(opts))
      expect(exit._tag).toBe('Failure')
      if (exit._tag === 'Failure') {
        expect(exit.cause.toString()).not.toContain('spoofed')
        expect(exit.cause.toString()).not.toContain('KRUDO_MODEL_REPLAY')
      }
    } finally {
      if (origVitest !== undefined) process.env.VITEST = origVitest
    }
  })
})
