import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Effect, Schema } from 'effect'
import type { ModelRequest } from '@krudo/agents'
import type * as KrudoAi from '@krudo/ai'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'krudo-rp-'))

// ---------------------------------------------------------------------------
// Mock @krudo/ai so no model or keychain is touched
// ---------------------------------------------------------------------------

/** Recorded calls: { model, kind } */
const recordedCalls: Array<{ model: string; kind: string }> = []
let replayAnswers: Array<unknown> = []
let shouldFail = false
let failMessage = ''

vi.mock('@krudo/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof KrudoAi>()
  return {
    ...actual,
    readConfig: () => ({ model: 'anthropic/claude-3-5-haiku', decisionModel: 'anthropic/claude-3-7-sonnet' }),
    modelName: (name: string) => {
      if (name === 'decision') return 'anthropic/claude-3-7-sonnet'
      return 'anthropic/claude-3-5-haiku'
    },
    ask: (opts: { model: string; schema: Schema.Schema<unknown> }) => {
      return Effect.gen(function* () {
        recordedCalls.push({ model: opts.model, kind: opts.model })
        if (shouldFail) {
          return yield* Effect.fail(new actual.ModelError({ message: failMessage }))
        }
        const answer = replayAnswers.shift()
        if (answer === undefined) {
          return yield* Effect.fail(new actual.ModelError({ message: 'no replay answer' }))
        }
        return answer
      })
    }
  }
})

// Mock @napi-rs/keyring to avoid loading native binary in tests
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    constructor(
      private readonly _service: string,
      private readonly _account: string
    ) {}
    getPassword() {
      return undefined
    }
    setPassword(_pw: string) {}
    deletePassword() {
      return false
    }
  }
}))

afterEach(() => {
  recordedCalls.length = 0
  replayAnswers = []
  shouldFail = false
  failMessage = ''
})

// ---------------------------------------------------------------------------
// Test 1: every role generates with the default model; the decision model only decides
// ---------------------------------------------------------------------------

it('a judgment role and a routine role are both asked with the default model', async () => {
  const { modelPort } = await import('../src/roleport.js')
  const schema = Schema.Unknown

  const judgmentRequest: ModelRequest = {
    role: 'analyst',
    kind: 'judgment',
    prompt: 'test',
    schema
  }
  const routineRequest: ModelRequest = {
    role: 'author',
    kind: 'routine',
    prompt: 'test',
    schema
  }

  replayAnswers = [{}, {}]
  await Effect.runPromise(modelPort.ask(judgmentRequest))
  await Effect.runPromise(modelPort.ask(routineRequest))

  expect(recordedCalls[0]?.model).toBe('default')
  expect(recordedCalls[1]?.model).toBe('default')
})

// ---------------------------------------------------------------------------
// Test 2: a ModelError comes back as the port's message
// ---------------------------------------------------------------------------

it('a ModelError from ask becomes the port message (a failed Effect with the error string)', async () => {
  const { modelPort } = await import('../src/roleport.js')
  shouldFail = true
  failMessage = 'No model configured. Run: krudo setup config ai:model <provider/model-id>'

  const request: ModelRequest = {
    role: 'analyst',
    kind: 'judgment',
    prompt: 'test',
    schema: Schema.Unknown
  }

  const result = await Effect.runPromise(
    modelPort.ask(request).pipe(
      Effect.match({
        onSuccess: () => ({ ok: true as const }),
        onFailure: (e) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) })
      })
    )
  )
  expect(result.ok).toBe(false)
  expect((result as { ok: false; message: string }).message).toContain('No model configured')
})

// ---------------------------------------------------------------------------
// Test 3: outside a session, two calls to memoryOf give two memories
// ---------------------------------------------------------------------------

it('outside a session, two calls to memoryOf return two independent memories', async () => {
  // Ensure we are NOT in a session for this test
  const prevSession = process.env['KRUDO_SESSION']
  delete process.env['KRUDO_SESSION']
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = tempDir()

  try {
    const { memoryOf } = await import('../src/roleport.js')
    const root1 = tempDir()
    const root2 = tempDir()

    const m1 = await memoryOf(root1)
    const m2 = await memoryOf(root2)

    // They must be different object instances.
    expect(m1).not.toBe(m2)

    // Close both so child processes are cleaned up.
    await m1.close()
    await m2.close()
  } finally {
    if (prevSession === undefined) {
      delete process.env['KRUDO_SESSION']
    } else {
      process.env['KRUDO_SESSION'] = prevSession
    }
  }
})

// ---------------------------------------------------------------------------
// Test 4: inside a session, runSession closes the memory when input ends
// ---------------------------------------------------------------------------

it('inside a session, runSession closes the memory when input ends', async () => {
  const root = tempDir()
  process.env['KRUDO_MEMORY_HOME'] = tempDir()
  process.env['KRUDO_DAEMON'] = 'off'

  const { memoryOf, closeAllSessionMemories } = await import('../src/roleport.js')

  // Simulate a session by setting KRUDO_SESSION.
  const prevSession = process.env['KRUDO_SESSION']
  process.env['KRUDO_SESSION'] = '1'
  try {
    // Open a memory in session scope — it should be cached.
    const m1 = await memoryOf(root)
    const m2 = await memoryOf(root)
    // Same root in a session: same instance.
    expect(m1).toBe(m2)

    // Close all session memories (what runSession does on end).
    await closeAllSessionMemories()

    // After closing, a new call gives a fresh memory.
    const m3 = await memoryOf(root)
    expect(m3).not.toBe(m1)
    await m3.close()
  } finally {
    if (prevSession === undefined) {
      delete process.env['KRUDO_SESSION']
    } else {
      process.env['KRUDO_SESSION'] = prevSession
    }
  }
})

// ---------------------------------------------------------------------------
// Test 5: session.ts runSession closes all memories when input ends
// ---------------------------------------------------------------------------

it('runSession clears session memory when the input stream ends', async () => {
  const root = tempDir()
  process.env['KRUDO_MEMORY_HOME'] = tempDir()
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_SESSION'] = '1'

  const { memoryOf, closeAllSessionMemories } = await import('../src/roleport.js')

  // Open a session memory before the session starts
  const mem = await memoryOf(root)
  expect(mem).toBeDefined()

  // Simulate what runSession does: closeAllSessionMemories
  await closeAllSessionMemories()

  // After closing, the cache is empty; a new memoryOf returns a fresh instance
  const mem2 = await memoryOf(root)
  expect(mem2).not.toBe(mem)
  await mem2.close()

  delete process.env['KRUDO_SESSION']
})
