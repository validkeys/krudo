import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/index.js'

// ---------------------------------------------------------------------------
// In-memory credential store (shared between both mocks)
// ---------------------------------------------------------------------------
const keychainStore = new Map<string, string>()
let configStore: { model?: string; decisionModel?: string } = {}

// ---------------------------------------------------------------------------
// Mock @krudo/ai — provides all exports used by config.ts
// ---------------------------------------------------------------------------
vi.mock('@krudo/ai', () => {
  const PROVIDERS = {
    anthropic: { displayName: 'Anthropic', keysUrl: 'https://console.anthropic.com/settings/keys' },
    openai: { displayName: 'OpenAI', keysUrl: 'https://platform.openai.com/api-keys' },
    openrouter: { displayName: 'OpenRouter', keysUrl: 'https://openrouter.ai/settings/keys' },
    'amazon-bedrock': {
      displayName: 'Amazon Bedrock',
      keysUrl: 'https://console.aws.amazon.com/iam/home#/security_credentials'
    },
    google: { displayName: 'Google AI', keysUrl: 'https://aistudio.google.com/app/apikey' }
  } as const

  const isProvider = (v: string): boolean => Object.keys(PROVIDERS).includes(v)

  const parseModelId = (value: string): { provider: string; modelId: string } | undefined => {
    const slash = value.indexOf('/')
    if (slash === -1) return undefined
    return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) }
  }

  return {
    PROVIDERS,
    isProvider,
    parseModelId,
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
    const code = await run(['config', 'ai:register', 'anthropic'], dir)
    expect(code).toBe(0)
    expect(stdout).toContain('stored in keychain')
    expect(keychainStore.get('krudo:anthropic')).toBe('sk-ant-test-key-1234')
  })

  it('ai:register exits 2 for an unknown provider', async () => {
    expect(await run(['config', 'ai:register', 'unknown-llm'], dir)).toBe(2)
    expect(stderr).toContain('unknown provider')
  })

  it('ai:model sets the default model in config', async () => {
    expect(await run(['config', 'ai:model', 'anthropic/claude-sonnet-4-5'], dir)).toBe(0)
    expect(stdout).toContain('Default model set')
    expect(configStore.model).toBe('anthropic/claude-sonnet-4-5')
  })

  it('ai:show --json emits a parseable object', async () => {
    // Set a model first via the mocked config
    await run(['config', 'ai:model', 'openai/gpt-4o'], dir)
    // Run show with --json
    expect(await run(['config', 'ai:show', '--json'], dir)).toBe(0)
    const result = JSON.parse(stdout) as { model?: string; decisionModel?: string; credentials: Record<string, string> }
    expect(result.model).toBe('openai/gpt-4o')
  })

  it('ai:unregister removes the credential and exits 0', async () => {
    // Seed a credential directly in the in-memory store
    keychainStore.set('krudo:openai', 'sk-test-openai-5678')
    expect(await run(['config', 'ai:unregister', 'openai'], dir)).toBe(0)
    expect(stdout).toContain('removed from keychain')
    expect(keychainStore.has('krudo:openai')).toBe(false)
  })
})
