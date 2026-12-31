import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type SourceLink } from './sources.js'
import { languageOf } from './syntax.js'

// ---------------------------------------------------------------------------
// What each source is asked, and how its answer becomes rows (F10, F13)
// ---------------------------------------------------------------------------

/** One place a source named: under the krudo root when it is there, 1-based. */
export interface Located {
  readonly path: string
  readonly line: number
  /** The column when the source gives one. */
  readonly column?: number | undefined
}

/** One caller of a symbol: a call site, or a reference when the server has no call hierarchy for the item (decision 35). */
export interface Caller {
  readonly path: string
  readonly line: number
  readonly column?: number | undefined
  /** The caller's own name; empty for a reference. */
  readonly name: string
  readonly kind: 'call' | 'reference'
}

/** One type that implements an interface. */
export interface Implementation {
  readonly path: string
  readonly line: number
  readonly column?: number | undefined
  readonly name: string
}

/** One symbol a source found by name. */
export interface SymbolHit {
  readonly name: string
  /** The kind of symbol as a word: function, method, class, interface, struct... */
  readonly kind: string
  readonly path: string
  readonly line: number
  readonly column?: number | undefined
}

/** A file a source says is not as it read it (decision 31). */
export interface StaleFile {
  readonly path: string
  readonly freshness: string
}

/** What one source answered to one question. */
export type Answer<T> =
  | {
      readonly ok: true
      /** Whether the source knows the symbol the question named; true for a search with hits. */
      readonly found: boolean
      /** Where the symbol is; undefined when the source found none or the question names no symbol. */
      readonly target: Located | undefined
      readonly rows: ReadonlyArray<T>
      readonly stale: ReadonlyArray<StaleFile>
    }
  | { readonly ok: false; readonly reason: string }

/** One source, asked the three questions the evidence verbs ask. */
export interface SourceAdapter {
  readonly callers: (symbol: string) => Promise<Answer<Caller>>
  readonly implementations: (symbol: string) => Promise<Answer<Implementation>>
  readonly search: (query: string) => Promise<Answer<SymbolHit>>
}

// ---------------------------------------------------------------------------
// Reading an answer
// ---------------------------------------------------------------------------

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const recordsOf = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.map(recordOf).filter((r): r is Record<string, unknown> => r !== undefined) : []

/** Arrays of arrays: the rows of a grouped answer. */
const rowsOf = (value: unknown): ReadonlyArray<ReadonlyArray<unknown>> =>
  Array.isArray(value) ? value.map((row) => (Array.isArray(row) ? row : [])) : []

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const num = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : typeof value === 'string' && value !== '' ? Number(value) : undefined

const firstLine = (lines: unknown): number | undefined => num(text(lines)?.split('-')[0])

/** A source's file, under the krudo root when it is there; a `file://` URI read as a path. */
const pathUnder = (file: string, root: string): string => {
  const absolute = file.startsWith('file://') ? fileURLToPath(file) : file
  const rel = relative(root, absolute).split(sep).join('/')
  return isAbsolute(rel) || rel === '..' || rel.startsWith('../') ? absolute : rel
}

/** The absolute file of a row or a location: joined to the root when it is under it. */
const absoluteOf = (path: string, root: string): string => (isAbsolute(path) ? path : join(root, path))

/** A line of a file in the working tree, 1-based; undefined when it cannot be read. */
const lineOf = (path: string, line: number, root: string): string | undefined => {
  try {
    return readFileSync(absoluteOf(path, root), 'utf8').split('\n')[line - 1]
  } catch {
    return undefined
  }
}

/** The last part of a dotted path: `Order.total` names `total`. */
const leafOf = (symbol: string): string => symbol.split('.').pop() ?? symbol

/**
 * Moves a location's column onto the name it should point at. A source may
 * point at the start of the declaration's line; a language server answers
 * `implementation` and `references` only from the name itself.
 */
const ontoName = (located: Located, name: string, root: string): Located => {
  const line = lineOf(located.path, located.line, root)
  const at = line?.indexOf(name) ?? -1
  return at === -1 ? located : { ...located, column: at + 1 }
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/

/** The word at a position in a file, else the first word of its line. */
const identifierAt = (located: Located, root: string): string => {
  const line = lineOf(located.path, located.line, root) ?? ''
  const column = located.column === undefined ? 0 : located.column - 1
  return (IDENTIFIER.exec(line.slice(column)) ?? IDENTIFIER.exec(line))?.[0] ?? ''
}

/** A source that did not answer is an answer that says so, with its reason. */
const attempted = async <T>(asked: Promise<T>): Promise<T | { ok: false; reason: string }> => {
  try {
    return await asked
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Why codebase-memory would answer in a form krudo cannot read: krudo asked for JSON and it answered in its tree format instead. */
const GRAPH_JSON = 'krudo asked for JSON (format: json) and the graph answered in another format.'

/**
 * What a tool answered where krudo expects JSON. A plain-text answer there is
 * not an empty answer: it is a source answering in a form krudo cannot read,
 * which is a failure that says how to get JSON.
 */
const jsonOf = (answer: unknown, tool: string, hint: string): unknown => {
  if (typeof answer === 'string') {
    throw new Error(`${tool} answered in a form krudo cannot read (not JSON): ${answer.slice(0, 200).trim()}. ${hint}`)
  }
  return answer
}

/** The prefix agent-lsp uses when a symbol genuinely does not exist in the workspace. */
const AGENT_LSP_NO_SYMBOLS_PREFIX = 'no symbols found for symbol_path:'

// ---------------------------------------------------------------------------
// agent-lsp: real language servers
// ---------------------------------------------------------------------------

/** LSP `SymbolKind` numbers as words (LSP 3.16.1). */
const kinds: Readonly<Record<number, string>> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'object',
  19: 'key',
  20: 'null',
  21: 'enum member',
  22: 'struct',
  23: 'event',
  24: 'operator',
  25: 'type parameter'
}

const notFound = <T>(): Answer<T> => ({ ok: true, found: false, target: undefined, rows: [], stale: [] })

/**
 * agent-lsp answers. `go_to_symbol` finds a symbol by name or dotted path;
 * `find_callers` reads the call hierarchy (`incoming`, in LSP's 0-based
 * lines); when the server has no call hierarchy for the item, or none at
 * all, `find_references` answers and its rows say they are references.
 *
 * Observed 2026-12-30, agent-lsp 0.30.3: the tools take 1-BASED positions
 * (a 0 line is refused: "line must be >= 1, got 0") and answer LSP 0-based
 * rows in `incoming`/`fromRanges` and in `find_symbol` ranges, which the
 * adapter maps +1.
 *
 * @param krudoStarted - true when krudo launched the server (command source);
 *   false when krudo connects to one the user started (url source). The hint
 *   for an unreadable non-JSON answer only mentions AGENT_LSP_OUTPUT_FORMAT
 *   when krudo did not start the server, because krudo always passes that env
 *   var when it starts one itself.
 */
export const agentLspAdapter = (link: SourceLink, root: string, krudoStarted = true): SourceAdapter => {
  /** The hint for a non-JSON answer that is not a known agent-lsp message. */
  const unreadableHint = krudoStarted
    ? 'the server answered in a form krudo cannot read; this is unexpected when krudo starts it.'
    : 'A server krudo did not start must run with AGENT_LSP_OUTPUT_FORMAT=json, or its answers are not JSON.'

  /**
   * Interprets a plain-text `go_to_symbol` answer. agent-lsp returns plain
   * text in two known cases:
   *   (a) the symbol genuinely does not exist — clean not-found
   *   (b) the workspace is still indexing — retry with backoff
   * Any other plain-text answer is an unreadable format error.
   */
  const goToSymbolStringAnswer = (answer: string): 'not-found' | 'retry' => {
    if (answer.startsWith(AGENT_LSP_NO_SYMBOLS_PREFIX)) return 'not-found'
    // Any plain-text that is not the known "no symbols" prefix is treated as a
    // not-ready indexing signal, so future agent-lsp variants that phrase
    // "still indexing" differently are also retried, as the original logic intended.
    return 'retry'
  }

  const locate = async (symbol: string): Promise<Located | undefined> => {
    // typescript-language-server indexes asynchronously after the first document
    // is opened: go_to_symbol returns a plain-text string while the project is
    // loading and a JSON array once it is ready. agent-lsp also returns a known
    // plain-text string when the symbol does not exist in the workspace —
    // observed verbatim 2026-12-30, agent-lsp 0.30.3: "no symbols found for
    // symbol_path: ...", matching AGENT_LSP_NO_SYMBOLS_PREFIX — a clean
    // not-found, not an error; any other plain-text string means indexing is
    // in progress.
    let raw: unknown
    for (let wait = 200; wait <= 4000; wait *= 2) {
      raw = await link.call('go_to_symbol', { symbol_path: symbol, workspace_root: root })
      if (typeof raw !== 'string') break
      if (goToSymbolStringAnswer(raw) === 'not-found') return undefined
      // workspace still indexing — wait and try again
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
    // After retries the answer should be JSON. If it is still a string, check
    // once more for the "no symbols" case before raising an error.
    if (typeof raw === 'string') {
      if (goToSymbolStringAnswer(raw) === 'not-found') return undefined
      throw new Error(
        `go_to_symbol answered in a form krudo cannot read (not JSON): ${raw.slice(0, 200).trim()}. ${unreadableHint}`
      )
    }
    const found = recordsOf(jsonOf(raw, 'go_to_symbol', unreadableHint))
    const first = found[0]
    const file = text(first?.['file'])
    const line = num(first?.['line'])
    if (first === undefined || file === undefined || line === undefined) return undefined
    const column = num(first['column'])
    return ontoName(
      { path: pathUnder(file, root), line, ...(column !== undefined ? { column } : {}) },
      leafOf(symbol),
      root
    )
  }

  const position = (target: Located): { file_path: string; line: number; column: number } => ({
    file_path: absoluteOf(target.path, root),
    line: target.line,
    column: target.column ?? 1
  })

  const callers = async (symbol: string): Promise<Answer<Caller>> => {
    const target = await locate(symbol)
    if (target === undefined) return notFound()
    const at = position(target)
    // The exact missing-provider error string was never observed (2026-12-30,
    // agent-lsp 0.30.3: neither installed server — typescript-language-server,
    // clangd — lacks callHierarchyProvider), so the regex below stays as
    // documented and is covered by the stub test, not by a live observation.
    const hierarchy = await link
      .call('find_callers', { ...at, direction: 'incoming' })
      .catch((error: unknown) =>
        error instanceof Error && /callHierarchyProvider/.test(error.message) ? null : Promise.reject(error)
      )
    if (hierarchy !== null && typeof hierarchy !== 'string') {
      const incoming = recordsOf(recordOf(hierarchy)?.['incoming'])
      const rows = incoming.flatMap((item) => {
        const from = recordOf(item['from'])
        const ranges = recordsOf(item['fromRanges'])
        const sites = ranges.length > 0 ? ranges : recordsOf(from?.['range']).slice(0, 1)
        const uri = text(from?.['uri'])
        return sites.map((site) => {
          const start = recordOf(site['start'])
          const line = num(start?.['line'])
          const column = num(start?.['character'])
          return {
            path: uri === undefined ? target.path : pathUnder(uri, root),
            line: (line ?? 0) + 1,
            ...(column !== undefined ? { column: column + 1 } : {}),
            name: text(from?.['name']) ?? '',
            kind: 'call' as const
          }
        })
      })
      return { ok: true, found: true, target, rows, stale: [] }
    }
    const references = await link.call('find_references', { ...at, include_declaration: false })
    const rows = recordsOf(references).flatMap((reference) => {
      const file = text(reference['file'])
      const line = num(reference['line'])
      if (file === undefined || line === undefined) return []
      const column = num(reference['column'])
      return [
        {
          path: pathUnder(file, root),
          line,
          ...(column !== undefined ? { column } : {}),
          name: '',
          kind: 'reference' as const
        }
      ]
    })
    return { ok: true, found: true, target, rows, stale: [] }
  }

  const implementations = async (symbol: string): Promise<Answer<Implementation>> => {
    const target = await locate(symbol)
    if (target === undefined) return notFound()
    const found = recordsOf(
      jsonOf(await link.call('go_to_implementation', position(target)), 'go_to_implementation', unreadableHint)
    )
    const rows = found.flatMap((item) => {
      const path = text(item['file'])
      const line = num(item['line'])
      if (path === undefined || line === undefined) return []
      const column = num(item['column'])
      const located = { path: pathUnder(path, root), line, ...(column !== undefined ? { column } : {}) }
      return [{ ...located, name: identifierAt(located, root) }]
    })
    const resolved = rows[0]
    return {
      ok: true,
      found: true,
      target:
        resolved !== undefined
          ? {
              path: resolved.path,
              line: resolved.line,
              ...(resolved.column !== undefined ? { column: resolved.column } : {})
            }
          : target,
      rows,
      stale: []
    }
  }

  const search = async (query: string): Promise<Answer<SymbolHit>> => {
    const found = jsonOf(await link.call('find_symbol', { query }), 'find_symbol', unreadableHint)
    const list = Array.isArray(found) ? found : recordsOf(recordOf(found)?.['symbols'])
    const rows = list.flatMap((item) => {
      const name = text(item['name'])
      const location = recordOf(item['location'])
      const uri = text(location?.['uri'])
      const start = recordOf(recordOf(location?.['range'])?.['start'])
      const line = num(start?.['line'])
      if (name === undefined || uri === undefined || line === undefined) return []
      const column = num(start?.['character'])
      const kind = num(item['kind'])
      return [
        {
          name,
          kind: kind === undefined ? 'symbol' : (kinds[kind] ?? 'symbol'),
          path: pathUnder(uri, root),
          line: line + 1,
          ...(column !== undefined ? { column: column + 1 } : {})
        }
      ]
    })
    return { ok: true, found: rows.length > 0, target: undefined, rows, stale: [] }
  }

  return {
    callers: (symbol) => attempted(callers(symbol)),
    implementations: (symbol) => attempted(implementations(symbol)),
    search: (query) => attempted(search(query))
  }
}

// ---------------------------------------------------------------------------
// codebase-memory: an approximated graph
// ---------------------------------------------------------------------------

/** The rows of a tabular answer, by column name: `{ columns, rows }` (a query) or `{ cols, rows }` (a search) becomes records. */
const tableOf = (answer: unknown): ReadonlyArray<Record<string, unknown>> => {
  const table = recordOf(answer)
  const columns = table?.['columns'] ?? table?.['cols']
  const rows = table?.['rows']
  if (!Array.isArray(columns) || !Array.isArray(rows)) return []
  return rows.map(
    (row) =>
      Object.fromEntries(
        columns.map((column, at) => [String(column), Array.isArray(row) ? row[at] : undefined])
      ) as Record<string, unknown>
  )
}

/** A literal that cannot end the string it is in. */
const literal = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

/**
 * codebase-memory answers, with `krudo root` itself as the project. A symbol
 * is found by its exact name (`search_graph`, narrowed by its container when
 * a dotted path is given); callers and implementations are one Cypher query
 * each, whose rows carry the caller's declaration line; `check_index_coverage`
 * says whether every file of the answer is still as the graph indexed it.
 */
export const codebaseMemoryAdapter = (link: SourceLink, root: string): SourceAdapter => {
  const project = root

  /** One tool call, in JSON: the graph's tree format is for people, not for krudo. */
  const ask = async (tool: string, args: Record<string, unknown>): Promise<unknown> =>
    jsonOf(await link.call(tool, { project, ...args, format: 'json' }), tool, GRAPH_JSON)

  /** The qualified names of the symbols a name matches, and where the first is. */
  const locate = async (symbol: string): Promise<{ qns: ReadonlyArray<string>; target: Located } | undefined> => {
    const leaf = leafOf(symbol)
    const container = symbol.includes('.') ? `(^|\\.)${escaped(symbol)}$` : undefined
    const found = recordOf(
      await ask('search_graph', {
        name_pattern: `^${escaped(leaf)}$`,
        ...(container !== undefined ? { qn_pattern: container } : {}),
        limit: 20
      })
    )
    const hits = recordsOf(found?.['groups']).flatMap((group) =>
      rowsOf(group['rows']).map((row) => ({
        qn: `${text(group['qn_prefix']) ?? ''}.${text(row[0]) ?? ''}`.replace(/^\./, ''),
        file: text(group['file']),
        line: firstLine(row[2])
      }))
    )
    // A symbol lives in code: the graph also holds the sections of markdown (a design's own text), which
    // are passed over for a file krudo reads as source.
    const placed = hits.find((hit) => hit.file !== undefined && languageOf(hit.file) !== undefined) ?? hits[0]
    if (placed === undefined || placed.file === undefined || placed.line === undefined) return undefined
    return { qns: hits.map((hit) => hit.qn), target: { path: placed.file, line: placed.line } }
  }

  /** Asks whether each file of an answer is still as the graph indexed it. */
  const coverageOf = async (files: ReadonlyArray<string>): Promise<ReadonlyArray<StaleFile>> => {
    const stale: Array<StaleFile> = []
    for (let at = 0; at < files.length; at += 128) {
      const paths = files.slice(at, at + 128)
      for (let offset = 0; ; offset += 128) {
        const answer = recordOf(
          await ask('check_index_coverage', {
            paths,
            path_limit: 128,
            ...(offset > 0 ? { path_offset: offset } : {})
          })
        )
        for (const path of recordsOf(answer?.['paths'])) {
          if (path['freshness'] !== 'metadata_match')
            stale.push({ path: String(path['path']), freshness: String(path['freshness'] ?? 'unknown') })
        }
        if (answer?.['path_has_more'] !== true) break
      }
    }
    return stale
  }

  /** Files, each once, in order. */
  const filesOf = (files: ReadonlyArray<string | undefined>): ReadonlyArray<string> => [
    ...new Set(files.filter((file): file is string => file !== undefined))
  ]

  /** The rows of one Cypher question: callers of a symbol, or what implements it. */
  const asked = async (
    edge: 'CALLS|CALL_REFERENCE' | 'IMPLEMENTS',
    qn: string
  ): Promise<ReadonlyArray<Record<string, unknown>>> => {
    const answer = await ask('query_graph', {
      query: `MATCH (a)-[:${edge}]->(b) WHERE b.qualified_name = ${literal(qn)} RETURN a.name AS name, a.file_path AS file, a.start_line AS line ORDER BY file, line LIMIT 200`
    })
    return tableOf(answer)
  }

  const callers = async (symbol: string): Promise<Answer<Caller>> => {
    const found = await locate(symbol)
    if (found === undefined) return notFound()
    // One query per symbol of that name: a name the tree shares is asked everywhere it is.
    const rows: Array<Caller> = []
    for (const qn of found.qns) {
      for (const row of await asked('CALLS|CALL_REFERENCE', qn)) {
        const file = text(row['file'])
        const line = num(row['line'])
        if (file === undefined || line === undefined) continue
        rows.push({ path: file, line, name: text(row['name']) ?? '', kind: 'call' })
      }
    }
    return {
      ok: true,
      found: true,
      target: found.target,
      rows,
      stale: await coverageOf(filesOf([...rows.map((row) => row.path), found.target.path]))
    }
  }

  const implementations = async (symbol: string): Promise<Answer<Implementation>> => {
    const found = await locate(symbol)
    if (found === undefined) return notFound()
    const rows: Array<Implementation> = []
    for (const qn of found.qns) {
      for (const row of await asked('IMPLEMENTS', qn)) {
        const file = text(row['file'])
        const line = num(row['line'])
        const name = text(row['name'])
        if (file === undefined || line === undefined || name === undefined) continue
        rows.push({ path: file, line, name })
      }
    }
    return {
      ok: true,
      found: true,
      target: found.target,
      rows,
      stale: await coverageOf(filesOf([found.target.path, ...rows.map((row) => row.path)]))
    }
  }

  const search = async (query: string): Promise<Answer<SymbolHit>> => {
    const answer = await ask('search_graph', { query, limit: 20 })
    const rows = tableOf(answer).flatMap((row) => {
      const qn = text(row['qn'])
      const file = text(row['file'])
      const line = firstLine(row['lines'])
      // A row with no file, a route, is not a place krudo can show.
      if (qn === undefined || file === undefined || file === '' || line === undefined) return []
      return [{ name: leafOf(qn), kind: (text(row['label']) ?? 'symbol').toLowerCase(), path: file, line }]
    })
    return {
      ok: true,
      found: rows.length > 0,
      target: undefined,
      rows,
      stale: await coverageOf(filesOf(rows.map((row) => row.path)))
    }
  }

  return {
    callers: (symbol) => attempted(callers(symbol)),
    implementations: (symbol) => attempted(implementations(symbol)),
    search: (query) => attempted(search(query))
  }
}
