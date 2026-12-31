import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Evidence, ask, openConfigured, type Opener } from '../src/evidencefacts.js'
import {
  type Answer,
  type Caller,
  type Implementation,
  type SourceAdapter,
  type SymbolHit
} from '../src/sourceadapters.js'
import {
  closeAllSessionSources,
  type ConfiguredSource,
  SourceFailure,
  sourceNames,
  type SourceName
} from '../src/sources.js'
import {
  agentLspAnswers,
  alive,
  answersFile,
  callsOf,
  codebaseMemoryAnswers,
  processesOf,
  rmdirs,
  scratch,
  stdioCommand,
  until,
  write
} from './sourcestub.js'

// ---------------------------------------------------------------------------
// The question every gate and verb asks (F1, F2, F3, F10, F12)
// ---------------------------------------------------------------------------

afterEach(() => rmdirs())

const root = '/repo'
const head = 'a'.repeat(40)
const other = '1'.repeat(40)
const files = ['src/app/cart.ts', 'src/app/order.ts', 'cmd/main.go']
const lsp: ConfiguredSource = { kind: 'agentLsp', source: { command: 'agent-lsp' } }
const graph: ConfiguredSource = { kind: 'codebaseMemory', source: { command: 'codebase-memory-mcp' } }

type Script =
  | Partial<{ callers: Answer<Caller>; implementations: Answer<Implementation>; search: Answer<SymbolHit> }>
  | 'unreachable'

/** Why a scripted source could not confirm its answer is current, when the test gives one. */
type Freshness = { readonly stale: boolean; readonly reason?: string }

/** An opener that answers from scripts, without a process; what it opened is closed through `closed`. */
const scripted = (
  scripts: Partial<Record<'agent-lsp' | 'codebase-memory', Script>>,
  closed: Array<string> = [],
  freshness: Partial<Record<'agent-lsp' | 'codebase-memory', Freshness>> = {}
): Opener => {
  const opener: Opener = async (configured) => {
    const name = sourceNames[configured.kind]
    const script = scripts[name] ?? {}
    if (script === 'unreachable')
      throw new SourceFailure(name, `could not start ${configured.source.command} in ${root}: spawn ENOENT`)
    const none = { ok: true as const, found: false as const, target: undefined, rows: [], stale: [] }
    const adapter: SourceAdapter = {
      callers: async () => script.callers ?? none,
      implementations: async () => script.implementations ?? none,
      search: async () => script.search ?? none
    }
    const fresh = freshness[name]
    return {
      name,
      serves: ['ts'],
      adapter,
      ...(fresh !== undefined ? { freshness: fresh } : {}),
      close: async () => {
        closed.push(name)
      }
    }
  }
  return vi.fn(opener)
}

/** A caller row as a source gives it. */
const caller = (path: string, name: string, line = 1): Caller => ({ path, name, line, column: 2, kind: 'call' })
const located = { path: 'src/app/cart.ts', line: 3, column: 14 }

const answering = (rows: ReadonlyArray<Caller>): Answer<Caller> => ({
  ok: true,
  found: true,
  target: located,
  rows,
  stale: []
})

/** A caller as the evidence gives it. */
type CallerRow = Caller & { readonly source: SourceName; readonly test: boolean }

const callersOf = (options: Partial<Parameters<typeof ask<CallerRow>>[0]> = {}): Promise<Evidence<CallerRow>> =>
  ask<CallerRow>({
    root,
    files,
    revision: head,
    wanted: head,
    configured: [lsp, graph],
    languages: undefined,
    question: 'callers',
    target: 'total',
    ...options
  })

describe('no source, or a stale one (F2, F10)', () => {
  it('with no source configured the question is unverified, and the answer names what would verify it', async () => {
    expect(await callersOf({ configured: [] })).toEqual({
      rows: [],
      found: false,
      target: undefined,
      unverified: [
        {
          reason: 'no source is configured',
          verifiedBy:
            'add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.'
        }
      ],
      disagreements: [],
      failed: [],
      coverage: [
        { language: 'go', files: 1, sources: [] },
        { language: 'ts', files: 2, sources: [] }
      ],
      sources: []
    })
  })

  it('a revision other than the head is stale for every source, and nothing is started for it', async () => {
    const open = scripted({ 'agent-lsp': { callers: answering([caller('src/app/order.ts', 'checkout')]) } })
    const answer = await callersOf({ wanted: other, open })
    expect(open).not.toHaveBeenCalled()
    expect(answer.unverified).toEqual([
      {
        reason: `stale: the sources answer for the working tree at ${head.slice(0, 7)}, not for ${other.slice(0, 7)}`,
        verifiedBy: `krudo evidence callers <symbol> at ${head.slice(0, 7)}, the head, or a worktree checked out at ${other.slice(0, 7)}`
      }
    ])
    expect(answer.sources).toEqual([])
    expect(answer.coverage.map((c) => c.sources)).toEqual([[], []])
  })

  it('a source that cannot be reached is named in failed, and the other source answers', async () => {
    const closed: Array<string> = []
    const answer = await callersOf({
      open: scripted(
        {
          'agent-lsp': 'unreachable',
          'codebase-memory': { callers: answering([caller('src/app/order.ts', 'checkout')]) }
        },
        closed
      )
    })
    expect(answer.rows).toEqual([
      {
        path: 'src/app/order.ts',
        name: 'checkout',
        line: 1,
        column: 2,
        kind: 'call',
        source: 'codebase-memory',
        test: false
      }
    ])
    expect(answer.failed).toEqual([{ source: 'agent-lsp', reason: 'could not start agent-lsp in /repo: spawn ENOENT' }])
    expect(answer.unverified).toEqual([])
    expect(answer.sources).toEqual([
      {
        source: 'codebase-memory',
        query: 'callers total',
        revision: head,
        digest: expect.stringMatching(/^[0-9a-f]{64}$/)
      }
    ])
    expect(closed).toEqual(['codebase-memory'])
  })

  it('when no source answers, the answer is unverified and names every source that did not', async () => {
    const answer = await callersOf({ open: scripted({ 'agent-lsp': 'unreachable', 'codebase-memory': 'unreachable' }) })
    expect(answer.failed.map((f) => f.source)).toEqual(['agent-lsp', 'codebase-memory'])
    expect(answer.unverified).toEqual([
      {
        reason:
          'no source answered: agent-lsp did not answer (could not start agent-lsp in /repo: spawn ENOENT); codebase-memory did not answer (could not start codebase-memory-mcp in /repo: spawn ENOENT)',
        verifiedBy: 'an answer from agent-lsp or codebase-memory'
      }
    ])
    expect(answer.sources).toEqual([])
  })

  it('an answer a source says is out of date is stale, naming the file; a fresh source beside it answers', async () => {
    const stale: Answer<Caller> = {
      ok: true,
      found: true,
      target: located,
      rows: [caller('src/app/order.ts', 'checkout')],
      stale: [{ path: 'src/app/order.ts', freshness: 'metadata_changed' }]
    }
    const only = await callersOf({ configured: [graph], open: scripted({ 'codebase-memory': { callers: stale } }) })
    expect(only.rows).toEqual([])
    expect(only.failed).toEqual([
      { source: 'codebase-memory', reason: 'stale: src/app/order.ts is metadata_changed in its index' }
    ])
    expect(only.unverified).toEqual([
      {
        reason: 'stale: codebase-memory may answer for another revision of src/app/order.ts',
        verifiedBy: 'the same question once codebase-memory has indexed the working tree'
      }
    ])

    const both = await callersOf({
      open: scripted({
        'agent-lsp': { callers: answering([caller('src/app/order.ts', 'checkout')]) },
        'codebase-memory': { callers: stale }
      })
    })
    expect(both.rows.map((row) => row.source)).toEqual(['agent-lsp'])
    expect(both.failed).toEqual([
      { source: 'codebase-memory', reason: 'stale: src/app/order.ts is metadata_changed in its index' }
    ])
    expect(both.unverified).toEqual([])
  })
})

describe('precedence (F3)', () => {
  it("two sources answering the same callers give one list, the language server's rows, and sources names both", async () => {
    const rows = [caller('src/app/order.ts', 'checkout', 7), caller('src/app/cart.ts', 'render', 12)]
    const answer = await callersOf({
      open: scripted({
        'agent-lsp': { callers: answering(rows) },
        'codebase-memory': { callers: answering([rows[1]!, rows[0]!]) }
      })
    })
    expect(answer.rows).toEqual([
      {
        path: 'src/app/order.ts',
        name: 'checkout',
        line: 7,
        column: 2,
        kind: 'call',
        source: 'agent-lsp',
        test: false
      },
      { path: 'src/app/cart.ts', name: 'render', line: 12, column: 2, kind: 'call', source: 'agent-lsp', test: false }
    ])
    expect(answer.sources.map((s) => s.source)).toEqual(['agent-lsp', 'codebase-memory'])
    expect(answer.disagreements).toEqual([])
    expect(answer.found).toBe(true)
    expect(answer.target).toEqual(located)
  })

  it('when they disagree the language server wins, and the disagreement records what each said beyond the other', async () => {
    const answer = await callersOf({
      open: scripted({
        'agent-lsp': {
          callers: answering([caller('src/app/order.ts', 'checkout', 7), caller('src/app/extra.ts', 'pipeline')])
        },
        'codebase-memory': {
          callers: answering([caller('src/app/order.ts', 'checkout', 1), caller('src/app/render.tsx', 'render')])
        }
      })
    })
    expect(answer.rows.map((row) => `${row.path}:${row.name}`)).toEqual([
      'src/app/order.ts:checkout',
      'src/app/extra.ts:pipeline'
    ])
    expect(answer.disagreements).toEqual([
      {
        here: 'agent-lsp',
        other: 'codebase-memory',
        onlyHere: ['src/app/extra.ts:pipeline'],
        onlyThere: ['src/app/render.tsx:render']
      }
    ])
    expect(answer.sources.map((s) => s.source)).toEqual(['agent-lsp', 'codebase-memory'])
  })

  it("a language server that finds no symbol does not decide: the graph's rows stand, marked with their source", async () => {
    const answer = await callersOf({
      open: scripted({
        'agent-lsp': { callers: { ok: true, found: false, target: undefined, rows: [], stale: [] } },
        'codebase-memory': { callers: answering([caller('src/app/order.ts', 'checkout')]) }
      })
    })
    expect(answer.rows.map((row) => row.source)).toEqual(['codebase-memory'])
    expect(answer.found).toBe(true)
    expect(answer.failed).toEqual([{ source: 'agent-lsp', reason: 'found no symbol named total' }])
    expect(answer.disagreements).toEqual([])
  })

  it('a call from a test file is marked as one, whatever line the source gave it', async () => {
    const answer = await callersOf({
      open: scripted({ 'agent-lsp': { callers: answering([caller('src/app/cart.test.ts', 'renders the total')]) } })
    })
    expect(answer.rows[0]).toMatchObject({ path: 'src/app/cart.test.ts', test: true })
  })

  it('search takes the symbols of every source that answers, each marked with the first source that has it', async () => {
    const symbol = (name: string, path: string, line: number): SymbolHit => ({ name, path, line, kind: 'function' })
    const hits = (rows: ReadonlyArray<SymbolHit>): Answer<SymbolHit> => ({
      ok: true,
      found: true,
      target: undefined,
      rows,
      stale: []
    })
    const answer = await ask<SymbolHit & { source: SourceName }>({
      root,
      files,
      revision: head,
      wanted: head,
      configured: [lsp, graph],
      languages: undefined,
      question: 'search',
      target: 'total',
      open: scripted({
        'agent-lsp': { search: hits([symbol('total', 'src/app/cart.ts', 3)]) },
        'codebase-memory': {
          search: hits([symbol('total', 'src/app/cart.ts', 3), symbol('subtotal', 'src/app/order.ts', 9)])
        }
      })
    })
    expect(answer.rows).toEqual([
      { name: 'total', path: 'src/app/cart.ts', line: 3, kind: 'function', source: 'agent-lsp' },
      { name: 'subtotal', path: 'src/app/order.ts', line: 9, kind: 'function', source: 'codebase-memory' }
    ])
    expect(answer.disagreements).toEqual([])
    expect(answer.sources.map((s) => s.query)).toEqual(['search total', 'search total'])
  })
})

describe('coverage and the record of who answered (F1, F12)', () => {
  it('coverage names, per language of the tree, the sources that serve it; a source that cannot say serves them all', async () => {
    const open = scripted({ 'agent-lsp': { callers: answering([]) } })
    const custom: Opener = async (configured) => ({
      name: sourceNames[configured.kind],
      serves: configured.kind === 'agentLsp' ? ['go'] : undefined,
      adapter: (await open(configured, root)).adapter,
      close: async () => undefined
    })
    const answer = await callersOf({ open: custom })
    expect(answer.coverage).toEqual([
      { language: 'go', files: 1, sources: ['agent-lsp', 'codebase-memory'] },
      { language: 'ts', files: 2, sources: ['codebase-memory'] }
    ])
  })

  it('designs.languages scopes the coverage, as it scopes everything else', async () => {
    const answer = await callersOf({ languages: ['go'], open: scripted({ 'agent-lsp': { callers: answering([]) } }) })
    // The scripted sources serve TypeScript only, which is out of scope here.
    expect(answer.coverage).toEqual([{ language: 'go', files: 1, sources: [] }])
  })

  it('a symbol nobody finds, in a tree with a language no source serves, is unverified rather than absent', async () => {
    const missing: Answer<Caller> = { ok: true, found: false, target: undefined, rows: [], stale: [] }
    const answer = await callersOf({
      open: scripted({ 'agent-lsp': { callers: missing }, 'codebase-memory': { callers: missing } })
    })
    expect(answer.found).toBe(false)
    expect(answer.unverified).toEqual([
      {
        reason: 'no source serves go: a symbol there would not be found',
        verifiedBy: 'a source for go in designs.sources in krudo.config.ts'
      }
    ])
  })

  it('a symbol nobody finds in a tree every language of which is served is absent, and that is an answer', async () => {
    const missing: Answer<Caller> = { ok: true, found: false, target: undefined, rows: [], stale: [] }
    const answer = await callersOf({
      files: ['src/app/cart.ts'],
      open: scripted({ 'agent-lsp': { callers: missing }, 'codebase-memory': { callers: missing } })
    })
    expect(answer.found).toBe(false)
    expect(answer.unverified).toEqual([])
    expect(answer.failed.map((f) => f.source)).toEqual(['agent-lsp', 'codebase-memory'])
    expect(answer.sources.map((s) => s.source)).toEqual(['agent-lsp', 'codebase-memory'])
  })

  it('every source records what it was asked, at which revision, and a digest of its own rows: the same rows the same digest', async () => {
    const rows = [caller('src/app/order.ts', 'checkout', 7), caller('src/app/cart.ts', 'render', 12)]
    const first = await callersOf({
      open: scripted({
        'agent-lsp': { callers: answering(rows) },
        'codebase-memory': { callers: answering([rows[1]!, rows[0]!]) }
      })
    })
    expect(first.sources).toEqual([
      { source: 'agent-lsp', query: 'callers total', revision: head, digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { source: 'codebase-memory', query: 'callers total', revision: head, digest: first.sources[0]!.digest }
    ])
    const changed = await callersOf({
      revision: 'none',
      wanted: 'none',
      open: scripted({ 'agent-lsp': { callers: answering([rows[0]!, caller('x.ts', 'other')]) } })
    })
    const none = createHash('sha256').update('[]').digest('hex')
    expect(changed.sources).toEqual([
      {
        source: 'agent-lsp',
        query: 'callers total',
        revision: 'none',
        digest: expect.stringMatching(/^[0-9a-f]{64}$/)
      },
      // A source that looked and found nothing is on the record, with the digest of no rows.
      { source: 'codebase-memory', query: 'callers total', revision: 'none', digest: none }
    ])
    expect(changed.sources[0]!.digest).not.toBe(first.sources[0]!.digest)
  })

  it('a question asked of nothing is a usage error before any source is opened', async () => {
    const open = scripted({})
    await expect(
      ask<CallerRow>({
        root,
        files,
        revision: head,
        wanted: head,
        configured: [lsp],
        languages: undefined,
        question: 'callers',
        target: '',
        open
      })
    ).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
  })

  it('every source opened is closed when the question is done', async () => {
    const closed: Array<string> = []
    await callersOf({
      open: scripted({ 'agent-lsp': { callers: answering([]) }, 'codebase-memory': { callers: answering([]) } }, closed)
    })
    expect(closed).toEqual(['agent-lsp', 'codebase-memory'])
  })
})

describe('the real opener: a configured source started, pointed at the root, asked, and stopped', () => {
  it('both stubs answer the same callers, and both processes are gone afterwards', async () => {
    const dir = scratch()
    write(
      dir,
      'src/app/cart.ts',
      '// The sum of a cart.\n\nexport const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n'
    )
    write(
      dir,
      'src/app/checkout.ts',
      "import { total } from './cart.js'\n\nexport function checkout(cart: string[]) {\n  return total(cart) + 1\n}\n"
    )
    write(
      dir,
      'src/app/render.tsx',
      "import { total } from './cart.js'\n\nexport function render(cart: string[]) {\n  const sum = total(cart)\n  return <p>{sum}</p>\n}\n"
    )
    const lspFile = answersFile(agentLspAnswers())
    const graphFile = answersFile(
      codebaseMemoryAnswers({
        query_graph: {
          result: {
            columns: ['name', 'file', 'line'],
            rows: [
              ['checkout', 'src/app/checkout.ts', '1'],
              ['render', 'src/app/render.tsx', '1']
            ],
            returned: 2,
            total: 2,
            total_relation: 'eq',
            has_more: false,
            truncated: false
          }
        }
      })
    )
    const configured: ReadonlyArray<ConfiguredSource> = [
      { kind: 'agentLsp', source: stdioCommand('agent-lsp', lspFile) },
      { kind: 'codebaseMemory', source: stdioCommand('codebase-memory', graphFile) }
    ]
    const answer = await ask<CallerRow>({
      root: dir,
      files: ['src/app/cart.ts', 'src/app/checkout.ts', 'src/app/render.tsx'],
      revision: 'none',
      wanted: 'none',
      configured,
      languages: undefined,
      question: 'callers',
      target: 'total',
      open: openConfigured
    })
    expect(answer.rows.map((row) => `${row.path}:${row.line}:${row.name}`)).toEqual([
      'src/app/checkout.ts:7:checkout',
      'src/app/render.tsx:12:render',
      'src/app/render.tsx:21:render'
    ])
    expect(answer.rows.map((row) => row.source)).toEqual(['agent-lsp', 'agent-lsp', 'agent-lsp'])
    // The lines are the call sites for the language server and the declarations for the graph: not a disagreement.
    expect(answer.disagreements).toEqual([])
    expect(answer.sources.map((s) => [s.source, s.revision])).toEqual([
      ['agent-lsp', 'none'],
      ['codebase-memory', 'none']
    ])
    expect(answer.coverage).toEqual([{ language: 'ts', files: 3, sources: ['agent-lsp', 'codebase-memory'] }])
    expect(callsOf(lspFile)[0]).toEqual({ name: 'start_lsp', arguments: { root_dir: dir } })
    expect(callsOf(lspFile)[1]).toMatchObject({
      name: 'open_document',
      arguments: { file_path: expect.stringContaining(dir) }
    })
    expect(callsOf(graphFile)[0]).toEqual({ name: 'index_repository', arguments: { repo_path: dir } })
    const { readFileSync } = await import('node:fs')
    expect(alive(Number(readFileSync(`${lspFile}.pid`, 'utf8')))).toBe(false)
    expect(alive(Number(readFileSync(`${graphFile}.pid`, 'utf8')))).toBe(false)
  })
})

describe('staleness: a source that cannot confirm its answer is current (issue 25)', () => {
  it('an answer through a source that could not confirm freshness carries the staleness, named with its reason', async () => {
    const answer = await callersOf({
      open: scripted({ 'agent-lsp': { callers: answering([caller('src/app/order.ts', 'checkout')]) } }, [], {
        'agent-lsp': { stale: true, reason: 'no revision protocol' }
      })
    })
    expect(answer.rows.map((row) => row.source)).toEqual(['agent-lsp'])
    expect(answer.staleness).toEqual([{ source: 'agent-lsp', stale: true, reason: 'no revision protocol' }])
  })

  it('a source that confirmed freshness marks nothing: the field is absent', async () => {
    const answer = await callersOf({
      open: scripted(
        {
          'agent-lsp': { callers: answering([caller('src/app/order.ts', 'checkout')]) },
          'codebase-memory': { callers: answering([caller('src/app/cart.ts', 'render')]) }
        },
        [],
        { 'agent-lsp': { stale: false } }
      )
    })
    expect(answer.rows.map((row) => row.source)).toEqual(['agent-lsp'])
    expect('staleness' in answer).toBe(false)
  })

  it('the early returns — no source, another revision — carry no staleness field', async () => {
    expect('staleness' in (await callersOf({ configured: [] }))).toBe(false)
    expect('staleness' in (await callersOf({ wanted: other, open: scripted({}) }))).toBe(false)
  })
})

describe('asking in a session (issue 25)', () => {
  afterEach(async () => {
    await closeAllSessionSources()
    delete process.env['KRUDO_SESSION']
    delete process.env['KRUDO_SESSION_ID']
  })

  const REUSED_REASON =
    'the answer came through a connection an earlier question opened, and agent-lsp has no revision protocol to confirm it is current'

  /** A scratch tree with both stub sources, as a session asks its questions of. */
  const sessionProject = (): {
    dir: string
    lspFile: string
    graphFile: string
    configured: ReadonlyArray<ConfiguredSource>
  } => {
    const dir = scratch()
    write(
      dir,
      'src/app/cart.ts',
      '// The sum of a cart.\n\nexport const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n'
    )
    write(
      dir,
      'src/app/checkout.ts',
      "import { total } from './cart.js'\n\nexport function checkout(cart: string[]) {\n  return total(cart) + 1\n}\n"
    )
    write(
      dir,
      'src/app/render.tsx',
      "import { total } from './cart.js'\n\nexport function render(cart: string[]) {\n  const sum = total(cart)\n  return <p>{sum}</p>\n}\n"
    )
    const lspFile = answersFile(agentLspAnswers())
    const graphFile = answersFile(
      codebaseMemoryAnswers({
        query_graph: {
          result: {
            columns: ['name', 'file', 'line'],
            rows: [
              ['checkout', 'src/app/checkout.ts', '1'],
              ['render', 'src/app/render.tsx', '1']
            ],
            returned: 2,
            total: 2,
            total_relation: 'eq',
            has_more: false,
            truncated: false
          }
        }
      })
    )
    return {
      dir,
      lspFile,
      graphFile,
      configured: [
        { kind: 'agentLsp', source: stdioCommand('agent-lsp', lspFile) },
        { kind: 'codebaseMemory', source: stdioCommand('codebase-memory', graphFile) }
      ]
    }
  }

  it('openConfigured through sourceFor: two questions, one start; the reused agent-lsp answer marks staleness, a fresh open and the graph do not', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'evidence-open'
    const { dir, lspFile, graphFile, configured } = sessionProject()
    const options = {
      root: dir,
      files: ['src/app/cart.ts', 'src/app/checkout.ts', 'src/app/render.tsx'],
      revision: 'none',
      wanted: 'none',
      configured,
      languages: undefined,
      question: 'callers' as const,
      target: 'total',
      open: openConfigured
    }
    const first = await ask<CallerRow>(options)
    const second = await ask<CallerRow>(options)
    // Both questions answer, from the one process each: the second reused the session's connections.
    const rows = ['src/app/checkout.ts:checkout', 'src/app/render.tsx:render', 'src/app/render.tsx:render']
    expect(first.rows.map((row) => `${row.path}:${row.name}`)).toEqual(rows)
    expect(second.rows.map((row) => `${row.path}:${row.name}`)).toEqual(rows)
    expect(callsOf(lspFile).filter((call) => call.name === 'start_lsp')).toHaveLength(1)
    expect(processesOf(lspFile)).toBe(1)
    expect(processesOf(graphFile)).toBe(1)
    // The first question opened both sources: nothing could be doubted, so no staleness.
    expect('staleness' in first).toBe(false)
    // The second answered through connections an earlier question opened: agent-lsp cannot prove its answer
    // is current, the graph's index check can.
    expect(second.staleness).toEqual([{ source: 'agent-lsp', stale: true, reason: REUSED_REASON }])
    // The ask loop closed nothing: the session owns the connections, and stops them here.
    const { readFileSync } = await import('node:fs')
    const lspPid = Number(readFileSync(`${lspFile}.pid`, 'utf8'))
    const graphPid = Number(readFileSync(`${graphFile}.pid`, 'utf8'))
    await closeAllSessionSources()
    await until(() => !alive(lspPid) && !alive(graphPid))
  })

  it('ask without an injected opener: the same reuse, and the same staleness the verbs surface', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'evidence-ask'
    const { dir, lspFile, configured } = sessionProject()
    const options = {
      root: dir,
      files: ['src/app/cart.ts', 'src/app/checkout.ts', 'src/app/render.tsx'],
      revision: 'none',
      wanted: 'none',
      configured,
      languages: undefined,
      question: 'callers' as const,
      target: 'total'
    }
    const first = await ask<CallerRow>(options)
    const second = await ask<CallerRow>(options)
    expect(first.staleness).toBeUndefined()
    expect(second.staleness).toEqual([{ source: 'agent-lsp', stale: true, reason: REUSED_REASON }])
    expect(callsOf(lspFile).filter((call) => call.name === 'start_lsp')).toHaveLength(1)
    await closeAllSessionSources()
  })
})
