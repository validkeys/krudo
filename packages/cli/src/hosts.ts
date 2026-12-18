import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { mergeMcpConfig, mergeOpenCodeConfig } from './hooks.js'

/** An agent host that krudo can register its MCP server with. */
export type HostName = 'claude-code' | 'opencode' | 'pi' | 'cursor' | 'gemini' | 'codex'

/** What a merge gives back: the new file text, or a reason it could not proceed. */
export type MergeResult = { readonly text: string } | { readonly reason: string }

/** A project file that holds one host's MCP servers. */
export interface McpFile {
  /** Absolute path of the file. */
  readonly path: string
  /** The merge to run on the file's current text. */
  readonly merge: (existing: string | undefined) => MergeResult
}

/**
 * One agent host.
 *
 * `krudo init` does not assume which host a project uses. It looks for the
 * host's files in the project, or for the variable the host sets when the
 * command runs inside it, and writes only for the hosts it finds.
 */
export interface Host {
  readonly name: HostName
  /**
   * Environment variables the host sets for the commands it runs. They let
   * `krudo init` recognise the host when an agent runs it in a project that
   * has none of the host's files yet.
   */
  readonly env: ReadonlyArray<string>
  /** Paths, relative to the project root, that show the project uses this host. */
  readonly signals: ReadonlyArray<string>
  /** Returns the project file that holds this host's MCP servers. Undefined when krudo cannot edit it. */
  readonly mcpFile: ((root: string) => McpFile) | undefined
  /** For a host krudo cannot write: where the server goes, and what to add. */
  readonly manual: { readonly path: string; readonly note: string } | undefined
}

/**
 * The hosts krudo knows, in the order `krudo init` writes them.
 *
 * Every file here was checked against the host's own docs or against the
 * host itself on 2026-12-12. Codex is the exception: it keeps its servers in
 * TOML, which krudo does not edit, so krudo prints the entry for it instead.
 */
export const hosts: ReadonlyArray<Host> = [
  {
    name: 'claude-code',
    env: ['CLAUDECODE'],
    signals: ['.claude', 'CLAUDE.md', '.mcp.json'],
    mcpFile: (root) => ({ path: join(root, '.mcp.json'), merge: (existing) => mergeMcpConfig(existing) }),
    manual: undefined
  },
  {
    name: 'opencode',
    env: ['OPENCODE'],
    signals: ['opencode.json', 'opencode.jsonc', '.opencode'],
    // opencode reads its project config from either place. Merge into the one
    // that exists so a project never ends up with the krudo server in both.
    mcpFile: (root) => {
      const nested = join(root, '.opencode', 'opencode.json')
      return {
        path: existsSync(nested) ? nested : join(root, 'opencode.json'),
        merge: (existing) => mergeOpenCodeConfig(existing)
      }
    },
    manual: undefined
  },
  {
    name: 'pi',
    env: ['PI_CODING_AGENT'],
    signals: ['.pi'],
    mcpFile: (root) => ({
      path: join(root, '.pi', 'mcp.json'),
      merge: (existing) => mergeMcpConfig(existing, '.pi/mcp.json')
    }),
    manual: undefined
  },
  {
    name: 'cursor',
    env: [],
    signals: ['.cursor', '.cursorrules'],
    mcpFile: (root) => ({
      path: join(root, '.cursor', 'mcp.json'),
      merge: (existing) => mergeMcpConfig(existing, '.cursor/mcp.json')
    }),
    manual: undefined
  },
  {
    name: 'gemini',
    env: [],
    signals: ['.gemini', 'GEMINI.md'],
    mcpFile: (root) => ({
      path: join(root, '.gemini', 'settings.json'),
      merge: (existing) => mergeMcpConfig(existing, '.gemini/settings.json')
    }),
    manual: undefined
  },
  {
    name: 'codex',
    env: [],
    signals: ['.codex'],
    mcpFile: undefined,
    manual: {
      path: '~/.codex/config.toml',
      note: 'krudo does not edit TOML. Add this to config.toml: [mcp_servers.krudo] with command = "npx" and args = ["--no-install", "krudo", "daemon", "mcp"]'
    }
  }
]

/** Returns the host with the given name, or undefined when krudo does not know it. */
export const hostByName = (name: string): Host | undefined => hosts.find((host) => host.name === name)

/** The names of every host, as one list, for a usage error. */
export const hostNames = (): string => hosts.map((host) => host.name).join(', ')

/**
 * Returns every host the project already uses, in the order of the table.
 * A host counts when the command runs inside it or when the project has one
 * of its files.
 */
export const detectHosts = (root: string, env: NodeJS.ProcessEnv = process.env): HostName[] =>
  hosts
    .filter(
      (host) =>
        host.env.some((key) => env[key] !== undefined) || host.signals.some((signal) => existsSync(join(root, signal)))
    )
    .map((host) => host.name)

/**
 * The host this command is running inside, by its environment marker, or
 * undefined when the command runs in a plain terminal. The running host is
 * what a report card is about, so it wins over the hosts the project's files
 * name.
 */
export const runningHost = (env: NodeJS.ProcessEnv = process.env): HostName | undefined =>
  hosts.find((host) => host.env.some((key) => env[key] !== undefined))?.name
