import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/index.js'
import type * as KrudoAi from '@krudo/ai'

// ---------------------------------------------------------------------------
// In-memory credential store
// ---------------------------------------------------------------------------
const keychainStore = new Map<string, string>()
let configStore: { model?: string; decisionModel?: string } = {}

// ---------------------------------------------------------------------------
// Mock @krudo/ai — borrow pure functions from the real module; replace only
// the I/O-bound ones (config file and keychain) with in-memory equivalents.
// ---------------------------------------------------------------------------
vi.mock('@krudo/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof KrudoAi>()
  return {
    ...actual,
    readConfig: () => configStore,
    writeConfig: (cfg: { model?: string; decisionModel?: string }) => {
      configStore = { ...cfg }
    },
    getCredential: async (provider: string) => keychainStore.get(`krudo:${provider}`) ?? undefined,
    setCredential: async (provider: string, apiKey: string) => {
      keychainStore.set(`krudo:${provider}`, apiKey)
    },
    deleteCredential: async (provider: string): Promise<boolean> => {
      if (!keychainStore.has(`krudo:${provider}`)) return false
      keychainStore.delete(`krudo:${provider}`)
      return true
    }
  }
})

// @napi-rs/keyring is a transitive dependency of the real @krudo/ai; mock it
// so the native binary is never loaded even if importOriginal triggers it.
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    constructor(
      private readonly _service: string,
      private readonly _account: string
    ) {}
    private key() {
      return `${this._service}:${this._account}`
    }
    getPassword() {
      return keychainStore.get(this.key()) ?? null
    }
    setPassword(value: string) {
      keychainStore.set(this.key(), value)
    }
    deletePassword() {
      if (!keychainStore.has(this.key())) return false
      keychainStore.delete(this.key())
      return true
    }
  }
}))

// ---------------------------------------------------------------------------
// Test infrastructure (same as scaffold.test.ts)
// ---------------------------------------------------------------------------
let stdout: string
let stderr: string

const capture = () => {
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

afterEach(() => vi.restoreAllMocks())

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  stdout = ''
  stderr = ''
  capture()
  return main(args, cwd)
}

const dir = '/tmp'

beforeEach(() => {
  keychainStore.clear()
  configStore = {}
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Feeds a line of text into stdin after a tick, for the register prompt. */
const feedStdin = (text: string): void => {
  setImmediate(() => {
    process.stdin.push(text + '\n')
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('config', () => {
  it('ai:register stores the API key in keychain', async () => {
    feedStdin('sk-ant-test-key-1234')
    const code = await run(['setup', 'config', 'ai:register', 'anthropic'], dir)
    expect(code).toBe(0)
    expect(stdout).toContain('stored in keychain')
    expect(keychainStore.get('krudo:anthropic')).toBe('sk-ant-test-key-1234')
  })

  it('ai:register exits 2 for an unknown provider', async () => {
    expect(await run(['setup', 'config', 'ai:register', 'unknown-llm'], dir)).toBe(2)
    expect(stderr).toContain('unknown provider')
  })

  it('ai:model sets the default model in config', async () => {
    expect(await run(['setup', 'config', 'ai:model', 'anthropic/claude-sonnet-4-5'], dir)).toBe(0)
    expect(stdout).toContain('Default model set')
    expect(configStore.model).toBe('anthropic/claude-sonnet-4-5')
  })

  it('ai:decision-model sets the decision model in config', async () => {
    expect(await run(['setup', 'config', 'ai:decision-model', 'openrouter/openai/o3-mini'], dir)).toBe(0)
    expect(stdout).toContain('Decision model set')
    expect(configStore.decisionModel).toBe('openrouter/openai/o3-mini')
  })

  it('ai:model and ai:decision-model reject an unknown provider with exit 2 and OpenRouter hint', async () => {
    expect(await run(['setup', 'config', 'ai:decision-model', '~typesafe/jev-latest'], dir)).toBe(2)
    expect(stderr).toContain('unknown provider "~typesafe"')
    expect(stderr).toContain('openrouter/')
    expect(configStore.decisionModel).toBeUndefined()

    expect(await run(['setup', 'config', 'ai:model', 'not-a-provider/foo'], dir)).toBe(2)
    expect(stderr).toContain('unknown provider "not-a-provider"')
    expect(configStore.model).toBeUndefined()
  })

  it('ai:decision-model --clear unsets only decisionModel', async () => {
    await run(['setup', 'config', 'ai:model', 'openai/gpt-4o'], dir)
    await run(['setup', 'config', 'ai:decision-model', 'openrouter/openai/o3-mini'], dir)
    expect(await run(['setup', 'config', 'ai:decision-model', '--clear'], dir)).toBe(0)
    expect(stdout).toContain('Decision model cleared')
    expect(configStore.decisionModel).toBeUndefined()
    expect(configStore.model).toBe('openai/gpt-4o')
  })

  it('ai:show --json emits a parseable object', async () => {
    // Set a model first via the mocked config
    await run(['setup', 'config', 'ai:model', 'openai/gpt-4o'], dir)
    expect(await run(['setup', 'config', 'ai:show', '--json'], dir)).toBe(0)
    const result = JSON.parse(stdout) as { model?: string; decisionModel?: string; credentials: Record<string, string> }
    expect(result.model).toBe('openai/gpt-4o')
  })

  it('ai:unregister removes the credential and exits 0', async () => {
    keychainStore.set('krudo:openai', 'sk-test-openai-5678')
    expect(await run(['setup', 'config', 'ai:unregister', 'openai'], dir)).toBe(0)
    expect(stdout).toContain('removed from keychain')
    expect(keychainStore.has('krudo:openai')).toBe(false)
  })
})
