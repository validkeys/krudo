import { Data } from 'effect'
import type { Provider } from './providers.js'

/** The OS keychain service name used for all krudo credentials. */
const SERVICE = 'krudo'

/** Thrown when a keychain operation fails. */
export class KeychainError extends Data.TaggedError('KeychainError')<{
  readonly message: string
  readonly provider: Provider
}> {}

/**
 * Retrieves a stored API key for the given provider.
 * Returns undefined when no credential is stored.
 */
export const getCredential = async (provider: Provider): Promise<string | undefined> => {
  // Lazy import so the native module is only loaded when actually needed.
  const { Entry } = await import('@napi-rs/keyring')
  const entry = new Entry(SERVICE, provider)
  try {
    return entry.getPassword() ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Stores an API key for the given provider in the OS keychain.
 * Throws KeychainError when the platform rejects the write.
 */
export const setCredential = async (provider: Provider, apiKey: string): Promise<void> => {
  const { Entry } = await import('@napi-rs/keyring')
  const entry = new Entry(SERVICE, provider)
  try {
    entry.setPassword(apiKey)
  } catch (error) {
    throw new KeychainError({
      provider,
      message: error instanceof Error ? error.message : String(error)
    })
  }
}

/**
 * Removes the stored API key for the given provider from the OS keychain.
 * Returns true when a credential was deleted, false when none existed.
 */
export const deleteCredential = async (provider: Provider): Promise<boolean> => {
  const { Entry } = await import('@napi-rs/keyring')
  const entry = new Entry(SERVICE, provider)
  try {
    return entry.deletePassword()
  } catch {
    return false
  }
}
