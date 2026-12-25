/**
 * A supported AI provider slug.
 * Used as the keychain account name and as the config key.
 */
export type Provider = 'anthropic' | 'openai' | 'openrouter' | 'amazon-bedrock' | 'google'

/** Display name and base URL for each provider. */
export interface ProviderMeta {
  readonly displayName: string
  /** URL of the API key management page — shown during krudo setup config ai:register. */
  readonly keysUrl: string
}

/** Metadata for each supported provider. */
export const PROVIDERS: Readonly<Record<Provider, ProviderMeta>> = {
  anthropic: {
    displayName: 'Anthropic',
    keysUrl: 'https://console.anthropic.com/settings/keys'
  },
  openai: {
    displayName: 'OpenAI',
    keysUrl: 'https://platform.openai.com/api-keys'
  },
  openrouter: {
    displayName: 'OpenRouter',
    keysUrl: 'https://openrouter.ai/settings/keys'
  },
  'amazon-bedrock': {
    displayName: 'Amazon Bedrock',
    keysUrl: 'https://console.aws.amazon.com/iam/home#/security_credentials'
  },
  google: {
    displayName: 'Google AI',
    keysUrl: 'https://aistudio.google.com/app/apikey'
  }
}

/** Returns true when the given string is a known Provider slug. */
export const isProvider = (value: string): value is Provider => Object.keys(PROVIDERS).includes(value)
