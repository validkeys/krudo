import { constants, readFileSync, realpathSync } from 'node:fs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { delimiter, join } from 'node:path'
import {
  type CallToolResult,
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type EvidenceSource, type EvidenceSourceName, type KrudoConfig } from '@krudo/core'
import { headSha } from './gitrev.js'
import { type Language } from './syntax.js'

// ---------------------------------------------------------------------------
// The one MCP-client integration for type-aware evidence (F10)
// ---------------------------------------------------------------------------

/** What a source is called in an answer: `agent-lsp` (a language server) or `codebase-memory` (a graph). */
export type SourceName = 'agent-lsp' | 'codebase-memory'

/** The name of each configured source, as an answer spells it. */
export const sourceNames: Readonly<Record<EvidenceSourceName, SourceName>> = {
  agentLsp: 'agent-lsp',
  codebaseMemory: 'codebase-memory'
}

/** One source as the config names it. */
export interface ConfiguredSource {
  readonly kind: EvidenceSourceName
  readonly source: EvidenceSource
}

/** What `designs.sources` allows: the sources in the order of precedence, or a message saying why none could be read. */
export type SourcesAllowed =
  | { readonly ok: true; readonly sources: ReadonlyArray<ConfiguredSource> }
  | { readonly ok: false; readonly message: string }

/** What sourcesOf answers for `sources: 'auto'`: the caller resolves it with resolveAutoSources before any source is opened. */
export type SourcesOfAnswer = SourcesAllowed | { readonly ok: 'auto' }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const kindName: Readonly<Record<string, EvidenceSourceName>> = {
  agentLsp: 'agentLsp',
  codebaseMemory: 'codebaseMemory'
}

/**
 * Reads `designs.sources` of a loaded config: the sources in the order of
 * precedence, the language server before the graph (F3). A source krudo does
 * not know, or one that names other than exactly one of a command and a url,
 * is refused: krudo would not know whether to start it or to look for it.
 * For `sources: 'auto'` it answers the `{ ok: 'auto' }` sentinel, no source:
 * the caller resolves it with `resolveAutoSources` before any source is
 * opened.
 */
export const sourcesOf = (config: KrudoConfig | undefined): SourcesOfAnswer => {
  const named = config?.designs?.sources
  if (named === undefined) return { ok: true, sources: [] }
  if (named === 'auto') return { ok: 'auto' }
  if (!isRecord(named)) {
    return {
      ok: false,
      message: `designs.sources in krudo.config.ts is not an object: give agentLsp or codebaseMemory, each a command or a url, or 'auto' to detect automatically`
    }
  }
  const sources: Array<ConfiguredSource> = []
  for (const [key, value] of Object.entries(named)) {
    const kind = kindName[key]
    if (kind === undefined) {
      return {
        ok: false,
        message: `designs.sources in krudo.config.ts names "${key}"; krudo knows agentLsp, codebaseMemory`
      }
    }
    const at = `designs.sources.${kind} in krudo.config.ts`
    if (!isRecord(value)) return { ok: false, message: `${at} is not an object: give a command or a url` }
    const { command, args, url, tokenEnv } = value as EvidenceSource
    if (command !== undefined && url !== undefined) {
      return {
        ok: false,
        message: `${at} names a command and a url; give one: a command krudo starts, or a url krudo expects running`
      }
    }
    if (command === undefined && url === undefined) {
      return {
        ok: false,
        message: `${at} names neither a command nor a url; give one: a command krudo starts, or a url krudo expects running`
      }
    }
    if (command !== undefined) {
      if (typeof command !== 'string' || command === '') return { ok: false, message: `${at} names an empty command` }
      if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) {
        return { ok: false, message: `${at} has args that are not a list of strings` }
      }
    }
    if (url !== undefined) {
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
        return { ok: false, message: `${at} names a url that is not http or https: "${String(url)}"` }
      }
    }
    if (tokenEnv !== undefined) {
      if (command !== undefined || url === undefined) {
        return {
          ok: false,
          message: `${at} sets tokenEnv; only a url source takes one: a command gets its environment from the shell that starts krudo`
        }
      }
      if (typeof tokenEnv !== 'string' || tokenEnv === '') {
        return {
          ok: false,
          message: `${at} sets tokenEnv to nothing: name the environment variable that holds the bearer token`
        }
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) {
        return {
          ok: false,
          message: `${at} sets tokenEnv to "${tokenEnv}"; name a valid environment variable: letters, digits and underscore, not starting with a digit`
        }
      }
    }
    sources.push({ kind, source: value as EvidenceSource })
  }
  // The table's order is the precedence, whatever order the config lists them in.
  sources.sort((a, b) => Object.keys(kindName).indexOf(a.kind) - Object.keys(kindName).indexOf(b.kind))
  return { ok: true, sources }
}

// ---------------------------------------------------------------------------
// sources: 'auto' — what the project uses, found from its files and tools (issue 113)
// ---------------------------------------------------------------------------

/** Whether the file of this path is there: a marker of a language or a tool, and nothing of it is read. */
const hasFile = async (path: string): Promise<boolean> => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Whether an executable of this name is runnable: the root's own .bin first, then every directory of PATH. */
const probeBin = async (root: string, name: string): Promise<boolean> => {
  const candidates = [join(root, 'node_modules', '.bin', name)]
  for (const entry of (process.env['PATH'] ?? '').split(delimiter)) {
    if (entry !== '') candidates.push(join(entry, name))
  }
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return true
    } catch {
      // Absent or not runnable is simply not the tool; the next candidate decides.
    }
  }
  return false
}

/**
 * Probes a root once for what it uses. A `tsconfig.json` with a runnable
 * `typescript-language-server` configures the TypeScript language server, a
 * `go.mod` with a runnable `gopls` configures gopls, and a runnable
 * `codebase-memory-mcp` configures the graph — the language server before
 * the graph (F3), and a root of both languages as one language server for
 * both. Nothing detected is no source, and one diagnostic line on stderr
 * names the root and what was checked: an explanation, not an error. A root
 * that cannot be read answers like the empty case, for every probe failure
 * is swallowed: an absence is not a refusal.
 */
const probeAutoSources = async (root: string): Promise<SourcesAllowed> => {
  const [tsMarker, tsTool, goMarker, goTool, graphTool] = await Promise.all([
    hasFile(join(root, 'tsconfig.json')),
    probeBin(root, 'typescript-language-server'),
    hasFile(join(root, 'go.mod')),
    probeBin(root, 'gopls'),
    probeBin(root, 'codebase-memory-mcp')
  ])
  const ts = tsMarker && tsTool
  const go = goMarker && goTool
  const sources: Array<ConfiguredSource> = []
  if (ts && go) {
    // One language server serves both languages: one process, both asked.
    sources.push({
      kind: 'agentLsp',
      source: {
        command: 'typescript-language-server',
        args: ['go:gopls', 'typescript:typescript-language-server,--stdio']
      }
    })
  } else if (ts) {
    sources.push({ kind: 'agentLsp', source: { command: 'typescript-language-server', args: ['--stdio'] } })
  } else if (go) {
    sources.push({ kind: 'agentLsp', source: { command: 'gopls' } })
  }
  if (graphTool) sources.push({ kind: 'codebaseMemory', source: { command: 'codebase-memory-mcp' } })
  if (sources.length === 0) {
    console.error(
      `[krudo] sources: 'auto' found no source for ${root}: checked tsconfig.json with typescript-language-server, go.mod with gopls, and codebase-memory-mcp`
    )
  }
  return { ok: true, sources }
}

/** The answers per root, held as promises so concurrent callers await one probe. */
const _autoSources = new Map<string, Promise<SourcesAllowed>>()

/**
 * Resolves `sources: 'auto'` for a root: what the project uses, found from
 * its files and tools. The caller awaits this before any source is opened
 * when `sourcesOf` answered the `'auto'` sentinel. The answer is cached for
 * the process lifetime: a config is read once, and re-probing on every
 * question would pay for the same walk again and again.
 */
export const resolveAutoSources = (root: string): Promise<SourcesAllowed> => {
  const cached = _autoSources.get(root)
  if (cached !== undefined) return cached
  const probed = probeAutoSources(root)
  _autoSources.set(root, probed)
  return probed
}

/**
 * Empties the per-root cache of `resolveAutoSources`. For tests, which need
 * each scenario to probe its scratch root afresh.
 */
export const clearAutoSourcesCache = (): void => {
  _autoSources.clear()
}

// ---------------------------------------------------------------------------
// Reading an answer (decision 40)
// ---------------------------------------------------------------------------

/**
 * What a source answered: `structuredContent` when it is an object, else the
 * first text item parsed as JSON when it parses, else that text. Undefined
 * when it said nothing. agent-lsp's results are arrays, which
 * `structuredContent` cannot hold, so they arrive as text.
 */
export const payloadOf = (result: CallToolResult): unknown => {
  const structured = result.structuredContent
  if (isRecord(structured)) return structured
  const text = result.content.find((item) => item.type === 'text')?.text
  if (text === undefined) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

/** The text a source said, whatever its items. */
const textOf = (result: CallToolResult): string =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
    .trim()

// ---------------------------------------------------------------------------
// Opening a source
// ---------------------------------------------------------------------------

/** A source that could not answer: which one, and why. */
export class SourceFailure extends Error {
  readonly source: SourceName
  constructor(source: SourceName, message: string) {
    super(message)
    this.name = 'SourceFailure'
    this.source = source
  }
}

/** A connection to one source, for one question. */
export interface SourceLink {
  readonly name: SourceName
  /**
   * One tool call and what the source answered. Rejects with `SourceFailure`
   * when the source did not answer: a timeout, a closed connection, a tool
   * that reported an error. `options.timeoutMs` overrides the timeout for a
   * call that is not a question, such as indexing a tree.
   */
  readonly call: (
    tool: string,
    args: Record<string, unknown>,
    options?: { readonly timeoutMs?: number | undefined }
  ) => Promise<unknown>
  /** Stops what krudo started; a url source is left running. Safe to call twice. */
  readonly close: () => Promise<void>
}

/** Options of `openSource`. */
export interface OpenSourceOptions {
  /** How long one call may take before the source is taken to have not answered. Default: 60 s. */
  readonly timeoutMs?: number | undefined
  /** The environment a url source's bearer token is read from, by the name its tokenEnv names. Defaults to the process's own. Tests inject their own. */
  readonly env?: Record<string, string | undefined> | undefined
}

/** A question may take a minute: a language server indexes a large tree before it answers the first time. */
export const SOURCE_TIMEOUT_MS = 60_000

/** Indexing a tree for the first time may take minutes; it is not a question. */
export const SOURCE_INDEX_TIMEOUT_MS = 10 * 60_000

/**
 * One diagnostic line on stderr, and only when KRUDO_DEBUG is 1: how long a
 * source took to start and how long indexing took, so the cost of a question
 * is measurable.
 */
const debug = (line: string): void => {
  if (process.env['KRUDO_DEBUG'] === '1') console.error(`[krudo] ${line}`)
}

/** Why a call did not answer, in a sentence. */
const whyNot = (error: unknown, timeoutMs: number): string => {
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return `did not answer within ${timeoutMs / 1000} seconds (timed out)`
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed) return 'closed the connection'
  return error instanceof Error && error.message !== '' ? error.message : String(error)
}

/** Whether the transport met a 401: its UnauthorizedError, or, provider-less, the SdkHttpError of the same status. */
const isUnauthorized = (error: unknown): boolean =>
  error instanceof UnauthorizedError || (error instanceof SdkHttpError && error.status === 401)

/** The one sentence a 401 gets, naming the url and, when the source names one, the env var to check. */
const rejected401 = (url: string, tokenEnv: string | undefined): string =>
  `401 from ${url}: the server requires authentication${tokenEnv === undefined ? '' : `; check that ${tokenEnv} holds a valid bearer token`}`

/**
 * Reads a source's stderr as it comes, so a source that talks a lot never
 * blocks on a full pipe, and keeps every line of it for the message when the
 * source cannot be reached.
 */
const tailOf = (transport: StdioClientTransport): { said: string } => {
  const said = { said: '' }
  transport.stderr?.on('data', (chunk: Buffer) => {
    said.said += chunk.toString('utf8')
  })
  return said
}

/** What a source said on stderr, short enough for a diagnostic: its first lines, where the reason is, and its last. */
const saidInShort = (said: string): string => {
  const lines = said.split('\n')
  return (lines.length > 6 ? [...lines.slice(0, 2), '  …', ...lines.slice(-4)] : lines).join('\n').trimEnd()
}

/**
 * Opens one configured source (F10, decision 11). A `command` is started by
 * krudo in the krudo root and stopped by `close`, as krudo starts the memory
 * server; a `url` is a server krudo expects to be running, which `close`
 * leaves running. A `url` with a `tokenEnv` reads the bearer token from the
 * environment by that name when the server asks for one, starting at the
 * connect; a variable that is not set, or a 401 from the server, rejects with
 * a `SourceFailure` naming the url and the variable. Rejects with
 * `SourceFailure` when the source cannot be reached: the message names the
 * source and the command or the url.
 */
export const openSource = async (
  configured: ConfiguredSource,
  root: string,
  options: OpenSourceOptions = {}
): Promise<SourceLink> => {
  const name = sourceNames[configured.kind]
  const timeoutMs = options.timeoutMs ?? SOURCE_TIMEOUT_MS
  const { source } = configured
  const envOf = options.env ?? process.env
  const url = source.url
  const tokenEnv = source.tokenEnv
  const client = new Client({ name: 'krudo', version: '0.0.0' })
  const call = async (
    tool: string,
    args: Record<string, unknown>,
    options: { readonly timeoutMs?: number | undefined } = {}
  ): Promise<unknown> => {
    const limit = options.timeoutMs ?? timeoutMs
    let result: CallToolResult
    try {
      result = await client.callTool({ name: tool, arguments: args }, { timeout: limit })
    } catch (error) {
      if (isUnauthorized(error)) {
        throw new SourceFailure(
          name,
          url === undefined
            ? `krudo asked ${tool} and the source answered 401: the server requires authentication`
            : rejected401(url, tokenEnv)
        )
      }
      if (error instanceof SourceFailure) throw error // our own: the token went missing mid-session
      throw new SourceFailure(name, `krudo asked ${tool} and the source ${whyNot(error, limit)}`)
    }
    if (result.isError === true) throw new SourceFailure(name, `${tool} answered with an error: ${textOf(result)}`)
    return payloadOf(result)
  }
  const close = async (): Promise<void> => {
    await client.close().catch(() => undefined)
  }

  if (url !== undefined) {
    const authProvider =
      tokenEnv === undefined
        ? undefined
        : {
            token: async (): Promise<string | undefined> => {
              const token = envOf[tokenEnv]
              if (token === undefined || token === '')
                throw new SourceFailure(name, `${tokenEnv} is not set; set it to the bearer token for ${url}`)
              return token
            }
          }
    const transport = new StreamableHTTPClientTransport(
      new URL(url),
      authProvider === undefined ? {} : { authProvider }
    )
    try {
      await client.connect(transport)
    } catch (error) {
      if (error instanceof SourceFailure) throw error // our own: the env var the token was asked from is missing
      if (isUnauthorized(error)) {
        throw new SourceFailure(name, rejected401(url, tokenEnv))
      }
      throw new SourceFailure(name, `nothing answered at ${url}: ${whyNot(error, timeoutMs)}`)
    }
    return { name, call, close }
  }

  // The output krudo reads is JSON: agent-lsp's default wire format is not.
  const env = {
    ...(process.env as Record<string, string | undefined>),
    ...(configured.kind === 'agentLsp' ? { AGENT_LSP_OUTPUT_FORMAT: 'json' } : {})
  }
  const transport = new StdioClientTransport({
    command: source.command!,
    args: [...(source.args ?? [])],
    cwd: root,
    env,
    stderr: 'pipe'
  })
  const stderr = tailOf(transport)
  try {
    await client.connect(transport)
  } catch (error) {
    const said = stderr.said.trim() === '' ? '' : `; it said: ${saidInShort(stderr.said)}`
    throw new SourceFailure(name, `could not start ${source.command!} in ${root}: ${whyNot(error, timeoutMs)}${said}`)
  }
  return { name, call, close }
}

/**
 * Opens one source for a question, timing the start of a command source when
 * KRUDO_DEBUG is 1: a url source is expected to be running already, so its
 * connect is not krudo's cost to explain.
 */
const openTimed = async (configured: ConfiguredSource, root: string): Promise<SourceLink> => {
  const started = Date.now()
  const link = await openSource(configured, root)
  if (configured.source.command !== undefined) {
    debug(`started ${configured.source.command} in ${root} in ${Date.now() - started}ms`)
  }
  return link
}

// ---------------------------------------------------------------------------
// The lifecycle `sourceFor` owns (issue 25)
// ---------------------------------------------------------------------------

/**
 * The cache key of a configured source: a stable serialisation whose object
 * keys are sorted at every level and whose arrays keep their order, so two
 * configs equal but for the order the config listed their keys serialise the
 * same, and different configs serialise differently.
 */
export const canonicalKey = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalKey(item)).join(',')}]`
  if (isRecord(value)) {
    const sorted = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${sorted.map(([key, item]) => `${JSON.stringify(key)}:${canonicalKey(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * What `sourceFor` hands the callback: the live link to ask the question of,
 * whether a session connection opened earlier was reused, whether the source
 * was pointed at the root on this call (for the graph: indexed), and the
 * languages it serves.
 */
export interface SourcedLink {
  /** The live link to ask the question of. */
  readonly link: SourceLink
  /** True when a session connection opened earlier answered; false when krudo opened the source for this call. */
  readonly reused: boolean
  /**
   * True when the source was pointed at the root on this call: on open, and on
   * a reused graph whose checkout moved since the stored index. A reused
   * connection the freshness check cleared was pointed the last time it was.
   */
  readonly pointed: boolean
  /** The languages the source serves for the root, when it could say; the caller then takes every language. */
  readonly serves: ReadonlyArray<Language> | undefined
}

/** Every non-session link while it is open, so the exit handler can stop what krudo started. */
const _nonSession = new Set<SourceLink>()

/** One exit handler for the life of the process, whatever the number of questions. */
let _nonSessionExitRegistered = false

/** One cached session connection: the live link, the questions on it now, and the languages it said it serves. */
interface SessionConnection {
  readonly link: SourceLink
  inFlight: number
  readonly serves: ReadonlyArray<Language> | undefined
}

/**
 * One connection per session id plus config, kept for the life of the session:
 * a daemon asks many questions of the same source and must not start it per
 * question. Closed by `closeAllSessionSources` when the session ends.
 */
const _sessionConnections = new Map<string, SessionConnection>()

/**
 * The open in progress per cache key, so concurrent callers of a miss or a
 * reconnect await ONE open, never two.
 */
const _pending = new Map<string, Promise<SourceLink>>()

/**
 * The commit a session's graph index was built from, per cache key: a reused
 * connection whose checkout still sits at that commit is not indexed again.
 * Filled only once an index succeeded, and cleared with the connection.
 */
const _sessionIndexState = new Map<string, { readonly revision: string }>()

/** The cache key of one session's connection to one configured source. */
const sessionKey = (sessionId: string, configured: ConfiguredSource): string =>
  `${sessionId}:${canonicalKey(configured)}`

/** The answer's view of one session connection: whether a connection opened earlier answered, and whether this call pointed it at the root. */
const sourcedOf = (connection: SessionConnection, reused: boolean, pointed: boolean): SourcedLink => ({
  link: connection.link,
  reused,
  pointed,
  serves: connection.serves
})

/**
 * Remembers the commit a graph's index was built from — only after the index
 * succeeded, so until a success is stored every call indexes. Outside a git
 * repository nothing is stored: the next call cannot confirm freshness and
 * indexes again.
 */
const rememberIndexed = (key: string, configured: ConfiguredSource, root: string): void => {
  if (configured.kind !== 'codebaseMemory') return
  const head = headSha(root)
  if (head !== undefined) _sessionIndexState.set(key, { revision: head })
}

/**
 * Whether a reused session connection must be pointed at the root again on
 * this call: only a graph is, and only when the checkout's HEAD is not the
 * commit the stored index was built from — outside a repository, or with
 * nothing stored, krudo cannot confirm the index is fresh, so it indexes. A
 * language server is never re-pointed: `start_lsp` already ran on that live
 * connection.
 */
const mustRepoint = (key: string, configured: ConfiguredSource, root: string): boolean => {
  if (configured.kind !== 'codebaseMemory') return false
  const head = headSha(root)
  if (head === undefined) return true
  const stored = _sessionIndexState.get(key)
  return stored === undefined || stored.revision !== head
}

/**
 * Opens the session connection for a cache key through the pending slot: the
 * first caller opens, points and stores the connection — remembering the
 * commit the index was built from, so a later reuse can skip it — and every
 * concurrent caller awaits that one open. An open, point or serves failure
 * closes what was opened, frees the slot, and leaves no cache entry.
 */
const openSessionConnection = async (
  key: string,
  configured: ConfiguredSource,
  root: string
): Promise<SessionConnection> => {
  const pending = _pending.get(key)
  if (pending !== undefined) {
    await pending
    return _sessionConnections.get(key)!
  }
  const opening = (async (): Promise<SourceLink> => {
    const link = await openTimed(configured, root)
    try {
      await pointAt(configured, link, root)
      rememberIndexed(key, configured, root)
      const serves = await languagesServed(configured, link, root)
      _sessionConnections.set(key, { link, inFlight: 0, serves })
      return link
    } catch (error) {
      // Nothing is cached: the caller sees the failure and the slot is free for a retry.
      await link.close().catch(() => undefined)
      throw error
    }
  })()
  _pending.set(key, opening)
  try {
    await opening
  } finally {
    // Freed even when the open failed, so the next attempt opens again.
    _pending.delete(key)
  }
  return _sessionConnections.get(key)!
}

/**
 * Asks one question of one configured source (issue 25). Outside a session
 * every call opens its own source, points it at the krudo root, and closes it
 * when the question is done — thrown or not. Inside a session (`sessionId`
 * given) one connection per configured source is kept for the life of the
 * session: the second call reuses it, a call the source died under re-opens
 * once and retries the question once, and the session host closes every
 * connection with `closeAllSessionSources` when the session ends.
 */
export const sourceFor = async <T>(
  sessionId: string | undefined,
  configured: ConfiguredSource,
  root: string,
  fn: (sourced: SourcedLink) => Promise<T>
): Promise<T> => {
  if (sessionId === undefined) {
    if (!_nonSessionExitRegistered) {
      _nonSessionExitRegistered = true
      // 'exit' cannot await: best-effort, so a source krudo started never outlives krudo.
      process.on('exit', () => {
        for (const link of _nonSession) void link.close()
      })
    }
    const link = await openTimed(configured, root)
    _nonSession.add(link)
    try {
      await pointAt(configured, link, root)
      const serves = await languagesServed(configured, link, root)
      return await fn({ link, reused: false, pointed: true, serves })
    } finally {
      _nonSession.delete(link)
      await link.close()
    }
  }
  const key = sessionKey(sessionId, configured)
  const cached = _sessionConnections.get(key)
  const connection = cached ?? (await openSessionConnection(key, configured, root))
  const answerWith = async (entry: SessionConnection, reused: boolean, pointed: boolean): Promise<T> => {
    entry.inFlight++
    try {
      return await fn(sourcedOf(entry, reused, pointed))
    } finally {
      entry.inFlight--
    }
  }
  try {
    const reused = cached !== undefined
    // A reused graph whose checkout moved is indexed again before the
    // question, under the in-flight count, so a close waits for the index as
    // it waits for a question.
    let pointed = !reused
    if (reused) {
      connection.inFlight++
      try {
        if (mustRepoint(key, configured, root)) {
          await pointAt(configured, connection.link, root)
          rememberIndexed(key, configured, root)
          pointed = true
        }
      } finally {
        connection.inFlight--
      }
    }
    return await answerWith(connection, reused, pointed)
  } catch {
    // The connection died under the question: drop it, open once more through the pending slot,
    // and retry the question there; a second failure comes through.
    if (_sessionConnections.get(key) === connection) _sessionConnections.delete(key)
    void connection.link.close()
    const fresh = await openSessionConnection(key, configured, root)
    return answerWith(fresh, false, true)
  }
}

/**
 * Closes the session sources of one session id — every session's when none is
 * given — as the session host does when the session ends. Waits for the
 * questions in flight (at most five seconds, then an error naming the source),
 * closes each connection before removing it, and clears the pending slots and
 * index state with it.
 */
export const closeAllSessionSources = async (sessionId?: string | undefined): Promise<void> => {
  const prefix = sessionId === undefined ? '' : `${sessionId}:`
  // An open still in flight would otherwise complete after this loop and cache a connection
  // nobody closes: wait for it first, so it is either in the map below (and closed) or failed
  // (nothing was cached).
  const opening: Array<Promise<unknown>> = []
  for (const [key, pending] of _pending) {
    if (key.startsWith(prefix)) opening.push(pending)
  }
  await Promise.allSettled(opening)
  // Deleting the entry at hand during a Map's own iteration is safe: the passed ones are done.
  for (const [key, entry] of _sessionConnections) {
    if (!key.startsWith(prefix)) continue
    const deadline = Date.now() + 5_000
    while (entry.inFlight > 0) {
      if (Date.now() > deadline) {
        throw new Error(
          `the ${entry.link.name} source of session ${sessionId ?? '(every session)'} is still answering a question; gave up waiting to close it`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    try {
      await entry.link.close()
    } finally {
      // Removed even when close rejects: a half-closed connection is never handed out again.
      _sessionConnections.delete(key)
      _sessionIndexState.delete(key)
      _pending.delete(key)
    }
  }
}

// ---------------------------------------------------------------------------
// The root a source is pointed at (decision 32)
// ---------------------------------------------------------------------------

/** A record, or undefined. */
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** A folder as the system names it, so `/var/…` and `/private/var/…` compare equal; a folder that is not there is kept as given. */
const canonical = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** A `file://` URI or a path, as a path. */
const pathOfUri = (value: string): string => (value.startsWith('file://') ? fileURLToPath(value) : value)

/** Source file extensions that prime a TypeScript/JavaScript project when opened. */
const LSP_PRIMER_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'])

/**
 * The first non-declaration source file under a directory tree, skipping
 * `node_modules` and dot-directories.
 */
const firstSourceFile = async (dir: string): Promise<string | undefined> => {
  let entries: string[]
  try {
    entries = await readdir(dir, { encoding: 'utf8' })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (entry.startsWith('.') || entry === 'node_modules') continue
    const full = join(dir, entry)
    let s: Awaited<ReturnType<typeof stat>>
    try {
      s = await stat(full)
    } catch {
      continue
    }
    if (s.isDirectory()) {
      const found = await firstSourceFile(full)
      if (found !== undefined) return found
    } else if (LSP_PRIMER_EXTENSIONS.has(full.slice(full.lastIndexOf('.'))) && !full.endsWith('.d.ts')) {
      return full
    }
  }
  return undefined
}

/**
 * Source files to open after `start_lsp` to prime typescript-language-server:
 * one file from each directory listed in the nearest `tsconfig.json`'s
 * `include` array, so tsserver loads all relevant projects. Falls back to the
 * first source file in the root when no tsconfig is found or it has no
 * include paths. Opening files primes workspace/symbol queries without
 * affecting other language servers.
 */
const primerSourceFiles = async (root: string): Promise<ReadonlyArray<string>> => {
  let tsconfig: unknown
  try {
    tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8')) as unknown
  } catch {
    // No tsconfig or unreadable: fall back to first source file.
    const first = await firstSourceFile(root)
    return first !== undefined ? [first] : []
  }
  const includes = Array.isArray((tsconfig as Record<string, unknown>)['include'])
    ? ((tsconfig as Record<string, unknown>)['include'] as unknown[]).filter((v): v is string => typeof v === 'string')
    : []
  if (includes.length === 0) {
    const first = await firstSourceFile(root)
    return first !== undefined ? [first] : []
  }
  const primers: Array<string> = []
  for (const include of includes) {
    const dir = join(root, include)
    const first = await firstSourceFile(dir)
    if (first !== undefined) primers.push(first)
  }
  return primers
}

/**
 * The major version of the TypeScript a krudo root resolves, when one does:
 * `createRequire` from the root follows the workspace's hoisting, where a
 * plain `node_modules/typescript` lookup may not. A root that resolves no
 * TypeScript at all (a pure JavaScript project) is `undefined`, and a caller
 * that cannot tell a version stays silent.
 */
const typescriptMajorOf = (root: string): number | undefined => {
  try {
    const resolved = createRequire(pathToFileURL(join(root, 'index.js'))).resolve('typescript/package.json')
    const pkg = JSON.parse(readFileSync(resolved, 'utf8')) as { version?: unknown }
    return Number(String(pkg.version).split('.')[0])
  } catch {
    return undefined
  }
}

/**
 * The one caution when the config points typescript-language-server at a
 * TypeScript 7 workspace: TS 7 ships no `tsserver.js`, so the server exits at
 * startup and every question would fail with no reason on offer. A `--config`
 * arg means the user already names the tsserver in JSON, another language
 * server is untouched, and a TypeScript 6 workspace has nothing to explain.
 */
const warnNoTsserver = (configured: ConfiguredSource, root: string, warn: (msg: string) => void): void => {
  const args = configured.source.args
  if (!Array.isArray(args)) return
  const wantsTsserver = args.some((arg) => arg.includes('typescript-language-server'))
  const hasConfig = args.some((arg) => arg.includes('--config'))
  if (!wantsTsserver || hasConfig) return
  if (typescriptMajorOf(root) !== 7) return
  warn(
    'This workspace resolves TypeScript 7, which ships no tsserver.js, so typescript-language-server exits at startup; point agentLsp at a TS 6 tsserver-path — see CONTRIBUTING.md.'
  )
}

/**
 * Points an open source at the krudo root. agent-lsp that krudo started is
 * told the root with `start_lsp`; one krudo expects running may serve other
 * clients, so its workspace folders are listed and the root is only added
 * when it is not among them (`start_lsp` would shut its language server
 * down). codebase-memory is given the root to index, and the call waits for
 * the index. A caution the pointing can give — a TypeScript 7 workspace with
 * no tsserver — goes through `warn`, one line on stderr by default.
 */
export const pointAt = async (
  configured: ConfiguredSource,
  link: SourceLink,
  root: string,
  warn: (msg: string) => void = (msg): void => {
    process.stderr.write(`krudo: ${msg}\n`)
  }
): Promise<void> => {
  if (configured.kind === 'codebaseMemory') {
    debug(`indexing ${root} for codebase-memory`)
    const started = Date.now()
    try {
      await link.call('index_repository', { repo_path: root }, { timeoutMs: SOURCE_INDEX_TIMEOUT_MS })
    } finally {
      // Said even when the index failed: the wait before the failure is the cost.
      debug(`indexed ${root} for codebase-memory in ${Date.now() - started}ms`)
    }
    return
  }
  warnNoTsserver(configured, root, warn)
  // typescript-language-server indexes asynchronously after the first document
  // is opened: workspace/symbol queries return nothing until it is ready.
  // Open one file from each tsconfig include path to prime all projects, then
  // poll until the server responds with at least one symbol (or give up after
  // 10 seconds). Other language servers handle open_document and find_symbol
  // gracefully, so this does not break them.
  const prime = async (): Promise<void> => {
    const primers = await primerSourceFiles(root)
    if (primers.length > 0) {
      for (const primer of primers) {
        await link.call('open_document', { file_path: primer }).catch(() => undefined)
      }
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        const probe = await link.call('find_symbol', { query: 'a' }).catch(() => undefined)
        if (Array.isArray(probe) && probe.length > 0) break
      }
    }
  }
  if (configured.source.command !== undefined) {
    // When @typescript/native-preview is stable, switch agentLsp to it and remove the TS 6 tsserver-path workaround.
    await link.call('start_lsp', { root_dir: root })
    await prime()
    return
  }
  // Observed 2026-12-30 (agent-lsp 0.30.3): a fresh agent-lsp HTTP server has
  // no LSP client, and its first list_workspace_folders answers isError
  // "LSP client not initialized; call start_lsp first" — a real url-source
  // run failed there with "nothing could verify it". On a server that cold
  // there is no language server running that start_lsp would shut down, and
  // start_lsp answers "LSP server started successfully" and registers the
  // root itself. start_lsp alone still answers nothing until a document is
  // opened, so the same primer open and index poll the command branch runs
  // warm it here; the list below then answers and finds the root.
  const folders = async (): Promise<unknown> => {
    try {
      return await link.call('list_workspace_folders', {})
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('LSP client not initialized')) throw error
      await link.call('start_lsp', { root_dir: root })
      await prime()
      return await link.call('list_workspace_folders', {})
    }
  }
  const listed = recordOf(await folders())
  const known = Array.isArray(listed?.['workspace_folders']) ? (listed['workspace_folders'] as unknown[]) : []
  const there = known.some((folder) => {
    const uri = recordOf(folder)?.['uri']
    return typeof uri === 'string' && canonical(pathOfUri(uri)) === canonical(root)
  })
  if (!there) await link.call('add_workspace_folder', { path: root })
}

// ---------------------------------------------------------------------------
// The languages a source serves (decision 36)
// ---------------------------------------------------------------------------

/** How a source names a language krudo reads, by the ids agent-lsp and codebase-memory use. */
const languageOfId: Readonly<Record<string, Language>> = {
  go: 'go',
  golang: 'go',
  typescript: 'ts',
  ts: 'ts',
  javascript: 'js',
  js: 'js',
  jsx: 'js',
  python: 'python',
  py: 'python',
  java: 'java',
  kotlin: 'kotlin',
  kt: 'kotlin'
}

const languageNamed = (name: unknown): Language | undefined =>
  typeof name === 'string' ? languageOfId[name.toLowerCase()] : undefined

/**
 * The languages a source serves for the krudo root, when it says: agent-lsp
 * by the language servers it finds for the tree (`detect_lsp_servers`),
 * codebase-memory by the languages it indexed. Undefined when it could not
 * say; the caller then takes it to serve every language of the tree, since
 * the repository configured it for its own code.
 */
export const languagesServed = async (
  configured: ConfiguredSource,
  link: SourceLink,
  root: string
): Promise<ReadonlyArray<Language> | undefined> => {
  try {
    if (configured.kind === 'agentLsp') {
      const detected = recordOf(await link.call('detect_lsp_servers', { workspace_dir: root }))
      const servers = Array.isArray(detected?.['installed_servers']) ? (detected['installed_servers'] as unknown[]) : []
      return [
        ...new Set(
          servers.map((server) => languageNamed(recordOf(server)?.['language'])).filter((l) => l !== undefined)
        )
      ]
    }
    // Asked in JSON, as everything is asked of the graph: its tree format is not JSON.
    const architecture = recordOf(
      await link.call('get_architecture', { project: root, aspects: ['languages'], format: 'json' })
    )
    const languages = recordOf(architecture?.['languages'])
    const rows = Array.isArray(languages?.['rows']) ? (languages['rows'] as unknown[]) : []
    return [
      ...new Set(
        rows.map((row) => languageNamed(Array.isArray(row) ? row[0] : undefined)).filter((l) => l !== undefined)
      )
    ]
  } catch {
    return undefined
  }
}
