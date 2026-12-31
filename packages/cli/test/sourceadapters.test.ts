import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentLspAdapter, codebaseMemoryAdapter } from '../src/sourceadapters.js'
import { languagesServed, openSource, pointAt, type SourceLink } from '../src/sources.js'
import {
  agentLspAnswers,
  alive,
  answersFile,
  callsOf,
  codebaseMemoryAnswers,
  rmdirs,
  scratch,
  startHttpStub,
  stdioCommand,
  write
} from './sourcestub.js'

// ---------------------------------------------------------------------------
// A TypeScript fixture the canned answers describe: `total` in cart.ts:3, called from checkout.ts:7 and
// render.tsx:12; `Store` in store.ts, implemented by memory-store.ts:7.
// ---------------------------------------------------------------------------

afterEach(() => rmdirs())

const fixture = (): string => {
  const root = scratch()
  write(
    root,
    'src/app/cart.ts',
    '// The sum of a cart.\n\nexport const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n'
  )
  write(
    root,
    'src/app/checkout.ts',
    "import { total } from './cart.js'\n\nexport function checkout(cart: string[]) {\n  return total(cart) + 1\n}\n"
  )
  write(
    root,
    'src/app/render.tsx',
    "import { total } from './cart.js'\n\nexport function render(cart: string[]) {\n  const sum = total(cart)\n  return <p>{sum}</p>\n}\n"
  )
  write(root, 'src/app/order.ts', 'export interface Order {\n  id: string\n}\n')
  write(root, 'src/app/store.ts', 'export interface Store {\n  get(): string[]\n}\n')
  write(
    root,
    'src/app/memory-store.ts',
    "import { Store } from './store.js'\n\nconst empty: string[] = []\n\n// Keeps the whole cart in memory.\n\nexport class MemoryStore implements Store {\n  get(): string[] {\n    return empty\n  }\n}\n"
  )
  return root
}

interface Opened {
  readonly root: string
  readonly file: string
  readonly link: SourceLink
}

/** Opens the stdio stub as the given source, with these answers. Close it with `close`. */
const openStub = async (
  kind: 'agentLsp' | 'codebaseMemory',
  answers: ReturnType<typeof agentLspAnswers>
): Promise<Opened & { close: () => Promise<void> }> => {
  const root = fixture()
  const file = answersFile(answers)
  const link = await openSource(
    { kind, source: stdioCommand(kind === 'agentLsp' ? 'agent-lsp' : 'codebase-memory', file) },
    root
  )
  return { root, file, link, close: () => link.close() }
}

const pidOf = (file: string): number => Number(readFileSync(`${file}.pid`, 'utf8'))

describe('a source is pointed at the krudo root (decision 32)', () => {
  it('agent-lsp that krudo starts is told the root with start_lsp, then opens a source file to prime the project', async () => {
    const { root, file, link, close } = await openStub('agentLsp', agentLspAnswers())
    try {
      await pointAt({ kind: 'agentLsp', source: stdioCommand('agent-lsp', file) }, link, root)
      expect(callsOf(file)[0]).toEqual({ name: 'start_lsp', arguments: { root_dir: root } })
      expect(callsOf(file)[1]).toMatchObject({
        name: 'open_document',
        arguments: { file_path: expect.stringContaining(root) }
      })
    } finally {
      await close()
    }
  })

  it('agent-lsp that krudo expects running keeps its workspace: the root is added only when it is not there', async () => {
    const root = fixture()
    const there = answersFile(
      agentLspAnswers({
        list_workspace_folders: { result: { workspace_folders: [{ uri: `file://${root}`, name: 'root' }] } }
      })
    )
    const stub = await startHttpStub('agent-lsp', there)
    try {
      const configured = { kind: 'agentLsp' as const, source: { url: stub.url } }
      const link = await openSource(configured, root)
      await pointAt(configured, link, root)
      expect(callsOf(there).map((call) => call.name)).toEqual(['list_workspace_folders'])
      await link.close()
    } finally {
      await stub.stop()
    }

    // Another root in its workspace: krudo's is added, and never with start_lsp, which would shut the server down.
    const elsewhere = fixture()
    const absent = answersFile(agentLspAnswers())
    const stub2 = await startHttpStub('agent-lsp', absent)
    try {
      const configured = { kind: 'agentLsp' as const, source: { url: stub2.url } }
      const link = await openSource(configured, elsewhere)
      await pointAt(configured, link, elsewhere)
      expect(callsOf(absent)).toEqual([
        { name: 'list_workspace_folders', arguments: {} },
        { name: 'add_workspace_folder', arguments: { path: elsewhere } }
      ])
      await link.close()
      expect(stub2.child.exitCode).toBeNull()
    } finally {
      await stub2.stop()
    }
  })

  it('indexing a tree may take minutes: that one call is given ten minutes, when a question still has its own timeout', async () => {
    const root = fixture()
    const file = answersFile(
      codebaseMemoryAnswers({
        index_repository: { sleepMs: 1_200, result: { project: 'stub', status: 'indexed' } },
        search_graph: { sleepMs: 1_200, result: {} }
      })
    )
    const link = await openSource({ kind: 'codebaseMemory', source: stdioCommand('codebase-memory', file) }, root, {
      timeoutMs: 400
    })
    try {
      await pointAt({ kind: 'codebaseMemory', source: stdioCommand('codebase-memory', file) }, link, root)
      expect(callsOf(file).map((call) => call.name)).toEqual(['index_repository'])
      await expect(link.call('search_graph', { format: 'json' })).rejects.toMatchObject({
        message: expect.stringContaining('timed out')
      })
    } finally {
      await link.close()
    }
  })

  it('codebase-memory is given the root to index, and the call waits for the index', async () => {
    const { root, file, link, close } = await openStub('codebaseMemory', codebaseMemoryAnswers())
    try {
      await pointAt({ kind: 'codebaseMemory', source: stdioCommand('codebase-memory', file) }, link, root)
      expect(callsOf(file)).toEqual([{ name: 'index_repository', arguments: { repo_path: root } }])
    } finally {
      await close()
    }
  })

  it('a source that says which languages it serves for the tree is heard; one that cannot say is not asked twice', async () => {
    const lsp = await openStub('agentLsp', agentLspAnswers())
    try {
      expect(
        await languagesServed({ kind: 'agentLsp', source: stdioCommand('agent-lsp', lsp.file) }, lsp.link, lsp.root)
      ).toEqual(['ts'])
      expect(callsOf(lsp.file).map((call) => call.name)).toEqual(['detect_lsp_servers'])
      expect(callsOf(lsp.file)[0]!.arguments).toEqual({ workspace_dir: lsp.root })
    } finally {
      await lsp.close()
    }

    const graph = await openStub('codebaseMemory', codebaseMemoryAnswers())
    try {
      expect(
        await languagesServed(
          { kind: 'codebaseMemory', source: stdioCommand('codebase-memory', graph.file) },
          graph.link,
          graph.root
        )
      ).toEqual(['ts'])
      // Asked in JSON, as everything is asked of the graph: its tree format would read as no language.
      expect(callsOf(graph.file)).toEqual([
        { name: 'get_architecture', arguments: { project: graph.root, aspects: ['languages'], format: 'json' } }
      ])
    } finally {
      await graph.close()
    }

    const quiet = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({ get_architecture: { isError: true, text: 'no such project' } })
    )
    try {
      expect(
        await languagesServed(
          { kind: 'codebaseMemory', source: stdioCommand('codebase-memory', quiet.file) },
          quiet.link,
          quiet.root
        )
      ).toBeUndefined()
    } finally {
      await quiet.close()
    }
  })

  it('every stub this file started is gone', async () => {
    const { file, link } = await openStub('agentLsp', agentLspAnswers())
    const pid = pidOf(file)
    expect(alive(pid)).toBe(true)
    await link.close()
    expect(alive(pid)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// agent-lsp: what to ask and how its answer becomes rows
// ---------------------------------------------------------------------------

describe('the agent-lsp adapter', () => {
  it('callers: the symbol is located with go_to_symbol, then find_callers gives one row per call site, 1-based, under the root, with the enclosing name', async () => {
    const { root, file, link, close } = await openStub('agentLsp', agentLspAnswers())
    try {
      const answer = await agentLspAdapter(link, root).callers('total')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: { path: 'src/app/cart.ts', line: 3, column: 14 },
        rows: [
          { path: 'src/app/checkout.ts', line: 7, column: 11, name: 'checkout', kind: 'call' },
          { path: 'src/app/render.tsx', line: 12, column: 5, name: 'render', kind: 'call' },
          { path: 'src/app/render.tsx', line: 21, column: 5, name: 'render', kind: 'call' }
        ],
        stale: []
      })
      expect(callsOf(file)).toEqual([
        { name: 'go_to_symbol', arguments: { symbol_path: 'total', workspace_root: root } },
        {
          name: 'find_callers',
          arguments: { file_path: `${root}/src/app/cart.ts`, line: 3, column: 14, direction: 'incoming' }
        }
      ])
    } finally {
      await close()
    }
  })

  it('a dotted path is asked for as it was given, and the column is moved onto the name when the source points at the line', async () => {
    const { root, file, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({
        go_to_symbol: { result: [{ file: '$ROOT/src/app/cart.ts', line: 3, column: 1, end_line: 3, end_column: 60 }] }
      })
    )
    try {
      const answer = await agentLspAdapter(link, root).callers('cart.total')
      expect(answer.ok && answer.target).toEqual({ path: 'src/app/cart.ts', line: 3, column: 14 })
      expect(callsOf(file)[1]).toEqual({
        name: 'find_callers',
        arguments: { file_path: `${root}/src/app/cart.ts`, line: 3, column: 14, direction: 'incoming' }
      })
    } finally {
      await close()
    }
  })

  it('no call hierarchy item: find_references answers instead, and its rows are references', async () => {
    const { root, file, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({ find_callers: { text: 'No call hierarchy item found at /x/src/app/cart.ts:3:14' } })
    )
    try {
      const answer = await agentLspAdapter(link, root).callers('total')
      expect(answer.ok && answer.rows).toEqual([
        { path: 'src/app/checkout.ts', line: 7, column: 11, name: '', kind: 'reference' },
        { path: 'src/app/render.tsx', line: 12, column: 5, name: '', kind: 'reference' }
      ])
      expect(callsOf(file).map((call) => call.name)).toEqual(['go_to_symbol', 'find_callers', 'find_references'])
    } finally {
      await close()
    }
  })

  it('a symbol the server does not know is not found, and nothing else is asked', async () => {
    const { root, file, link, close } = await openStub('agentLsp', agentLspAnswers({ go_to_symbol: { result: [] } }))
    try {
      expect(await agentLspAdapter(link, root).callers('nope')).toEqual({
        ok: true,
        found: false,
        target: undefined,
        rows: [],
        stale: []
      })
      expect(callsOf(file).map((call) => call.name)).toEqual(['go_to_symbol'])
    } finally {
      await close()
    }
  })

  it('a "no symbols found for symbol_path:" string from agent-lsp is a clean not-found, not an error — PROPOSED interfaces that do not exist yet return this', async () => {
    const { root, file, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({ go_to_symbol: { text: 'no symbols found for symbol_path: Carts.clearCart' } })
    )
    try {
      expect(await agentLspAdapter(link, root).callers('Carts.clearCart')).toEqual({
        ok: true,
        found: false,
        target: undefined,
        rows: [],
        stale: []
      })
      // No retry: the "no symbols found" string is recognised immediately and
      // nothing further is asked.
      expect(callsOf(file).map((call) => call.name)).toEqual(['go_to_symbol'])
    } finally {
      await close()
    }
  })

  it('a server with no call hierarchy provider is answered from find_references, as agent-lsp documents that it errors there', async () => {
    const { root, file, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({ find_callers: { isError: true, text: 'server does not declare callHierarchyProvider' } })
    )
    try {
      const answer = await agentLspAdapter(link, root).callers('total')
      expect(answer.ok && answer.rows.map((row) => row.kind)).toEqual(['reference', 'reference'])
      expect(callsOf(file).map((call) => call.name)).toEqual(['go_to_symbol', 'find_callers', 'find_references'])
    } finally {
      await close()
    }
  })

  it('any other error is a failure carrying its words', async () => {
    const { root, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({ find_callers: { isError: true, text: 'the language server exited' } })
    )
    try {
      const answer = await agentLspAdapter(link, root).callers('total')
      expect(answer).toEqual({ ok: false, reason: expect.stringContaining('the language server exited') })
    } finally {
      await close()
    }
  })

  it('implementations: go_to_implementation, each row named by the word at its position', async () => {
    const { root, file, link, close } = await openStub('agentLsp', agentLspAnswers())
    try {
      const answer = await agentLspAdapter(link, root).implementations('Store')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: { path: 'src/app/memory-store.ts', line: 7, column: 14 },
        rows: [{ path: 'src/app/memory-store.ts', line: 7, column: 14, name: 'MemoryStore' }],
        stale: []
      })
      // The recorded go_to_symbol answer is the declaration start; 'Store' is not on that line,
      // so the column is sent as the server answered it.
      expect(callsOf(file)[1]).toEqual({
        name: 'go_to_implementation',
        arguments: { file_path: `${root}/src/app/cart.ts`, line: 3, column: 1 }
      })
    } finally {
      await close()
    }
  })

  it('implementations: when go_to_implementation returns rows, target is the first row (declaration), not the locate position (call site)', async () => {
    // go_to_symbol (locate) finds "Store" at cart.ts:3 — a call site.
    // go_to_implementation returns memory-store.ts:7 — the declaration.
    // After the fix, target should be memory-store.ts:7, not cart.ts:3.
    const { root, link, close } = await openStub('agentLsp', agentLspAnswers())
    try {
      const answer = await agentLspAdapter(link, root).implementations('Store')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: { path: 'src/app/memory-store.ts', line: 7, column: 14 },
        rows: [{ path: 'src/app/memory-store.ts', line: 7, column: 14, name: 'MemoryStore' }],
        stale: []
      })
    } finally {
      await close()
    }
  })

  it('search: find_symbol, each with its kind as a word, 1-based, under the root', async () => {
    const { root, file, link, close } = await openStub('agentLsp', agentLspAnswers())
    try {
      const answer = await agentLspAdapter(link, root).search('ord')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: undefined,
        rows: [
          { name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 3, column: 14 },
          { name: 'Order', kind: 'class', path: 'src/app/order.ts', line: 4, column: 1 }
        ],
        stale: []
      })
      expect(callsOf(file)).toEqual([{ name: 'find_symbol', arguments: { query: 'ord' } }])
    } finally {
      await close()
    }
  })

  it('a url-source answer that is not JSON is a failure saying to run with AGENT_LSP_OUTPUT_FORMAT=json (the user started it without that env var)', async () => {
    // agent-lsp's default wire format is not JSON; krudo starts it with AGENT_LSP_OUTPUT_FORMAT=json,
    // but a url source is the user's server to start. krudoStarted=false passes the env-var hint.
    const { root, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({
        go_to_symbol: { text: 'go_to_symbol: file line column end_line end_column\nGCF v1 …' },
        go_to_implementation: { text: 'go_to_implementation: file line column …' },
        find_symbol: { text: 'find_symbol: name kind …' }
      })
    )
    try {
      for (const answer of [
        await agentLspAdapter(link, root, false).callers('total'),
        await agentLspAdapter(link, root, false).search('ord')
      ]) {
        expect(answer).toEqual({ ok: false, reason: expect.stringContaining('AGENT_LSP_OUTPUT_FORMAT=json') })
        expect(answer.ok ? '' : answer.reason).toContain('not JSON')
      }
    } finally {
      await close()
    }
  })

  it('a command-source answer that is not JSON is a failure saying it is unexpected when krudo starts the server', async () => {
    // krudo always passes AGENT_LSP_OUTPUT_FORMAT=json when it starts the server, so a non-JSON
    // answer there is not a misconfiguration — it is a server bug or unknown format.
    const { root, link, close } = await openStub(
      'agentLsp',
      agentLspAnswers({
        go_to_symbol: { text: 'go_to_symbol: file line column end_line end_column\nGCF v1 …' },
        find_symbol: { text: 'find_symbol: name kind …' }
      })
    )
    try {
      for (const answer of [
        await agentLspAdapter(link, root, true).callers('total'),
        await agentLspAdapter(link, root, true).search('ord')
      ]) {
        expect(answer).toEqual({ ok: false, reason: expect.stringContaining('not JSON') })
        expect(answer.ok ? '' : answer.reason).not.toContain('AGENT_LSP_OUTPUT_FORMAT=json')
      }
    } finally {
      await close()
    }
  })

  it('a file outside the krudo root is named by its absolute path', async () => {
    const root = fixture()
    const outside = join(root, '..', 'lib', 'dep.ts')
    const file = answersFile(
      agentLspAnswers({
        go_to_symbol: { result: [{ file: outside, line: 2, column: 7, end_line: 2, end_column: 10 }] }
      })
    )
    const link = await openSource({ kind: 'agentLsp', source: stdioCommand('agent-lsp', file) }, root)
    try {
      const answer = await agentLspAdapter(link, root).callers('dep')
      expect(answer.ok && answer.target).toEqual({ path: outside, line: 2, column: 7 })
    } finally {
      await link.close()
    }
  })
})

// ---------------------------------------------------------------------------
// codebase-memory: the approximated graph
// ---------------------------------------------------------------------------

/** One Cypher question: who calls the one symbol the graph knows by this qualified name. */
const callersQuery =
  "MATCH (a)-[:CALLS|CALL_REFERENCE]->(b) WHERE b.qualified_name = 'stub.src.app.total' RETURN a.name AS name, a.file_path AS file, a.start_line AS line ORDER BY file, line LIMIT 200"

const graphAnswers = (): ReturnType<typeof codebaseMemoryAnswers> =>
  codebaseMemoryAnswers({
    query_graph: {
      result: {
        columns: ['name', 'file', 'line'],
        rows: [
          ['checkout', 'src/app/checkout.ts', '6'],
          ['render', 'src/app/render.tsx', '11']
        ],
        returned: 2,
        total: 2,
        total_relation: 'eq',
        has_more: false,
        truncated: false
      }
    }
  })

describe('the codebase-memory adapter', () => {
  it('callers: the symbol is found in the graph by its exact name, then one query gives every caller with where it is declared', async () => {
    const { root, file, link, close } = await openStub('codebaseMemory', graphAnswers())
    try {
      const answer = await codebaseMemoryAdapter(link, root).callers('total')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: { path: 'src/app/cart.ts', line: 3 },
        rows: [
          { path: 'src/app/checkout.ts', line: 6, name: 'checkout', kind: 'call' },
          { path: 'src/app/render.tsx', line: 11, name: 'render', kind: 'call' }
        ],
        stale: []
      })
      const calls = callsOf(file)
      expect(calls.map((call) => call.name)).toEqual(['search_graph', 'query_graph', 'check_index_coverage'])
      expect(calls[0]!.arguments).toEqual({
        project: root,
        name_pattern: '^total$',
        qn_pattern: undefined,
        limit: 20,
        format: 'json'
      })
      expect(calls[1]).toEqual({
        name: 'query_graph',
        arguments: { project: root, query: callersQuery, format: 'json' }
      })
      // Every file of the answer is asked about.
      expect(calls[2]!.arguments).toEqual({
        project: root,
        paths: ['src/app/checkout.ts', 'src/app/render.tsx', 'src/app/cart.ts'],
        path_limit: 128,
        format: 'json'
      })
    } finally {
      await close()
    }
  })

  it("a symbol lives in code: a hit in a file krudo does not read as source (a design's own markdown) is passed over for one in a file it does", async () => {
    const { root, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        ...graphAnswers(),
        search_graph: {
          result: {
            cols: ['name', 'label', 'lines', 'in', 'out'],
            groups: [
              {
                qn_prefix: 'shop.krudo.designs.d_1.interfaces',
                file: 'krudo/designs/d_1/interfaces.md',
                rows: [['Save', 'Section', '18-19', 0, 0]]
              },
              {
                qn_prefix: 'shop.internal.storage',
                file: 'internal/storage/store.go',
                rows: [['Save', 'Function', '3-3', 0, 0]]
              }
            ],
            total: 2
          }
        }
      })
    )
    try {
      const answer = await codebaseMemoryAdapter(link, root).callers('Save')
      expect(answer.ok && answer.target).toEqual({ path: 'internal/storage/store.go', line: 3 })
    } finally {
      await close()
    }
  })

  it('a dotted path narrows the symbol by its container', async () => {
    const { root, file, link, close } = await openStub('codebaseMemory', graphAnswers())
    try {
      await codebaseMemoryAdapter(link, root).callers('app.total')
      expect(callsOf(file)[0]!.arguments).toMatchObject({ name_pattern: '^total$', qn_pattern: '(^|\\.)app\\.total$' })
    } finally {
      await close()
    }
  })

  it('a name with a quote or a wildcard in it cannot end the pattern it is written in, nor the string of the query', async () => {
    const { root, file, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        ...graphAnswers(),
        search_graph: {
          result: {
            cols: ['name', 'label', 'lines', 'in', 'out'],
            groups: [{ qn_prefix: "stub.it's.*", file: 'src/app/cart.ts', rows: [['total', 'Function', '3-3', 1, 0]] }],
            total: 1,
            returned: 1
          }
        }
      })
    )
    try {
      await codebaseMemoryAdapter(link, root).callers("it's.*.total")
      const calls = callsOf(file)
      expect(calls[0]!.arguments).toMatchObject({ name_pattern: '^total$', qn_pattern: "(^|\\.)it's\\.\\*\\.total$" })
      expect(String(calls[1]!.arguments['query'])).toContain("b.qualified_name = 'stub.it\\'s.*.total'")
    } finally {
      await close()
    }
  })

  it('a symbol the graph does not hold is not found, and no query is made for it', async () => {
    const { root, file, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        search_graph: { result: { cols: ['name', 'label', 'lines', 'in', 'out'], groups: [], total: 0, returned: 0 } }
      })
    )
    try {
      expect(await codebaseMemoryAdapter(link, root).callers('nope')).toEqual({
        ok: true,
        found: false,
        target: undefined,
        rows: [],
        stale: []
      })
      expect(callsOf(file).map((call) => call.name)).toEqual(['search_graph'])
    } finally {
      await close()
    }
  })

  it('a file the graph says is not as it indexed it is stale, with what the graph said of it', async () => {
    const { root, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        ...graphAnswers(),
        check_index_coverage: { echoPaths: true, notFresh: { 'src/app/render.tsx': 'metadata_changed' } }
      })
    )
    try {
      const answer = await codebaseMemoryAdapter(link, root).callers('total')
      expect(answer.ok && answer.stale).toEqual([{ path: 'src/app/render.tsx', freshness: 'metadata_changed' }])
    } finally {
      await close()
    }
  })

  it('implementations: one query over IMPLEMENTS', async () => {
    const { root, file, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        ...graphAnswers(),
        query_graph: {
          result: {
            columns: ['name', 'file', 'line'],
            rows: [['MemoryStore', 'src/app/memory-store.ts', '7']],
            returned: 1,
            total: 1,
            total_relation: 'eq',
            has_more: false,
            truncated: false
          }
        },
        search_graph: {
          result: {
            cols: ['name', 'label', 'lines', 'in', 'out'],
            groups: [
              { qn_prefix: 'stub.src.app', file: 'src/app/store.ts', rows: [['Store', 'Interface', '1-3', 0, 1]] }
            ],
            total: 1,
            returned: 1
          }
        }
      })
    )
    try {
      const answer = await codebaseMemoryAdapter(link, root).implementations('Store')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: { path: 'src/app/store.ts', line: 1 },
        rows: [{ path: 'src/app/memory-store.ts', line: 7, name: 'MemoryStore' }],
        stale: []
      })
      expect(callsOf(file)[1]!.arguments['query']).toBe(
        "MATCH (a)-[:IMPLEMENTS]->(b) WHERE b.qualified_name = 'stub.src.app.Store' RETURN a.name AS name, a.file_path AS file, a.start_line AS line ORDER BY file, line LIMIT 200"
      )
    } finally {
      await close()
    }
  })

  it('an answer in the tree format, where krudo asked for JSON, is a failure and not an empty answer', async () => {
    const { root, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        search_graph: { treeFormat: false, text: 'project: stub\nsearch_graph: 1 (cols: name)' }
      })
    )
    try {
      const answer = await codebaseMemoryAdapter(link, root).callers('total')
      expect(answer).toEqual({ ok: false, reason: expect.stringContaining('not JSON') })
      expect(answer.ok ? '' : answer.reason).toContain('search_graph')
    } finally {
      await close()
    }
  })

  it('search: the ranked rows of search_graph, each with its name, kind, file and first line; a row with no file is left out', async () => {
    const { root, file, link, close } = await openStub(
      'codebaseMemory',
      codebaseMemoryAnswers({
        search_graph: {
          result: {
            cols: ['qn', 'label', 'file', 'lines', 'rank'],
            rows: [
              ['stub.src.app.total', 'Function', 'src/app/cart.ts', '3-3', -18.27],
              ['__route__POST__/cart/total', 'Route', '', '', -15.3],
              ['stub.src.app.Order', 'Interface', 'src/app/order.ts', '1-3', -12.1]
            ],
            total: 3,
            returned: 3,
            has_more: false,
            search_mode: 'bm25'
          }
        }
      })
    )
    try {
      const answer = await codebaseMemoryAdapter(link, root).search('total')
      expect(answer).toEqual({
        ok: true,
        found: true,
        target: undefined,
        rows: [
          { name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 3 },
          { name: 'Order', kind: 'interface', path: 'src/app/order.ts', line: 1 }
        ],
        stale: []
      })
      expect(callsOf(file)).toEqual([
        { name: 'search_graph', arguments: { project: root, query: 'total', limit: 20, format: 'json' } },
        {
          name: 'check_index_coverage',
          arguments: { project: root, paths: ['src/app/cart.ts', 'src/app/order.ts'], path_limit: 128, format: 'json' }
        }
      ])
    } finally {
      await close()
    }
  })
})
