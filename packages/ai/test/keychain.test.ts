import { beforeEach, describe, expect, it, vi } from 'vitest'

// In-memory store for the mock
const store = new Map<string, string>()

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
      return store.get(this.key()) ?? null
    }
    setPassword(value: string) {
      store.set(this.key(), value)
    }
    deletePassword() {
      if (!store.has(this.key())) return false
      store.delete(this.key())
      return true
    }
  }
}))

import { deleteCredential, getCredential, setCredential } from '../src/keychain.js'

beforeEach(() => store.clear())

describe('keychain', () => {
  it('returns undefined when no credential is stored', async () => {
    expect(await getCredential('anthropic')).toBeUndefined()
  })

  it('stores and retrieves a credential', async () => {
    await setCredential('anthropic', 'sk-ant-test123')
    expect(await getCredential('anthropic')).toBe('sk-ant-test123')
  })

  it('deletes a credential and returns true', async () => {
    await setCredential('openai', 'sk-test')
    expect(await deleteCredential('openai')).toBe(true)
    expect(await getCredential('openai')).toBeUndefined()
  })

  it('returns false when deleting a credential that does not exist', async () => {
    expect(await deleteCredential('openrouter')).toBe(false)
  })

  it('isolates credentials by provider', async () => {
    await setCredential('anthropic', 'key-a')
    await setCredential('openai', 'key-b')
    expect(await getCredential('anthropic')).toBe('key-a')
    expect(await getCredential('openai')).toBe('key-b')
  })
})
