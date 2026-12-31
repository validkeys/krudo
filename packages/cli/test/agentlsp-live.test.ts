// ---------------------------------------------------------------------------
// Live integration tests against the real agent-lsp (issue #23). MANUAL ONLY:
// CI never sets the gate, so every test below skips in a normal run.
//
// What must be present for them to run:
//   1. AGENT_LSP_AVAILABLE=1 in the environment — the gate of every test,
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
// agentlsp-recorded.json and .tmp-docs/probe*-findings.json): go_to_symbol
// answers 1-based lines, find_callers' fromRanges are LSP 0-based and krudo
// adds 1, the go_to_symbol -> ontoName -> find_callers chain answers at the
// name's column, a zero-caller answer is items without incoming (structural,
// no string sentinel), and the same questions answer the same rows over both
// transports.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it, type TestContext } from 'vitest'
import { agentLspAdapter, type Answer, type Caller, type SourceAdapter, type SymbolHit } from '../src/sourceadapters.js'
import { openSource, pointAt, type ConfiguredSource } from '../src/sources.js'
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

/** The three questions the evidence verbs ask, asked the same way over both transports. */
interface Three {
  readonly searchTotal: Answer<SymbolHit>
  readonly callersTotal: Answer<Caller>
  readonly callersCheckout: Answer<Caller>
}

const askThree = async (adapter: SourceAdapter): Promise<Three> => ({
  searchTotal: await adapter.search('total'),
  callersTotal: await adapter.callers('total'),
  callersCheckout: await adapter.callers('checkout')
})

/** The answer as found; a source that did not answer fails the test with its reason. */
const unwrap = <T>(answer: Answer<T>): Extract<Answer<T>, { ok: true }> => {
  if (!answer.ok) throw new Error(answer.reason)
  return answer
}

// ---------------------------------------------------------------------------
// m1-001: the real server over stdio
// ---------------------------------------------------------------------------

describe('live agent-lsp over stdio', () => {
  it('search, callers: the recorded positions against the real server', async (ctx) => {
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
    expect(callers.rows).toEqual([{ path: 'src/app/checkout.ts', line: 4, column: 10, name: 'checkout', kind: 'call' }])
    expect(callers.rows.every((row) => row.kind === 'call')).toBe(true)

    // c. callers of checkout: found, zero rows. The observed answer carries items
    //    but no incoming — structural emptiness, no string sentinel.
    const none = unwrap(answered.callersCheckout)
    expect(none.found).toBe(true)
    expect(none.rows).toEqual([])
  }, 60_000)

  it('callers of a missing symbol, implementations, and a search with no matches', async (ctx) => {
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
  }, 60_000)
})
