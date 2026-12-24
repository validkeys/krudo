import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The shape of ~/.config/krudo/config.json.
 * Credentials are NOT stored here — they live in the OS keychain.
 */
export interface KrudoConfig {
  /** The default model, as 'provider/model-id'. */
  readonly model?: string
  /** The optional decision model, as 'provider/model-id'. */
  readonly decisionModel?: string
}

/**
 * Parses a 'provider/model-id' string into its parts.
 * Returns undefined when the string is not in the expected format.
 */
export const parseModelId = (value: string): { provider: string; modelId: string } | undefined => {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) }
}

/**
 * The folder the global krudo config lives in: `KRUDO_CONFIG_HOME`, else
 * `~/.config/krudo`, beside krudo's skills and memory. Tests and daemons set
 * it so the suite stays hermetic and never reads a real model choice.
 */
export const configHome = (): string => {
  const given = process.env['KRUDO_CONFIG_HOME']
  return given !== undefined && given !== '' ? given : join(homedir(), '.config', 'krudo')
}

/** The path to the global krudo config file. */
export const configPath = (): string => join(configHome(), 'config.json')

/** Reads the global config. Returns {} when the file does not exist. */
export const readConfig = (): KrudoConfig => {
  const path = configPath()
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as KrudoConfig
  } catch {
    return {}
  }
}

/** Writes the global config, creating the directory if needed. */
export const writeConfig = (config: KrudoConfig): void => {
  const path = configPath()
  mkdirSync(configHome(), { recursive: true })
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', 'utf8')
}
