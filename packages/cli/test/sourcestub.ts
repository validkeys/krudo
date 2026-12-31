import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'

// ---------------------------------------------------------------------------
// The stub sources of the tests (decision 41): raw JSON-RPC servers answering from a file of canned tool
// results, in the shapes the agent-lsp tool reference and codebase-memory 0.12.1 document.
// ---------------------------------------------------------------------------

export const fixtures = join(import.meta.dirname, 'fixtures', 'sources')

const dirs: Array<string> = []
export const rmdirs = (): void => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export const scratch = (prefix = 'krudo-sources-'): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

export const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** One canned tool result: a plain text, a JSON result, an error, a slow answer, or a process that exits. */
export interface Canned {
  readonly result?: unknown
  readonly text?: string
  /** Several text parts in one answer — the JSON payload first, hint texts after — as the real agent-lsp sends them; rendered with no `structuredContent`. */
  readonly parts?: ReadonlyArray<string>
  readonly structured?: boolean
  readonly isError?: boolean
  readonly sleepMs?: number
  readonly exit?: boolean
  readonly code?: number
  /** Answer with the paths the call asked about, each `metadata_match` but the ones in `notFresh`. */
  readonly echoPaths?: boolean
  readonly notFresh?: Readonly<Record<string, string>>
  /** False: answer a graph tool with its text as it is, whatever the format asked for. */
  readonly treeFormat?: boolean
}

/** The canned results of one stub: the tool name to what it answers. */
export type Answers = Readonly<Record<string, Canned>>

/** Writes canned answers, plus whatever else the stub should read from its file, and gives its path. */
export const answersFileWith = (answers: Answers, extra: Record<string, unknown>, dir: string = scratch()): string => {
  const file = join(dir, 'answers.json')
  writeFileSync(file, JSON.stringify({ tools: answers, ...extra }))
  return file
}

/** Writes canned answers to a file and gives its path. */
export const answersFile = (answers: Answers, dir: string = scratch()): string => answersFileWith(answers, {}, dir)

/** Writes canned answers the stub answers 401 to, unless a request carries this bearer token. */
export const bearerFile = (answers: Answers, token: string, dir: string = scratch()): string =>
  answersFileWith(answers, { requireBearer: token }, dir)

/** The command that runs the stdio stub with these answers. */
export const stdioCommand = (
  name: string,
  file: string
): { readonly command: string; readonly args: ReadonlyArray<string> } => ({
  command: process.execPath,
  args: [join(fixtures, 'stdio.mjs'), name, file]
})

/** Starts the Streamable HTTP stub with these answers and gives its url. Stop it with the returned function. */
export const startHttpStub = async (
  name: string,
  file: string
): Promise<{ url: string; stop: () => Promise<void>; child: ChildProcess }> => {
  const child = spawn(process.execPath, [join(fixtures, 'http.mjs'), name, file], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const [port] = (await once(child.stdout, 'data')).toString().trim().split('\n')
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    child,
    stop: async () => {
      child.kill()
      await once(child, 'exit')
    }
  }
}

/** Every tool call the stub answered, in order. */
export const callsOf = (file: string): ReadonlyArray<{ name: string; arguments: Record<string, unknown> }> => {
  const log = `${file}.calls.jsonl`
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { name: string; arguments: Record<string, unknown> })
}

/** Every Authorization header the http stub saw on a POST, in order. */
export const headersOf = (file: string): ReadonlyArray<{ authorization: string }> => {
  const log = `${file}.headers.jsonl`
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { authorization: string })
}

/** What the stdio stub saw when it started: its working directory and the output format krudo asked for. */
export const stubSaw = (file: string): { cwd: string; format: string | null } =>
  JSON.parse(readFileSync(`${file}.env.json`, 'utf8')) as { cwd: string; format: string | null }

/** Whether a process is still running. */
export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * How many stub processes are running with this answers file, counted from the
 * process table: the pid file only holds the last process that started, so
 * telling one live process from two needs the table.
 */
export const processesOf = (file: string): number => {
  const table = execFileSync('ps', ['-axww', '-o', 'command'], { encoding: 'utf8' })
  const runner = join(fixtures, 'stdio.mjs')
  return table.split('\n').filter((line) => line.includes(runner) && line.includes(file)).length
}

/** Waits until `ready` holds, for at most `ms`. */
export const until = async (ready: () => boolean, ms = 5_000): Promise<void> => {
  const end = Date.now() + ms
  while (!ready()) {
    if (Date.now() > end) throw new Error('gave up waiting')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// ---------------------------------------------------------------------------
// Canned answers for a TypeScript fixture: `total` in src/app/cart.ts, called from checkout.ts and
// render.tsx; `Store` in src/app/store.ts, implemented by memory-store.ts.
// ---------------------------------------------------------------------------

const range = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => ({
  start: { line: startLine, character: startCharacter },
  end: { line: endLine, character: endCharacter }
})

/** What agent-lsp 0.30.3 answered for the fixture, as recorded from the real server on 2026-12-30 (`agentlsp-recorded.json`; `find_callers` ranges are LSP 0-based). */
export const agentLspAnswers = (overrides: Answers = {}): Answers => ({
  start_lsp: { text: 'LSP server started successfully' },
  open_document: { text: 'Document opened: $ROOT/src/app/cart.ts' },
  // The real answer names the folder with its full path, not a basename.
  list_workspace_folders: { result: { workspace_folders: [{ uri: 'file://$ROOT/src', name: '$ROOT/src' }] } },
  add_workspace_folder: { result: { added: '$ROOT', workspace_folders: [{ uri: 'file://$ROOT', name: 'root' }] } },
  detect_lsp_servers: {
    result: {
      workspace_dir: '$ROOT',
      workspace_languages: ['typescript'],
      installed_servers: [
        {
          language: 'typescript',
          server: 'typescript-language-server',
          path: '/usr/local/bin/typescript-language-server',
          config_entry: 'typescript:typescript-language-server,--stdio'
        }
      ],
      suggested_config: ['typescript:typescript-language-server,--stdio'],
      not_installed: []
    }
  },
  // The real answer carries the declaration start (column 1 of the declaration line) and a hint
  // part after the payload; the adapter's ontoName() moves the column onto the name, as in the real flow.
  go_to_symbol: {
    parts: [
      '[{"file":"$ROOT/src/app/cart.ts","line":3,"column":1,"end_line":3,"end_column":75}]',
      'Next step: Use inspect_symbol for type info, or find_references for all usages.'
    ]
  },
  find_callers: {
    result: {
      items: [
        {
          name: 'total',
          kind: 12,
          detail: '',
          uri: 'file://$ROOT/src/app/cart.ts',
          range: range(2, 13, 4, 1),
          selectionRange: range(2, 13, 2, 18)
        }
      ],
      incoming: [
        {
          from: {
            name: 'checkout',
            kind: 12,
            uri: 'file://$ROOT/src/app/checkout.ts',
            range: range(0, 0, 12, 1),
            selectionRange: range(0, 13, 0, 21)
          },
          fromRanges: [range(6, 10, 6, 15)]
        },
        {
          from: {
            name: 'render',
            kind: 12,
            uri: 'file://$ROOT/src/app/render.tsx',
            range: range(1, 0, 30, 1),
            selectionRange: range(1, 13, 1, 19)
          },
          fromRanges: [range(11, 4, 11, 9), range(20, 4, 20, 9)]
        }
      ]
    }
  },
  find_references: {
    result: [
      { file: '$ROOT/src/app/checkout.ts', line: 7, column: 11, end_line: 7, end_column: 16 },
      { file: '$ROOT/src/app/render.tsx', line: 12, column: 5, end_line: 12, end_column: 10 }
    ]
  },
  go_to_implementation: {
    result: [{ file: '$ROOT/src/app/memory-store.ts', line: 7, column: 14, end_line: 30, end_column: 2 }]
  },
  find_symbol: {
    // The real answer carries hint parts after the payload; payloadOf reads the first part alone.
    parts: [
      '[{"name":"total","kind":12,"location":{"uri":"file://$ROOT/src/app/cart.ts","range":{"start":{"line":2,"character":13},"end":{"line":4,"character":1}}}},{"name":"Order","kind":5,"location":{"uri":"file://$ROOT/src/app/order.ts","range":{"start":{"line":3,"character":0},"end":{"line":20,"character":1}}}}]',
      'Next step: Use inspect_symbol on a symbol for type details.',
      'indexed=true'
    ]
  },
  ...overrides
})

/** What codebase-memory 0.12.1 answers for the fixture (`--format json`). */
export const codebaseMemoryAnswers = (overrides: Answers = {}): Answers => ({
  index_repository: { result: { project: 'stub', status: 'indexed', nodes: 40, edges: 80 } },
  search_graph: {
    result: {
      qn_rule: 'qn = qn_prefix == "" ? name : qn_prefix + "." + name',
      cols: ['name', 'label', 'lines', 'in', 'out'],
      groups: [{ qn_prefix: 'stub.src.app', file: 'src/app/cart.ts', rows: [['total', 'Function', '3-3', 2, 0]] }],
      total: 1,
      returned: 1,
      count: 1,
      has_more: false,
      truncated: false
    }
  },
  trace_path: {
    result: {
      function: 'stub.src.app.total',
      direction: 'inbound',
      callers_total: 2,
      callers_total_relation: 'eq',
      callers: {
        qn_rule: 'qn = qn_prefix == "" ? name : qn_prefix + "." + name',
        cols: ['name', 'hop'],
        groups: [
          { qn_prefix: 'stub.src.app', file: 'src/app/checkout.ts', rows: [['checkout', 1]] },
          { qn_prefix: 'stub.src.app', file: 'src/app/render.tsx', rows: [['render', 1]] }
        ]
      }
    }
  },
  query_graph: {
    result: {
      columns: ['name', 'file', 'line', 'label'],
      rows: [['MemoryStore', 'src/app/memory-store.ts', '7', 'Struct']],
      returned: 1,
      total: 1,
      total_relation: 'eq',
      has_more: false,
      truncated: false
    }
  },
  check_index_coverage: { echoPaths: true },
  get_architecture: {
    result: {
      project: 'stub',
      total_nodes: 40,
      total_edges: 80,
      languages: { cols: ['language', 'files'], rows: [['TypeScript', 5]] }
    }
  },
  ...overrides
})
