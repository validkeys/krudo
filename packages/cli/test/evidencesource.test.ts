import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commands, main, verbs } from '../src/index.js'
import type { StaleSource } from '../src/evidencefacts.js'
import {
  evidenceCallers,
  evidenceCallersVerb,
  type CallersResult,
  evidenceImplementations,
  evidenceImplementationsVerb,
  type ImplementationsResult,
  evidenceSearch,
  evidenceSearchVerb,
  type CallerRow,
  callersText,
  implementationsText,
  searchByText,
  type SearchResult
} from '../src/evidencesource.js'
import { agentLspAnswers, answersFile, codebaseMemoryAnswers, rmdirs, scratch, write } from './sourcestub.js'
import { clearAutoSourcesCache } from '../src/sources.js'

// ---------------------------------------------------------------------------
// A TypeScript project with two stub sources named in krudo.config.ts
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  rmdirs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  // A detected answer is cached per root for the process; each test probes its own root afresh.
  clearAutoSourcesCache()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch2 = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const FILES: ReadonlyArray<readonly [string, string]> = [
  [
    'src/app/cart.ts',
    '// The sum of a cart.\n\nexport const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n'
  ],
  [
    'src/app/checkout.ts',
    "import { total } from './cart.js'\n\nexport function checkout(cart: string[]) {\n  return total(cart) + 1\n}\n"
  ],
  [
    'src/app/render.tsx',
    "import { total } from './cart.js'\n\nexport function render(cart: string[]) {\n  const sum = total(cart)\n  return <p>{sum}</p>\n}\n"
  ],
  ['src/app/order.ts', 'export interface Order {\n  id: string\n}\n'],
  ['src/app/store.ts', 'export interface Store {\n  get(): string[]\n}\n'],
  [
    'src/app/memory-store.ts',
    "import { Store } from './store.js'\n\nconst empty: string[] = []\n\n// Keeps the whole cart in memory.\n\nexport class MemoryStore implements Store {\n  get(): string[] {\n    return empty\n  }\n}\n"
  ],
  ['README.md', '# hi\n']
]

interface Project {
  readonly root: string
  readonly head: string
  /** Configures the stub sources: one, the other, or both, agreeing, differing or finding nothing. */
  readonly configure: (options?: {
    lsp?: boolean
    graph?: boolean
    languages?: ReadonlyArray<string>
    answers?: 'agree' | 'differ' | 'missing'
  }) => void
}

/** A git repository on `main` with the fixture files and a commit, whose sources answer from canned results. */
const project = (): Project => {
  const root = scratch2('krudo-evidence-source-')
  git(root, 'init', '-q', '-b', 'main')
  for (const [path, text] of FILES) write(root, path, text)
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
  const head = git(root, 'rev-parse', 'HEAD')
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
  const otherFile = answersFile(
    codebaseMemoryAnswers({
      // The graph sees a caller the language server does not, and misses one it has.
      query_graph: {
        result: {
          columns: ['name', 'file', 'line'],
          rows: [
            ['checkout', 'src/app/checkout.ts', '1'],
            ['audit', 'src/app/audit.ts', '1']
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
  const missingFile = answersFile(agentLspAnswers({ go_to_symbol: { result: [] } }))
  const configure = (
    options: {
      lsp?: boolean
      graph?: boolean
      languages?: ReadonlyArray<string>
      answers?: 'agree' | 'differ' | 'missing'
    } = {}
  ) => {
    const command = (name: string, file: string) =>
      JSON.stringify({
        command: process.execPath,
        args: [join(import.meta.dirname, 'fixtures/sources/stdio.mjs'), name, file]
      })
    const lsp = options.lsp !== false
    const graph = options.graph !== false
    const sources = [
      ...(lsp ? [`agentLsp: ${command('agent-lsp', options.answers === 'missing' ? missingFile : lspFile)}`] : []),
      ...(graph
        ? [`codebaseMemory: ${command('codebase-memory', options.answers === 'differ' ? otherFile : graphFile)}`]
        : [])
    ]
    const designs = [
      ...(sources.length > 0 ? [`sources: { ${sources.join(', ')} }`] : []),
      ...(options.languages !== undefined ? [`languages: ${JSON.stringify(options.languages)}`] : [])
    ]
    write(
      root,
      'krudo.config.ts',
      `export default { runners: [],${designs.length > 0 ? ` designs: { ${designs.join(', ')} }` : ''} }\n`
    )
  }
  return { root, head, configure }
}

const short = (sha: string): string => sha.slice(0, 7)

/** A fake executable of this name in the root's own .bin, so a probe finds it without anything being spawned. */
const fakeBin = (root: string, name: string): void => {
  const bin = join(root, 'node_modules', '.bin', name)
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
}

/** Runs with PATH pointed at the root's own .bin, so a probe finds exactly what the test faked and none of this machine's tools. */
const withRootBin = async <T>(root: string, run: () => Promise<T>): Promise<T> => {
  const real = process.env['PATH']
  process.env['PATH'] = join(root, 'node_modules', '.bin')
  try {
    return await run()
  } finally {
    process.env['PATH'] = real
  }
}

// ---------------------------------------------------------------------------
// sources: 'auto' (issue 113): the verbs resolve the sentinel before they ask
// ---------------------------------------------------------------------------

describe("sources: 'auto' (issue 113)", () => {
  it('evidence search asks the source that auto detection configured, so the verb got past resolution', async () => {
    const { root } = project()
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { sources: 'auto' } }\n")
    write(root, 'tsconfig.json', '{ "compilerOptions": {} }\n')
    fakeBin(root, 'typescript-language-server')
    const answer = await withRootBin(root, () => evidenceSearchVerb.run(['--json', '--root', root, 'zzz'], root))
    expect(answer.exit).toBe(1)
    const result = answer.result as SearchResult
    // The fake binary is no MCP server: the question was asked of the detected language server, and it says so.
    expect(result.failed.map((f) => f.source)).toEqual(['agent-lsp'])
    expect(result.unverified[0]?.reason).toContain('no source answered: agent-lsp did not answer')
  })

  it("evidence search on a root where nothing is detected answers with the hint that names sources: 'auto' first", async () => {
    const { root } = project()
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { sources: 'auto' } }\n")
    // Nothing is detected, so the diagnostic would fire; the spy keeps it quiet.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const answer = await withRootBin(root, () => evidenceSearchVerb.run(['--json', '--root', root, 'zzz'], root))
    const result = answer.result as SearchResult
    // The zero-config option leads, and the explicit forms are still named.
    expect(result.next).toContain("sources: 'auto'")
    expect(result.next).toContain('Configure a source in krudo.config.ts: designs.sources = { agentLsp')
    expect(result.next).toContain('with both, the language server wins a disagreement.')
  })
})

// ---------------------------------------------------------------------------
// evidence callers
// ---------------------------------------------------------------------------

describe('krudo evidence callers: the answer', () => {
  it('gives every caller with where it is and who makes it, the target, the coverage and the record of the source', async () => {
    const { root, head, configure } = project()
    configure({ graph: false })
    const answer = await evidenceCallersVerb.run(['--json', '--root', root, 'total'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as CallersResult
    expect(result).toEqual({
      symbol: 'total',
      found: true,
      target: { path: 'src/app/cart.ts', line: 3, column: 14 },
      callers: [
        {
          path: 'src/app/checkout.ts',
          line: 7,
          column: 11,
          name: 'checkout',
          kind: 'call',
          source: 'agent-lsp',
          test: false
        },
        {
          path: 'src/app/render.tsx',
          line: 12,
          column: 5,
          name: 'render',
          kind: 'call',
          source: 'agent-lsp',
          test: false
        },
        {
          path: 'src/app/render.tsx',
          line: 21,
          column: 5,
          name: 'render',
          kind: 'call',
          source: 'agent-lsp',
          test: false
        }
      ],
      disagreements: [],
      failed: [],
      unverified: [],
      coverage: [{ language: 'ts', files: 7, sources: ['agent-lsp'] }],
      sources: [
        { source: 'agent-lsp', query: 'callers total', revision: head, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }
      ],
      next: 'The callers are the blast radius of total: change what it promises with them in mind.',
      report: ''
    })
    expect(answer.diagnostics).toEqual([])
  })

  it('the text names the symbol, the target, each caller, the sources, the coverage and next', async () => {
    const { root, head, configure } = project()
    configure({ graph: false })
    const { text } = await evidenceCallersVerb.run(['--root', root, 'total'], root)
    expect(text.split('\n')).toEqual([
      'callers of total: 3 call sites per agent-lsp',
      '',
      '  target                    src/app/cart.ts:3:14',
      '',
      '  src/app/checkout.ts:7:11  checkout',
      '  src/app/render.tsx:12:5   render',
      '  src/app/render.tsx:21:5   render',
      '',
      `sources: agent-lsp at ${short(head)} (callers total)`,
      'coverage: ts 7 files (agent-lsp)',
      '',
      'next: The callers are the blast radius of total: change what it promises with them in mind.'
    ])
  })

  it('without a source the answer is unverified and names what would verify it; the exit is 1', async () => {
    const { root, configure } = project()
    configure({ lsp: false, graph: false })
    const answer = await evidenceCallersVerb.run(['--json', '--root', root, 'total'], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as CallersResult
    expect(result.found).toBe(false)
    expect(result.unverified).toEqual([
      {
        reason: 'no source is configured',
        verifiedBy:
          'add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.'
      }
    ])
    expect(result.coverage).toEqual([{ language: 'ts', files: 7, sources: [] }])
    // The zero-config option leads (issue 113), and both kinds of source are still named, as the help states them.
    expect(result.next).toBe(
      "Set designs.sources: 'auto' in krudo.config.ts to detect a source from the project; or configure one " +
        'explicitly: Configure a source in krudo.config.ts: designs.sources = { agentLsp: { command: ' +
        "'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] } } for language " +
        "servers, or { codebaseMemory: { command: 'codebase-memory-mcp' } } for a graph; with both, the language " +
        'server wins a disagreement. A workspace on TypeScript 7 has no tsserver.js, so typescript-language-server needs a TS 6 tsserver-path — see CONTRIBUTING.md.'
    )
    expect(answer.text.split('\n')[0]).toBe('callers of total: nothing could verify it')
    expect(answer.text).toContain('unverified: no source is configured. To verify: add designs.sources')
  })

  it('--rev at the head is the default answer; another revision is stale, an unknown one is a usage error', async () => {
    const { root, head, configure } = project()
    configure({ graph: false })
    expect((await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'HEAD'], root)).exit).toBe(0)
    expect((await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', head], root)).exit).toBe(0)

    git(root, 'commit', '-q', '--allow-empty', '-m', 'second')
    const answer = await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', head], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as CallersResult
    expect(result.unverified).toEqual([
      {
        reason: `stale: the sources answer for the working tree at ${short(git(root, 'rev-parse', 'HEAD'))}, not for ${short(head)}`,
        verifiedBy: `krudo evidence callers <symbol> at ${short(git(root, 'rev-parse', 'HEAD'))}, the head, or a worktree checked out at ${short(head)}`
      }
    ])
    expect(answer.text).toContain('unverified: stale: the sources answer for the working tree')

    const unknown = await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'nope'], root)
    expect(unknown.exit).toBe(2)
    expect(unknown.diagnostics.join('\n')).toContain('unknown revision "nope"')
  })

  it('--rev takes what git takes: a branch, a relative name such as HEAD~1 or HEAD^, or a sha', async () => {
    const { root, head, configure } = project()
    configure({ graph: false })
    git(root, 'branch', '-q', 'before')
    expect((await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'main'], root)).exit).toBe(0)
    git(root, 'commit', '-q', '--allow-empty', '-m', 'second')
    expect((await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'before'], root)).exit).toBe(1)
    const relative = await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'HEAD~1'], root)
    expect(relative.exit).toBe(1)
    expect((relative.result as CallersResult).unverified[0]?.reason).toContain(`not for ${short(head)}`)
    const caret = await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'HEAD^'], root)
    expect(caret.exit).toBe(1)
    expect((caret.result as CallersResult).unverified[0]?.reason).toContain(`not for ${short(head)}`)
    const shell = await evidenceCallersVerb.run(['--json', '--root', root, 'total', '--rev', 'main; rm -rf /'], root)
    expect(shell.exit).toBe(2)
    // The one refusal message, word for word what rule lint's --baseline answers.
    expect(shell.diagnostics.join('\n')).toContain('not a revision: "main; rm -rf /"')
  })

  it('a source that cannot be reached does not answer, the other one does, and the text says so', async () => {
    const { root } = project()
    write(
      root,
      'krudo.config.ts',
      "export default { runners: [], designs: { sources: { agentLsp: { command: 'no-such-source-binary' }, codebaseMemory: { command: 'no-such-source-binary' } } } }\n"
    )
    const answer = await evidenceCallersVerb.run(['--root', root, 'total'], root)
    expect(answer.exit).toBe(1)
    expect((answer.result as CallersResult).failed.map((f) => f.source)).toEqual(['agent-lsp', 'codebase-memory'])
    expect(answer.text).toContain('agent-lsp did not answer: could not start no-such-source-binary')
    expect(answer.text).toContain('unverified: no source answered')
  })

  it('the graph names callers and a language server names call sites, and the text says which', async () => {
    const { root, configure } = project()
    configure({ answers: 'missing' })
    const answer = await evidenceCallersVerb.run(['--root', root, 'total'], root)
    expect(answer.exit).toBe(0)
    expect(answer.text.split('\n')[0]).toBe('callers of total: 2 callers per codebase-memory')
    expect(answer.text).toContain('agent-lsp did not answer: found no symbol named total')
  })

  it('a disagreement names only the side that said something beyond the other', () => {
    const row = (name: string, line: number): CallerRow => ({
      path: 'src/app/order.ts',
      line,
      column: 2,
      name,
      kind: 'call',
      source: 'agent-lsp',
      test: false
    })
    const basis: CallersResult = {
      symbol: 'total',
      callers: [],
      found: true,
      disagreements: [],
      target: { path: 'src/app/cart.ts', line: 3, column: 14 },
      failed: [],
      unverified: [],
      coverage: [],
      sources: [],
      next: '',
      report: ''
    }
    const oneSided = callersText({
      ...basis,
      callers: [row('checkout', 7), row('render', 12)],
      disagreements: [
        { here: 'agent-lsp', other: 'codebase-memory', onlyHere: [], onlyThere: ['src/app/audit.ts:audit'] }
      ]
    })
    expect(oneSided).toContain('disagreement with codebase-memory: only codebase-memory has src/app/audit.ts:audit')
    expect(oneSided).not.toContain('only agent-lsp has')
    const otherSided = callersText({
      ...basis,
      callers: [row('checkout', 7)],
      disagreements: [
        { here: 'agent-lsp', other: 'codebase-memory', onlyHere: ['src/app/render.tsx:renderTotal'], onlyThere: [] }
      ]
    })
    expect(otherSided).toContain('disagreement with codebase-memory: only agent-lsp has src/app/render.tsx:renderTotal')
    expect(otherSided).not.toContain('only codebase-memory has')
  })

  it('when the two sources disagree the language server answers and the disagreement is in the result and the text', async () => {
    const { root, configure } = project()
    configure({ answers: 'differ' })
    const answer = await evidenceCallersVerb.run(['--json', '--root', root, 'total'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as CallersResult
    expect(result.callers.map((row) => row.source)).toEqual(['agent-lsp', 'agent-lsp', 'agent-lsp'])
    expect(result.disagreements).toEqual([
      {
        here: 'agent-lsp',
        other: 'codebase-memory',
        onlyHere: ['src/app/render.tsx:render'],
        onlyThere: ['src/app/audit.ts:audit']
      }
    ])
    expect(result.sources.map((s) => s.source)).toEqual(['agent-lsp', 'codebase-memory'])
    expect(answer.text).toContain(
      'disagreement with codebase-memory: only agent-lsp has src/app/render.tsx:render; only codebase-memory has src/app/audit.ts:audit'
    )
    expect(answer.text).toContain(
      `sources: agent-lsp at ${short(git(root, 'rev-parse', 'HEAD'))} (callers total) · codebase-memory at ${short(git(root, 'rev-parse', 'HEAD'))} (callers total)`
    )
  })

  it('a symbol no source knows is found: false, exit 1, and the text points at search', async () => {
    const { root, configure } = project()
    configure({ graph: false, answers: 'missing' })
    const answer = await evidenceCallersVerb.run(['--root', root, 'nope'], root)
    expect(answer.exit).toBe(1)
    expect((answer.result as CallersResult).found).toBe(false)
    expect(answer.text).toContain('No source knows a symbol named nope.')
    expect(answer.text).toContain('krudo evidence search "nope"')
  })

  it('usage: no symbol, two, a bad option; a target in a language outside designs.languages; a config that does not read', async () => {
    const { root, configure } = project()
    configure({ graph: false })
    const usage = async (args: ReadonlyArray<string>, expected: string): Promise<void> => {
      const answer = await evidenceCallersVerb.run(['--root', root, ...args], root)
      expect(answer.exit, answer.diagnostics.join('\n')).toBe(2)
      expect(answer.diagnostics.join('\n')).toContain(expected)
      expect(answer.text).toBe('')
    }
    await usage([], 'evidence callers takes one symbol')
    await usage(['a', 'b'], 'evidence callers takes one symbol')
    await usage(['total', '--nope'], '--nope')

    // The tree is TypeScript only: an allowlist without it is refused before any source is started.
    configure({ graph: false, languages: ['go'] })
    await usage(
      ['total'],
      'designs.languages in krudo.config.ts names go, and no file under the krudo root is written in it: nothing could be asked'
    )

    // With a file of the allowlisted language in the tree, the question is asked; a target in another language is then refused.
    write(root, 'cmd/main.go', 'package main\n\nfunc main() {}\n')
    configure({ graph: false, languages: ['go'] })
    await usage(['total'], 'ts is outside designs.languages in krudo.config.ts (go)')
  })

  it('designs.languages that names no language of the tree is a usage error before any source is started (UAT finding 1)', async () => {
    // The tree is TypeScript only: with designs.languages: ['go'] there is nothing a source could be asked,
    // so the verb refuses before it starts one. The source here is a command that does not exist: starting it
    // would be a failure to report, and none is.
    const { root } = project()
    write(
      root,
      'krudo.config.ts',
      "export default { runners: [], designs: { languages: ['go'], sources: { agentLsp: { command: 'no-such-source-binary' } } } }\n"
    )
    for (const verb of [evidenceCallersVerb, evidenceImplementationsVerb]) {
      const answer = await verb.run(['--json', '--root', root, 'total'], root)
      expect(answer.exit, verb.name).toBe(2)
      expect(answer.diagnostics.join('\n'), verb.name).toBe(
        'krudo: designs.languages in krudo.config.ts names go, and no file under the krudo root is written in it: nothing could be asked'
      )
      expect(answer.result.failed, verb.name).toEqual([])
    }
    // A search still reads the files of the krudo root, which have no language to scope. Its symbols would come
    // from a source asked about the tree, and no file of the tree is in scope: so no source is started, the
    // symbols are unverified, and the exit is 1 (the UAT's re-test).
    const other = project()
    other.configure({ graph: false, languages: ['go'] })
    const search = await evidenceSearchVerb.run(['--json', '--root', other.root, 'cart'], other.root)
    expect(search.exit).toBe(1)
    const found = search.result as SearchResult
    expect(found.files.map((file) => file.path)).toContain('src/app/cart.ts')
    // Nothing of the tree could be asked, and the files were found.
    expect([found.symbols, found.found, found.sources, found.coverage]).toEqual([[], true, [], []])
    expect(found.unverified).toEqual([
      {
        reason:
          'designs.languages in krudo.config.ts names go, and no file under the krudo root is written in it: nothing could be asked',
        verifiedBy: 'designs.languages in krudo.config.ts naming a language a file under the krudo root is written in'
      }
    ])
    expect(found.next).toBe(
      'Set designs.languages in krudo.config.ts to a language of this repository, then run krudo evidence search cart again.'
    )
    // No language is in scope, and the coverage line says so rather than printing nothing.
    expect(search.text).toContain('coverage: nothing in scope')
    expect(search.text.split('\n')[2]).toBe(
      'unverified: designs.languages in krudo.config.ts names go, and no file under the krudo root is written in it: nothing could be asked. To verify: designs.languages in krudo.config.ts naming a language a file under the krudo root is written in'
    )
  })

  it('a config that cannot be loaded is a usage error before any source is started', async () => {
    // A fresh project: a module is loaded once per process, so a config rewritten in place would still read.
    const { root } = project()
    write(root, 'krudo.config.ts', 'export default 7\n')
    const answer = await evidenceCallersVerb.run(['--root', root, 'total'], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('krudo.config.ts could not be loaded')
  })

  it('a source in designs.sources that names both a command and a url is a usage error', async () => {
    const { root } = project()
    write(
      root,
      'krudo.config.ts',
      "export default { runners: [], designs: { sources: { agentLsp: { command: 'agent-lsp', url: 'http://127.0.0.1:8080/mcp' } } } }\n"
    )
    const answer = await evidenceCallersVerb.run(['--root', root, 'total'], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain(
      'designs.sources.agentLsp in krudo.config.ts names a command and a url'
    )
  })

  it('prints nothing itself and writes nothing (P4)', async () => {
    const { root, configure } = project()
    configure({ graph: false })
    const before = readdirSync(root, { recursive: true }).sort()
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await evidenceCallersVerb.run(['--json', '--root', root, 'total'], root)
    await evidenceCallersVerb.run(['--root', root, 'total'], root)
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before)
  })
})

// ---------------------------------------------------------------------------
// evidence implementations
// ---------------------------------------------------------------------------

describe('krudo evidence implementations: the answer', () => {
  it('gives every type that implements the interface, with where it is and who said so', async () => {
    const { root, head, configure } = project()
    configure({ graph: false })
    const answer = await evidenceImplementationsVerb.run(['--json', '--root', root, 'Store'], root)
    expect(answer.exit).toBe(0)
    expect(answer.result as ImplementationsResult).toEqual({
      interface: 'Store',
      found: true,
      target: { path: 'src/app/memory-store.ts', line: 7, column: 14 },
      implementations: [
        { path: 'src/app/memory-store.ts', line: 7, column: 14, name: 'MemoryStore', source: 'agent-lsp' }
      ],
      disagreements: [],
      failed: [],
      unverified: [],
      coverage: [{ language: 'ts', files: 7, sources: ['agent-lsp'] }],
      sources: [
        {
          source: 'agent-lsp',
          query: 'implementations Store',
          revision: head,
          digest: expect.stringMatching(/^[0-9a-f]{64}$/)
        }
      ],
      next: 'Change the interface with every implementation in mind, or krudo evidence search "Store" finds where else it is named.',
      report: ''
    })
    expect(answer.text).toContain('implementations of Store: 1 type per agent-lsp')
    expect(answer.text).toContain('  src/app/memory-store.ts:7:14  MemoryStore')
  })

  it('the same usage and the same unverified answers as callers; --rev is not its option', async () => {
    const { root, configure } = project()
    configure({ graph: false })
    const none = await evidenceImplementationsVerb.run(['--json', '--root', root], root)
    expect(none.exit).toBe(2)
    expect(none.diagnostics.join('\n')).toContain('evidence implementations takes one interface')
    const rev = await evidenceImplementationsVerb.run(['--root', root, 'Store', '--rev', 'HEAD'], root)
    expect(rev.exit).toBe(2)
    expect(rev.diagnostics.join('\n')).toContain('--rev')
  })
})

// ---------------------------------------------------------------------------
// evidence search
// ---------------------------------------------------------------------------

describe('krudo evidence search: the answer', () => {
  it('gives the symbols the sources find and the files of the krudo root that match, with no model', async () => {
    const { root, head, configure } = project()
    configure({ graph: false })
    const answer = await evidenceSearchVerb.run(['--json', '--root', root, 'ord'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as SearchResult
    expect(result.symbols).toEqual([
      { name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 3, column: 14, source: 'agent-lsp' },
      { name: 'Order', kind: 'class', path: 'src/app/order.ts', line: 4, column: 1, source: 'agent-lsp' }
    ])
    expect(result.files).toEqual([{ path: 'src/app/order.ts', score: expect.any(Number) }])
    expect(result.unverified).toEqual([])
    expect(result.coverage).toEqual([{ language: 'ts', files: 7, sources: ['agent-lsp'] }])
    expect(result.sources).toEqual([
      { source: 'agent-lsp', query: 'search ord', revision: head, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ])
    expect(result.report).toBe('')
    expect(result.next).toContain('krudo evidence callers')
  })

  it('a fuzzy or partial name finds a file; several words must all be in the path', async () => {
    const { root, configure } = project()
    configure({ graph: false })
    const partial = (await evidenceSearchVerb.run(['--json', '--root', root, 'memor'], root)).result as SearchResult
    expect(partial.files.map((file) => file.path)).toEqual(['src/app/memory-store.ts'])
    const two = (await evidenceSearchVerb.run(['--json', '--root', root, 'app store'], root)).result as SearchResult
    expect(two.files.map((file) => file.path)).toEqual(['src/app/store.ts', 'src/app/memory-store.ts'])
    const none = (await evidenceSearchVerb.run(['--json', '--root', root, 'zzzz'], root)).result as SearchResult
    expect(none.files).toEqual([])
    // The stub answers every symbol query with its two symbols; the files are krudo's own reading.
    expect(none.symbols.map((symbol) => symbol.name)).toEqual(['total', 'Order'])
  })

  it('a query no symbol answers: without a source the files are still searched, the symbols are unverified, and the exit is 1', async () => {
    const { root, configure } = project()
    configure({ lsp: false, graph: false })
    const answer = await evidenceSearchVerb.run(['--root', root, 'ord'], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as SearchResult
    expect(result.files).toEqual([{ path: 'src/app/order.ts', score: expect.any(Number) }])
    expect(result.symbols).toEqual([])
    expect(result.unverified).toEqual([
      {
        reason: 'no source is configured',
        verifiedBy:
          'add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.'
      }
    ])
    expect(answer.text).toContain('unverified: no source is configured')
  })

  it('without a source the symbols are read in process: found, exit 0, and next says a call site still needs a source', async () => {
    const { root, configure } = project()
    configure({ lsp: false, graph: false })
    const answer = await evidenceSearchVerb.run(['--json', '--root', root, 'total'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as SearchResult
    expect(result.symbols).toEqual([
      { name: 'total', kind: 'constant', path: 'src/app/cart.ts', line: 3, source: 'oxc' }
    ])
    expect(result.found).toBe(true)
    // Nothing was left unverified: the table answered for the symbols itself.
    expect(result.unverified).toEqual([])
    expect(result.files).toEqual([])
    expect(answer.text.split('\n')[0]).toBe('search "total": 1 symbol · 0 files in process')
    const next = result.next
    expect(next).toBe(
      'Symbols read in process: krudo read them itself. A call site still needs a source — Configure a source in krudo.config.ts: ' +
        "designs.sources = { agentLsp: { command: 'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] } } for language " +
        "servers, or { codebaseMemory: { command: 'codebase-memory-mcp' } } for a graph."
    )
    expect(next.split('\n').length).toBe(1)
  })

  it('a go file in the tree is read by the tree-sitter grammar, and the row says so', async () => {
    const { root, configure } = project()
    write(root, 'cmd/main.go', 'package main\n\nfunc main() {}\n')
    configure({ lsp: false, graph: false })
    const answer = await evidenceSearchVerb.run(['--json', '--root', root, 'main'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as SearchResult
    expect(result.symbols).toEqual([
      { name: 'main', kind: 'function', path: 'cmd/main.go', line: 3, source: 'tree-sitter' }
    ])
    expect(result.found).toBe(true)
    expect(result.unverified).toEqual([])
  })

  it('with a source, its rows come first and the table adds only what they do not already name', async () => {
    const { root, configure } = project()
    configure({ graph: false })
    // The stub answers every query with total and Order; the table's own total hit is the same
    // (name, path, line) as the source's, so it is not repeated.
    const total = await evidenceSearchVerb.run(['--json', '--root', root, 'total'], root)
    expect(total.exit).toBe(0)
    expect((total.result as SearchResult).symbols).toEqual([
      { name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 3, column: 14, source: 'agent-lsp' },
      { name: 'Order', kind: 'class', path: 'src/app/order.ts', line: 4, column: 1, source: 'agent-lsp' }
    ])
    const checkout = await evidenceSearchVerb.run(['--json', '--root', root, 'checkout'], root)
    expect(checkout.exit).toBe(0)
    expect((checkout.result as SearchResult).symbols).toEqual([
      { name: 'total', kind: 'function', path: 'src/app/cart.ts', line: 3, column: 14, source: 'agent-lsp' },
      { name: 'Order', kind: 'class', path: 'src/app/order.ts', line: 4, column: 1, source: 'agent-lsp' },
      { name: 'checkout', kind: 'function', path: 'src/app/checkout.ts', line: 3, source: 'oxc' }
    ])
  })

  it('the text shows where each symbol came from, and says what was not read', async () => {
    const { root, configure } = project()
    write(root, 'src/App.vue', '<template>\n  <p>hi</p>\n</template>\n')
    configure({ lsp: false, graph: false })
    const answer = await evidenceSearchVerb.run(['--root', root, 'order'], root)
    expect(answer.exit).toBe(0)
    expect(answer.text.split('\n')).toEqual([
      'search "order": 1 symbol · 1 file in process',
      '',
      '  symbols:',
      '    Order  interface   src/app/order.ts:1  (oxc)',
      '    no grammar: vue single-file components are not read for symbols',
      '',
      '  files:',
      '    src/app/order.ts',
      '',
      'sources: none',
      'coverage: ts 7 files (no source)',
      '',
      'next: Symbols read in process: krudo read them itself. A call site still needs a source — Configure a source in krudo.config.ts: ' +
        "designs.sources = { agentLsp: { command: 'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] } } for language " +
        "servers, or { codebaseMemory: { command: 'codebase-memory-mcp' } } for a graph."
    ])
  })

  it('takes one query; --help says what it reads and that the root is relative to the current directory', async () => {
    const { root } = project()
    const none = await evidenceSearchVerb.run(['--root', root], root)
    expect(none.exit).toBe(2)
    expect(none.diagnostics.join('\n')).toContain('evidence search takes one query')
    const help = await evidenceSearchVerb.run(['--help'], process.cwd())
    expect(help.exit).toBe(0)
    for (const word of [
      'krudo evidence search',
      'relative to the current directory',
      'designs.sources',
      'No model',
      'Exit codes'
    ]) {
      expect(help.text, word).toContain(word)
    }
  })
})

// ---------------------------------------------------------------------------
// Staleness in the text (issue 25)
// ---------------------------------------------------------------------------

describe('a source that cannot confirm freshness in the text', () => {
  const staleness: ReadonlyArray<StaleSource> = [
    { source: 'agent-lsp', stale: true, reason: 'no revision protocol' },
    { source: 'codebase-memory', stale: true, reason: 'outside a repository' }
  ]

  /** The first caution line, and that it comes before the record names the sources. */
  const placed = (text: string): [number, number] => {
    const lines = text.split('\n')
    const first = lines.findIndex((line) => line.includes('could not confirm freshness'))
    const sources = lines.findIndex((line) => line.startsWith('sources:'))
    return [first, sources]
  }

  it('callersText prints one caution line per stale source, before the sources line', () => {
    const text = callersText({
      symbol: 'total',
      callers: [],
      found: true,
      target: undefined,
      disagreements: [],
      failed: [],
      unverified: [],
      coverage: [],
      sources: [],
      staleness,
      next: '',
      report: ''
    })
    expect(text).toContain('  agent-lsp could not confirm freshness: no revision protocol')
    expect(text).toContain('  codebase-memory could not confirm freshness: outside a repository')
    const [first, sources] = placed(text)
    expect(first).toBeGreaterThan(-1)
    expect(first).toBeLessThan(sources)
  })

  it('implementationsText prints the same caution lines, before the sources line', () => {
    const text = implementationsText({
      interface: 'Store',
      implementations: [],
      found: true,
      target: undefined,
      disagreements: [],
      failed: [],
      unverified: [],
      coverage: [],
      sources: [],
      staleness,
      next: '',
      report: ''
    })
    expect(text).toContain('  agent-lsp could not confirm freshness: no revision protocol')
    expect(text).toContain('  codebase-memory could not confirm freshness: outside a repository')
    const [first, sources] = placed(text)
    expect(first).toBeGreaterThan(-1)
    expect(first).toBeLessThan(sources)
  })

  it('searchByText prints the same caution lines, before the sources line', () => {
    const text = searchByText({
      query: 'total',
      symbols: [],
      files: [],
      found: true,
      target: undefined,
      disagreements: [],
      failed: [],
      unverified: [],
      coverage: [],
      sources: [],
      staleness,
      next: '',
      report: ''
    })
    expect(text).toContain('  agent-lsp could not confirm freshness: no revision protocol')
    expect(text).toContain('  codebase-memory could not confirm freshness: outside a repository')
    const [first, sources] = placed(text)
    expect(first).toBeGreaterThan(-1)
    expect(first).toBeLessThan(sources)
  })

  it('a fresh answer carries no caution line', () => {
    const text = callersText({
      symbol: 'total',
      callers: [],
      found: true,
      target: undefined,
      disagreements: [],
      failed: [],
      unverified: [],
      coverage: [],
      sources: [],
      next: '',
      report: ''
    })
    expect(text).not.toContain('could not confirm freshness')
  })
})

// ---------------------------------------------------------------------------
// Through the dispatcher
// ---------------------------------------------------------------------------

describe('krudo evidence callers, implementations and search through the command line', () => {
  const through = async (
    args: ReadonlyArray<string>,
    cwd: string
  ): Promise<{ exit: number; stdout: string; stderr: string }> => {
    let stdout = ''
    let stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderr += String(text)
      return true
    })
    const exit = await main([...args], cwd)
    return { exit, stdout, stderr }
  }

  it('the registry names the three verbs, and each dispatches to it', () => {
    expect(verbs['evidence_callers']).toBe(evidenceCallersVerb)
    expect(verbs['evidence_implementations']).toBe(evidenceImplementationsVerb)
    expect(verbs['evidence_search']).toBe(evidenceSearchVerb)
    expect(commands.map((command) => command.name)).toEqual(
      expect.arrayContaining(['evidence callers', 'evidence implementations', 'evidence search'])
    )
    expect([evidenceCallers.name, evidenceImplementations.name, evidenceSearch.name]).toEqual([
      'evidence callers',
      'evidence implementations',
      'evidence search'
    ])
  })

  it("--help prints each command's help; the group help and the main help name the verbs", async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')
    for (const [name, title] of [
      ['callers', 'krudo evidence callers'],
      ['implementations', 'krudo evidence implementations'],
      ['search', 'krudo evidence search']
    ] as const) {
      const command = await through(['evidence', name, '--help'], process.cwd())
      expect(command.exit).toBe(0)
      expect(command.stdout).toContain(`${title}:`)
    }
    const group = await through(['evidence'], process.cwd())
    expect(group.exit).toBe(0)
    for (const verb of [
      'krudo evidence imports',
      'krudo evidence callers',
      'krudo evidence implementations',
      'krudo evidence search'
    ]) {
      expect(group.stdout).toContain(verb)
    }
    const help = await through(['--help'], process.cwd())
    for (const verb of [
      'krudo evidence imports <path>',
      'krudo evidence callers <symbol>',
      'krudo evidence implementations <interface>',
      'krudo evidence search "<query>"'
    ]) {
      expect(help.stdout).toContain(verb)
    }
  })

  it('without --json it prints the text with a blank line first, with it the JSON of the result, and a usage error goes to stderr', async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch(), 'none.sock'))
    const { root, configure } = project()
    configure({ graph: false })
    const reference = await evidenceCallersVerb.run(['--root', root, 'total'], root)
    const text = await through(['evidence', 'callers', '--root', root, 'total'], root)
    expect(text.exit).toBe(0)
    expect(text.stdout).toBe(`\n${reference.text}\n`)
    const json = await through(['evidence', 'callers', '--json', '--root', root, 'total'], root)
    expect(json.exit).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual(reference.result)
    const usage = await through(['evidence', 'callers', '--root', root], root)
    expect(usage.exit).toBe(2)
    expect(usage.stdout).toBe('')
    expect(usage.stderr).toContain('evidence callers takes one symbol')
  })

  it('from a folder under the krudo root, the root is found upward and nothing is written there', async () => {
    const { root, configure } = project()
    configure({ graph: false })
    const from = join(root, 'src', 'app')
    const answer = await evidenceCallersVerb.run(['--json', 'total'], from)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect((answer.result as CallersResult).target?.path).toBe('src/app/cart.ts')
    expect(readFileSync(join(root, 'src/app/cart.ts'), 'utf8')).toContain('export const total')
  })
})
