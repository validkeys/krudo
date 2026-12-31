// ---------------------------------------------------------------------------
// Live integration tests against the real agent-lsp (issue #23). MANUAL ONLY:
// CI never sets the gate, so every test below skips in a normal run.
//
// What must be present for them to run:
//   1. AGENT_LSP_AVAILABLE=1 in the environment — enforced below by
//      it.skipIf, so a run without the gate skips before any test body starts,
//   2. the `agent-lsp` binary on PATH (pinned at exactly 0.30.3 in
//      packages/cli devDependencies),
//   3. `typescript-language-server` on PATH,
//   4. KRUDO_TSSERVER_PATH pointing at a `tsserver.js` — TypeScript 7 ships
//      none (issue #114); a TS 6 install lives at
//      /Users/kydavis/.local/share/ts-server/node_modules/typescript/lib/tsserver.js
//      on the dev machine.
// When the gate is set but KRUDO_TSSERVER_PATH is missing, the tests skip with
// an explanatory console line — they do not fail.
//
//   AGENT_LSP_AVAILABLE=1 \
//   KRUDO_TSSERVER_PATH=/Users/kydavis/.local/share/ts-server/node_modules/typescript/lib/tsserver.js \
//     pnpm --filter @krudo/cli test -- agentlsp-live
//
// Every expectation is a recorded observation (agent-lsp 0.30.3 with
// typescript-language-server 6.1.0: packages/cli/test/fixtures/sources/
// agentlsp-recorded.json, committed here; the raw probe transcripts behind it
// were session artifacts): go_to_symbol
// answers 1-based lines, find_callers' fromRanges are LSP 0-based and krudo
// adds 1, the go_to_symbol -> ontoName -> find_callers chain answers at the
// name's column, a zero-caller answer is items without incoming (structural,
// no string sentinel), and the same questions answer the same rows over both
// transports.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect, createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, type TestContext } from 'vitest'
import { agentLspAdapter, type Answer, type Caller, type SourceAdapter, type SymbolHit } from '../src/sourceadapters.js'
import { openSource, pointAt, type ConfiguredSource, type SourceLink } from '../src/sources.js'
import { rmdirs, scratch, write } from './sourcestub.js'

// ---------------------------------------------------------------------------
// The fixture tree the probes recorded, so the recorded positions apply verbatim
// ---------------------------------------------------------------------------

/**
 * The two-symbol tree every probe ran: `total` on 1-based line 2 of
 * src/app/cart.ts (a comment above it), called from `checkout` — declared on
 * 1-based line 3 of src/app/checkout.ts, calling `total(items)` on line 4.
 * Two symbols at different line positions detect non-uniform offset behaviour.
 * The config pins the tsserver the gate names, as the probes' did.
 */
const fixtureTree = (): string => {
  const root = scratch('krudo-agentlsp-live-')
  write(root, 'tsconfig.json', JSON.stringify({ include: ['src'] }))
  write(root, 'src/app/cart.ts', '// cart totals\nexport function total(items: string[]) {\n  return items.length\n}\n')
  write(
    root,
    'src/app/checkout.ts',
    "import { total } from './cart.js'\n\nexport function checkout(items: string[]) {\n  return total(items)\n}\n"
  )
  write(root, 'package.json', JSON.stringify({ name: 'krudo-live-fixture', version: '0.0.0', type: 'module' }))
  write(
    root,
    'agent-lsp.json',
    JSON.stringify({
      servers: [
        {
          extensions: ['ts', 'tsx', 'js', 'jsx'],
          language_id: 'typescript',
          command: ['typescript-language-server', '--stdio'],
          initialization_options: { tsserver: { path: process.env.KRUDO_TSSERVER_PATH } }
        }
      ]
    })
  )
  return root
}

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

/** Stoppers of everything a test started; afterEach runs them last-in-first-out. */
const stoppers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const stop of stoppers.splice(0).reverse()) await stop()
  rmdirs()
}, 30_000)

/**
 * The gate of every live test: they run only when AGENT_LSP_AVAILABLE=1, which
 * CI never sets — these tests spawn the real agent-lsp binary and a real
 * language server, so a plain `pnpm test` skips them all (issue #23).
 */
const itLive = it.skipIf(process.env.AGENT_LSP_AVAILABLE !== '1')

/**
 * Skips the test when the gate is set but KRUDO_TSSERVER_PATH is missing: it
 * says why on the console and skips — it does not fail. agent-lsp cannot start
 * typescript-language-server without a tsserver.js.
 */
const needTsserver = (ctx: TestContext): void => {
  if (process.env.KRUDO_TSSERVER_PATH === undefined) {
    console.log(
      'agentlsp-live: KRUDO_TSSERVER_PATH is not set — agent-lsp needs a tsserver.js to start typescript-language-server (TypeScript 7 ships none, issue #114); skipping'
    )
    ctx.skip('KRUDO_TSSERVER_PATH is not set')
  }
}

/** The three questions, answered and narrowed: a source that did not answer throws its reason. */
interface Answered {
  readonly searchTotal: Extract<Answer<SymbolHit>, { ok: true }>
  readonly callersTotal: Extract<Answer<Caller>, { ok: true }>
  readonly callersCheckout: Extract<Answer<Caller>, { ok: true }>
}

const askThree = async (adapter: SourceAdapter): Promise<Answered> => ({
  searchTotal: unwrap(await adapter.search('total')),
  callersTotal: unwrap(await adapter.callers('total')),
  callersCheckout: unwrap(await adapter.callers('checkout'))
})

/** The answer as found; a source that did not answer fails the test with its reason. */
const unwrap = <T>(answer: Answer<T>): Extract<Answer<T>, { ok: true }> => {
  if (!answer.ok) throw new Error(answer.reason)
  return answer
}

/**
 * The stdio answers the HTTP test compares against. Tests within one file run
 * in order in one worker, so the stdio describe has stored them by the time the
 * HTTP describe asks.
 */
let stdioAnswers: Answered | undefined

/**
 * A port nothing is listening on: the system hands one out on port 0 and the
 * listener is closed again before the server is asked to take it.
 */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolve(port))
    })
  })

/**
 * Polls a TCP connect until the server has opened the port or 15 seconds pass
 * (the standard port-0 pattern's health check, before the first question).
 * The banner, so far, goes into the failure message.
 */
const waitListening = async (port: number, banner: () => string): Promise<void> => {
  const end = Date.now() + 15_000
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => {
        socket.destroy()
        resolve(false)
      })
    })
    if (open) return
    if (Date.now() > end) throw new Error(`agent-lsp --http never opened port ${port}; it said: ${banner().trim()}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/**
 * Opens the fixture documents and waits for the index, as the command branch of
 * pointAt does. Observed over HTTP (agent-lsp 0.30.3): a server that start_lsp
 * started answers find_symbol with nothing for at least 20 seconds and
 * go_to_symbol with "No Project." until a document is opened — the url branch
 * of pointAt opens none.
 */
const prime = async (link: SourceLink, root: string): Promise<void> => {
  for (const file of ['src/app/cart.ts', 'src/app/checkout.ts']) {
    await link.call('open_document', { file_path: join(root, file) }).catch(() => undefined)
  }
  const end = Date.now() + 30_000
  for (;;) {
    const answer = await link.call('find_symbol', { query: 'total' }).catch(() => undefined)
    if (Array.isArray(answer) && answer.length > 0) return
    if (Date.now() > end) throw new Error('agent-lsp never indexed the fixture')
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

// ---------------------------------------------------------------------------
// m1-001: the real server over stdio
// ---------------------------------------------------------------------------

describe('live agent-lsp over stdio', () => {
  itLive(
    'search, callers: the recorded positions against the real server',
    async (ctx) => {
      needTsserver(ctx)
      const root = fixtureTree()
      const configured: ConfiguredSource = {
        kind: 'agentLsp',
        source: { command: 'agent-lsp', args: ['--config', 'agent-lsp.json'] }
      }
      const link = await openSource(configured, root)
      stoppers.push(() => link.close())
      // Starts the language server, opens a primer document and waits for the index.
      await pointAt(configured, link, root)
      const answered = await askThree(agentLspAdapter(link, root))
      stdioAnswers = answered

      // a. search: one row, the declaration on 1-based line 2 (find_symbol's LSP
      //    range starts at 0-based line 1 and krudo adds 1), kind function (SymbolKind 12).
      const search = unwrap(answered.searchTotal)
      expect(search.found).toBe(true)
      expect(search.rows).toEqual([{ name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 2, column: 1 }])

      // b. callers of total: certifies the go_to_symbol -> ontoName -> find_callers
      //    chain end to end. locate answered the declaration start (1-based line 2)
      //    and ontoName moved the column onto the name (16th 0-based character + 1).
      //    Every row is a call — the find_references fallback did not fire — with the
      //    caller named and the call site at 1-based line 4 column 10 (fromRanges
      //    start 0-based line 3 character 9, each +1).
      const callers = unwrap(answered.callersTotal)
      expect(callers.found).toBe(true)
      expect(callers.target).toEqual({ path: 'src/app/cart.ts', line: 2, column: 17 })
      expect(callers.rows).toEqual([
        { path: 'src/app/checkout.ts', line: 4, column: 10, name: 'checkout', kind: 'call' }
      ])
      expect(callers.rows.every((row) => row.kind === 'call')).toBe(true)

      // c. callers of checkout: found, zero rows. The observed answer carries items
      //    but no incoming — structural emptiness, no string sentinel.
      const none = unwrap(answered.callersCheckout)
      expect(none.found).toBe(true)
      expect(none.rows).toEqual([])
    },
    60_000
  )

  itLive(
    'callers of a missing symbol, implementations, and a search with no matches',
    async (ctx) => {
      needTsserver(ctx)
      const root = fixtureTree()
      const configured: ConfiguredSource = {
        kind: 'agentLsp',
        source: { command: 'agent-lsp', args: ['--config', 'agent-lsp.json'] }
      }
      const link = await openSource(configured, root)
      stoppers.push(() => link.close())
      await pointAt(configured, link, root)
      const adapter = agentLspAdapter(link, root)

      // d. callers of a symbol that does not exist: go_to_symbol answers the
      //    "no symbols found" miss string before find_callers is ever called.
      const missed = unwrap(await adapter.callers('no_such_symbol_anywhere'))
      expect(missed.found).toBe(false)
      expect(missed.rows).toEqual([])
      expect(missed.target).toBeUndefined()

      // e. implementations of total: the answer resolves the declaration itself
      //    (the observed go_to_implementation answers it); file and line asserted.
      const impls = unwrap(await adapter.implementations('total'))
      expect(impls.found).toBe(true)
      expect(impls.target?.path).toBe('src/app/cart.ts')
      expect(impls.target?.line).toBe(2)

      // f. search with no matches: the observed '[]' — found false, rows empty.
      const empty = unwrap(await adapter.search('no_such_symbol_anywhere'))
      expect(empty.found).toBe(false)
      expect(empty.rows).toEqual([])
    },
    60_000
  )
})

// ---------------------------------------------------------------------------
// m1-002: the same questions over the HTTP transport
// ---------------------------------------------------------------------------

describe('live agent-lsp over HTTP', () => {
  itLive(
    'answers the same three questions with the same rows as stdio',
    async (ctx) => {
      needTsserver(ctx)
      expect(stdioAnswers, 'the stdio answers are the baseline the HTTP answers are compared to').toBeDefined()

      const root = fixtureTree()
      const port = await freePort()
      // Observed 2026-12-30: HTTP mode refuses to start without a token ("HTTP
      // mode requires an auth token; set AGENT_LSP_TOKEN environment variable"),
      // so the spawn passes --no-auth as the server itself suggests.
      const child = spawn(
        'agent-lsp',
        ['--http', '--port', String(port), '--no-auth', '--config', join(root, 'agent-lsp.json')],
        { env: { ...process.env, AGENT_LSP_OUTPUT_FORMAT: 'json' }, stdio: ['ignore', 'pipe', 'pipe'] }
      )
      child.on('error', () => undefined)
      let banner = ''
      child.stdout?.on('data', (chunk: Buffer) => {
        banner += String(chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        banner += String(chunk)
      })
      stoppers.push(async () => {
        child.kill()
        await once(child, 'exit').catch(() => undefined)
      })
      await waitListening(port, () => banner)

      // The endpoint path comes from the banner, not from assumption. Observed:
      // the banner names only the listen address ("[info] agent-lsp HTTP server
      // listening on 127.0.0.1:PORT"); the endpoint answers at /mcp. A path a
      // banner ever names explicitly wins.
      const named = /listening on (\S+)/.exec(banner)?.[1]
      let path = '/mcp'
      if (named !== undefined && named.startsWith('http')) {
        const namedPath = new URL(named).pathname
        if (namedPath !== '/') path = namedPath
      }
      const url = `http://127.0.0.1:${port}${path}`

      const configured: ConfiguredSource = { kind: 'agentLsp', source: { url } }
      const link = await openSource(configured, root)
      stoppers.push(() => link.close())

      // Observed: a fresh agent-lsp over HTTP has no LSP client, and until one
      // starts, list_workspace_folders answers isError "LSP client not
      // initialized; call start_lsp first" — pointAt would throw on its first
      // call. The server's own remedy is start_lsp, which answers "LSP server
      // started successfully" and registers the root among the workspace
      // folders; the url branch of pointAt then lists the root and skips the add.
      // The workspace-folder list is shared across clients, so a folder added by
      // the stdio describe could make add_workspace_folder a no-op either way —
      // the assertions below do not depend on which branch of pointAt ran.
      await link.call('start_lsp', { root_dir: root })
      await prime(link, root)
      await pointAt(configured, link, root)
      const answered = await askThree(agentLspAdapter(link, root, false))

      // The same three questions the stdio describe asked, with rows compared —
      // the expectations are reused, not restated.
      expect(answered.searchTotal.found).toBe(true)
      expect(answered.searchTotal.rows).toEqual(stdioAnswers!.searchTotal.rows)
      expect(answered.callersTotal.found).toBe(true)
      expect(answered.callersTotal.rows).toEqual(stdioAnswers!.callersTotal.rows)
      expect(answered.callersCheckout.found).toBe(true)
      expect(answered.callersCheckout.rows).toEqual(stdioAnswers!.callersCheckout.rows)
    },
    60_000
  )
})
