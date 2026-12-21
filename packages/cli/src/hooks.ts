/**
 * A single hook command entry in a Claude Code hooks group.
 * Both `command` and optional `matcher` match the .claude/settings.json schema.
 */
export interface HookCommand {
  /** The shell command to run. */
  readonly command: string
}

/** A matcher group: an optional matcher filter and one or more hook commands. */
interface HookGroup {
  /** When set, the group only fires when the event matches this string. */
  readonly matcher?: string
  /** The commands in this group. */
  readonly hooks: ReadonlyArray<HookCommand>
}

/**
 * Returns the Claude Code hook groups that krudo manages, keyed by event name.
 *
 * Stop: runs krudo done.
 * PostToolUse: runs krudo lint then krudo guard --hook save after any Edit or Write tool.
 * PreToolUse: runs krudo guard --hook commit before any Bash tool.
 *
 * The verdict and guard report go to stderr (1>&2) because that is what Claude
 * Code shows the model when it blocks. `|| exit 2` maps any non-zero exit of
 * krudo done to the exit code that keeps Claude working (blocks the event).
 *
 * Note: the shape was verified against third-party configurations and search
 * results (aftergradient.com/guides/claude-code-hooks, dankdev.com, et al.)
 * because the official reference at code.claude.com/docs/en/hooks and
 * docs.anthropic.com/en/docs/claude-code/hooks returned 403 during development.
 * The shape matches the documented JSON schema (hooks key → event → array of
 * groups → { hooks: [{ type, command }] }).
 */
export const claudeHooks = (): Record<string, ReadonlyArray<HookGroup>> => ({
  Stop: [
    {
      hooks: [
        {
          // `npx --no-install` finds the local krudo bin without a global install.
          // stderr carries the done verdict so the host shows it to the model when it blocks.
          // exit 2 is the code that keeps Claude working (blocks the Stop event).
          command: 'npx --no-install krudo done 1>&2 || exit 2'
        }
      ]
    }
  ],
  PostToolUse: [
    {
      // Fires after any Edit or Write tool use. Reads the saved file from stdin.
      // Spec requires both krudo lint and krudo guard to run on save.
      matcher: 'Edit|Write',
      hooks: [
        {
          command: 'npx --no-install krudo lint 1>&2 || exit 2'
        },
        {
          command: 'npx --no-install krudo guard --hook save 1>&2 || exit 2'
        }
      ]
    }
  ],
  PreToolUse: [
    {
      // Fires before any Bash tool use. Reads the command from stdin.
      matcher: 'Bash',
      hooks: [
        {
          command: 'npx --no-install krudo guard --hook commit 1>&2 || exit 2'
        }
      ]
    }
  ]
  // Other hosts (e.g. Cursor, Windsurf) would go here with their own settings files.
  // See packages/cli/src/init.ts where files are written per host.
})

// ---------------------------------------------------------------------------
// MCP entries for agent hosts
// ---------------------------------------------------------------------------

/** How a host starts the krudo MCP server: the project's own bin, over stdio. */
const KRUDO_MCP_COMMAND = ['npx', '--no-install', 'krudo', 'daemon', 'mcp'] as const

/**
 * Writes the small config files below the way Prettier keeps them: two-space
 * indent, and an array of short plain values on one line. init writes into
 * files a project keeps under a formatter, so its text has to survive one
 * unchanged.
 */
const toJson = (value: unknown, indent = ''): string => {
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const items = value.map((item) => toJson(item, inner))
    const flat = `[${items.join(', ')}]`
    const plain = value.every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
    return plain && inner.length + flat.length <= 80
      ? flat
      : `[\n${items.map((item) => inner + item).join(',\n')}\n${indent}]`
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return '{}'
    return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${toJson(item, inner)}`).join(',\n')}\n${indent}}`
  }
  return JSON.stringify(value)
}

/**
 * Returns the MCP server entry that krudo writes into `.mcp.json`.
 *
 * The entry is named `krudo` and runs `npx --no-install krudo daemon mcp`, which
 * finds the local krudo binary without a global install. This is what Claude
 * Code reads to start the MCP server over stdio when it opens the project.
 */
export const claudeMcp = (): { mcpServers: Record<string, { command: string; args: string[] }> } => ({
  mcpServers: {
    krudo: {
      command: KRUDO_MCP_COMMAND[0],
      args: KRUDO_MCP_COMMAND.slice(1)
    }
  }
})

/**
 * Merges the krudo MCP server entry into the text of a file that keeps its
 * servers under `mcpServers`: the `.mcp.json` of Claude Code, the `.pi/mcp.json`
 * of Pi, the `.cursor/mcp.json` of Cursor and the `.gemini/settings.json` of
 * Gemini CLI.
 * Pure: returns the new JSON text, or a reason when it cannot proceed.
 *
 * - `undefined` → new file with only the krudo server.
 * - Valid JSON → krudo entry is added or updated; other servers and keys are kept.
 * - Invalid JSON → returns `{ reason }` and writes nothing.
 *
 * `fileName` names the file in the reason.
 *
 * Merging twice gives the same text (idempotent).
 */
export const mergeMcpConfig = (
  existing: string | undefined,
  fileName = '.mcp.json'
): { text: string } | { reason: string } => {
  const { mcpServers: krudoServers } = claudeMcp()

  if (existing === undefined) {
    return { text: toJson({ mcpServers: krudoServers }) + '\n' }
  }

  let config: Record<string, unknown>
  try {
    config = JSON.parse(existing) as Record<string, unknown>
  } catch {
    return { reason: `existing ${fileName} is not valid JSON` }
  }

  const existingServers =
    typeof config['mcpServers'] === 'object' && config['mcpServers'] !== null
      ? (config['mcpServers'] as Record<string, unknown>)
      : {}

  const merged: Record<string, unknown> = {
    ...config,
    mcpServers: { ...existingServers, ...krudoServers }
  }

  return { text: toJson(merged) + '\n' }
}

/**
 * Returns the MCP server entry that krudo writes into `opencode.json`.
 *
 * opencode keeps local servers under `mcp.servers` and takes the command as
 * one array. It does not read `.mcp.json`.
 */
export const opencodeMcp = (): {
  mcp: { servers: Record<string, { type: 'local'; command: ReadonlyArray<string> }> }
} => ({
  mcp: {
    servers: { krudo: { type: 'local', command: KRUDO_MCP_COMMAND } }
  }
})

/** The schema line opencode writes at the top of its own config file. */
const OPENCODE_SCHEMA = 'https://opencode.ai/config.json'

/**
 * Merges the krudo MCP server entry into an existing `opencode.json` text.
 * Pure: returns the new JSON text, or a reason when it cannot proceed.
 *
 * - `undefined` → new file with only the krudo server.
 * - Valid JSON → krudo entry is added or updated under `mcp.servers`; every
 *   other setting and server is kept.
 * - Invalid JSON → returns `{ reason }` and writes nothing.
 *
 * Merging twice gives the same text (idempotent).
 */
export const mergeOpenCodeConfig = (existing: string | undefined): { text: string } | { reason: string } => {
  const { mcp: krudoMcp } = opencodeMcp()

  if (existing === undefined) {
    // opencode adds this line itself the first time it runs. Write it now so
    // the file does not change under the project afterwards.
    return { text: toJson({ $schema: OPENCODE_SCHEMA, mcp: krudoMcp }) + '\n' }
  }

  let config: Record<string, unknown>
  try {
    config = JSON.parse(existing) as Record<string, unknown>
  } catch {
    return { reason: 'existing opencode.json is not valid JSON' }
  }

  const mcp =
    typeof config['mcp'] === 'object' && config['mcp'] !== null ? (config['mcp'] as Record<string, unknown>) : {}
  const servers =
    typeof mcp['servers'] === 'object' && mcp['servers'] !== null ? (mcp['servers'] as Record<string, unknown>) : {}

  const merged: Record<string, unknown> = {
    ...config,
    mcp: { ...mcp, servers: { ...servers, ...krudoMcp.servers } }
  }

  return { text: toJson(merged) + '\n' }
}

/**
 * Determines whether a hook group was written by krudo.
 * A group is krudo's when every command in it starts with a krudo invocation.
 */
const isKrudoGroup = (group: HookGroup): boolean =>
  group.hooks.length > 0 &&
  group.hooks.every((h) => h.command.startsWith('npx --no-install krudo') || h.command.startsWith('krudo '))

/**
 * Merges krudo's hooks into an existing .claude/settings.json text.
 * Pure: returns the new JSON text, or a reason when it cannot proceed.
 *
 * - `undefined` → new file with only the hooks key.
 * - Valid JSON → krudo's groups replace any groups it wrote before, other groups kept.
 * - Invalid JSON → returns `{ reason }` and writes nothing.
 *
 * A group is krudo's when every command in it starts with a krudo invocation.
 * This check ensures a second run is a no-op.
 */
export const mergeSettings = (
  existing: string | undefined,
  hooks: Record<string, ReadonlyArray<HookGroup>>
): { text: string } | { reason: string } => {
  if (existing === undefined) {
    return { text: JSON.stringify({ hooks }, null, 2) + '\n' }
  }

  let settings: Record<string, unknown>
  try {
    settings = JSON.parse(existing) as Record<string, unknown>
  } catch {
    return { reason: 'existing .claude/settings.json is not valid JSON' }
  }

  const existingHooks =
    typeof settings.hooks === 'object' && settings.hooks !== null
      ? (settings.hooks as Record<string, Array<HookGroup>>)
      : {}

  const merged: Record<string, Array<HookGroup>> = { ...existingHooks }

  for (const [event, krudoGroups] of Object.entries(hooks)) {
    const existing = merged[event] ?? []
    // Remove old krudo groups, keep the rest.
    const kept = existing.filter((g) => !isKrudoGroup(g))
    merged[event] = [...kept, ...krudoGroups]
  }

  return {
    text: JSON.stringify({ ...settings, hooks: merged }, null, 2) + '\n'
  }
}
