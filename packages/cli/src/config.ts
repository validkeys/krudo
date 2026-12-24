import { parseArgs } from 'node:util'
import {
  PROVIDERS,
  deleteCredential,
  getCredential,
  isProvider,
  parseModelId,
  readConfig,
  setCredential,
  writeConfig
} from '@krudo/ai'
import { type Command, UsageError, err, out } from './command.js'

/** Reads one line of input from stdin after printing the given prompt. */
const promptForInput = (prompt: string): Promise<string> =>
  new Promise((resolve) => {
    process.stdout.write(prompt)
    process.stdin.setEncoding('utf8')
    process.stdin.once('data', (chunk: string) => {
      process.stdin.pause()
      resolve(chunk.trim())
    })
    process.stdin.resume()
  })

/** ai:register — validates provider, prompts for key, stores in keychain. */
const aiRegister = async (provider: string): Promise<number> => {
  if (!isProvider(provider)) {
    err(`krudo: unknown provider "${provider}"`)
    err(`Known providers: ${Object.keys(PROVIDERS).join(', ')}`)
    return 2
  }
  const meta = PROVIDERS[provider]
  err(`Get your API key at: ${meta.keysUrl}`)
  const apiKey = await promptForInput(`Enter your ${meta.displayName} API key: `)
  if (!apiKey) {
    err('krudo: no API key entered')
    return 2
  }
  await setCredential(provider, apiKey)
  out(`${meta.displayName} API key stored in keychain`)
  return 0
}

/** Shared implementation for ai:model and ai:decision-model. */
const setModel = (field: 'model' | 'decisionModel', label: string, value: string, clear: boolean): number => {
  if (clear) {
    const current = { ...readConfig() }
    delete current[field]
    writeConfig(current)
    out(`${field === 'model' ? 'Default model' : 'Decision model'} cleared`)
    return 0
  }
  const parsed = parseModelId(value)
  if (!parsed) {
    err(`krudo: ${label} must be in the format provider/model-id (e.g. anthropic/claude-sonnet-4-5)`)
    return 2
  }
  if (!isProvider(parsed.provider)) {
    err(`krudo: unknown provider "${parsed.provider}". Known providers: ${Object.keys(PROVIDERS).join(', ')}`)
    err('For OpenRouter models, prefix with openrouter/ (e.g. openrouter/google/gemini-2.5-flash-lite)')
    return 2
  }
  writeConfig({ ...readConfig(), [field]: value })
  out(`${field === 'model' ? 'Default model' : 'Decision model'} set to ${value}`)
  return 0
}

/** ai:model — validates format and provider, writes or clears the default model. */
const aiModel = (value: string, clear: boolean): number => setModel('model', 'model', value, clear)

/** ai:decision-model — validates format and provider, writes or clears the decision model. */
const aiDecisionModel = (value: string, clear: boolean): number =>
  setModel('decisionModel', 'decision-model', value, clear)

/** Redacts an API key to show only the last 4 characters. */
const redact = (key: string): string => `...${key.slice(-4)}`

/** ai:show — reads config and keychain, prints a summary. */
const aiShow = async (json: boolean): Promise<number> => {
  const config = readConfig()
  const credentials: Record<string, string> = {}
  for (const provider of Object.keys(PROVIDERS) as Array<keyof typeof PROVIDERS>) {
    const key = await getCredential(provider)
    if (key !== undefined) {
      credentials[provider] = redact(key)
    }
  }
  if (json) {
    out(JSON.stringify({ model: config.model, decisionModel: config.decisionModel, credentials }, null, 2))
  } else {
    out(`model:          ${config.model ?? '(not set)'}`)
    out(`decision-model: ${config.decisionModel ?? '(not set)'}`)
    if (Object.keys(credentials).length === 0) {
      out('credentials:    (none registered)')
    } else {
      out('credentials:')
      for (const [provider, redacted] of Object.entries(credentials)) {
        out(`  ${provider}: ${redacted}`)
      }
    }
  }
  return 0
}

/** ai:unregister — removes the keychain entry for the given provider. */
const aiUnregister = async (provider: string): Promise<number> => {
  if (!isProvider(provider)) {
    err(`krudo: unknown provider "${provider}"`)
    err(`Known providers: ${Object.keys(PROVIDERS).join(', ')}`)
    return 2
  }
  const removed = await deleteCredential(provider)
  if (removed) {
    out(`${PROVIDERS[provider].displayName} API key removed from keychain`)
  } else {
    err(`krudo: no credential found for ${provider}`)
  }
  return removed ? 0 : 1
}

/** Manages krudo configuration and AI provider credentials. */
export const config: Command = {
  name: 'config',
  summary: 'Manage krudo configuration and AI provider credentials',
  help: `krudo setup config: manage AI provider credentials and model selection

Stores API keys in the OS keychain and model selections in
~/.config/krudo/config.json (KRUDO_CONFIG_HOME names another folder).

Usage:
  krudo setup config ai:register <provider>
  krudo setup config ai:model <provider/model-id> | --clear
  krudo setup config ai:decision-model <provider/model-id> | --clear
  krudo setup config ai:show [--json]
  krudo setup config ai:unregister <provider>

Subcommands:
  ai:register <provider>              Prompt for an API key and store it in the
                                      OS keychain. Provider must be one of:
                                      anthropic, openai, openrouter,
                                      amazon-bedrock, google
                                      For amazon-bedrock, the stored key is
                                      used as the bearer key. Region and AWS
                                      credentials come from the environment:
                                      AWS_REGION, AWS_ACCESS_KEY_ID,
                                      AWS_SECRET_ACCESS_KEY.
  ai:model <provider/model-id>        Set the default model (e.g.
                                      anthropic/claude-sonnet-4-5), or pass
                                      --clear to unset it
  ai:decision-model <provider/model-id>  Set the optional decision model (e.g.
                                      openrouter/openai/o3-mini), or pass
                                      --clear to unset it
  ai:show [--json]                    Print the current AI config. API keys are
                                      redacted to their last 4 characters.
  ai:unregister <provider>            Remove the stored API key from the
                                      OS keychain

Options:
  --clear        Unset the model or decision-model
  --json         Print JSON instead of text (ai:show only)
  -h, --help     Show this help

Exit codes: 0 when all is well, 1 when no credential found, 2 for a usage error.

Examples:
  $ krudo setup config ai:register anthropic
  Get your API key at: https://console.anthropic.com/settings/keys
  Enter your Anthropic API key: sk-ant-...
  Anthropic API key stored in keychain

  $ krudo setup config ai:model anthropic/claude-sonnet-4-5
  Default model set to anthropic/claude-sonnet-4-5

  $ krudo setup config ai:show
  model:          anthropic/claude-sonnet-4-5
  decision-model: (not set)
  credentials:
    anthropic: ...1234`,
  main: async (args, _cwd) => {
    let values: { root?: string; json?: boolean; clear?: boolean; help?: boolean }
    let positionals: ReadonlyArray<string>
    try {
      const parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' },
          clear: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' }
        }
      })
      values = parsed.values
      positionals = parsed.positionals
    } catch (error) {
      throw new UsageError({ message: error instanceof Error ? error.message : String(error) })
    }
    const [subcommand, ...rest] = positionals
    const clear = values.clear ?? false
    switch (subcommand) {
      case 'ai:register':
        return aiRegister(rest[0] ?? '')
      case 'ai:model':
        return aiModel(rest[0] ?? '', clear)
      case 'ai:decision-model':
        return aiDecisionModel(rest[0] ?? '', clear)
      case 'ai:show':
        return aiShow(values.json ?? false)
      case 'ai:unregister':
        return aiUnregister(rest[0] ?? '')
      default:
        throw new UsageError({ message: `unknown config subcommand "${subcommand ?? ''}"` })
    }
  }
}
