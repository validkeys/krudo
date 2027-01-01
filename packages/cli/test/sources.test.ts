import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { KrudoConfig } from '@krudo/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { designConfig, languagesOf } from '../src/rulelint.js'
import { prepareRoot } from '../src/prepared.js'
import {
  canonicalKey,
  clearAutoSourcesCache,
  closeAllSessionSources,
  openSource,
  payloadOf,
  pointAt,
  type ConfiguredSource,
  resolveAutoSources,
  sourceFor,
  SourceFailure,
  sourcesOf,
  type SourcesAllowed
} from '../src/sources.js'
import {
  agentLspAnswers,
  alive,
  answersFile,
  bearerFile,
  callsOf,
  codebaseMemoryAnswers,
  fixtures,
  headersOf,
  processesOf,
  rmdirs,
  scratch,
  startHttpStub,
  stdioCommand,
  stubSaw,
  until,
  write
} from './sourcestub.js'

// ---------------------------------------------------------------------------
// The one MCP-client integration (F10): a command krudo starts, a url krudo expects running
// ---------------------------------------------------------------------------

afterEach(() => rmdirs())

/** A project whose sources answer from a file of canned results. */
const project = (): { root: string; file: string } => {
  const root = scratch()
  write(root, 'src/app/cart.ts', 'export const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n')
  return { root, file: answersFile(agentLspAnswers()) }
}

/** Runs git in a folder, quietly: a scratch root is not a repository until the test makes it one. */
const git = (root: string, args: ReadonlyArray<string>): void => {
  execFileSync('git', args, { cwd: root, stdio: 'ignore' })
}

/** A scratch root that is a git repository with one commit, so headSha names a revision. */
const gitRoot = (): string => {
  const root = scratch()
  write(root, 'src/app/cart.ts', 'export const total = (items: number[]) => items.reduce((a, b) => a + b, 0)\n')
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'tests@krudo.dev'])
  git(root, ['config', 'user.name', 'krudo tests'])
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'one'])
  return root
}

/** One more commit on a git scratch root: HEAD moves, so a stored index no longer matches it. */
const commitAgain = (root: string, message: string): void => {
  git(root, ['commit', '--allow-empty', '-q', '-m', message])
}

/** A config whose `designs.sources` is whatever the test wrote, well-formed or not. */
const config = (sources: unknown): KrudoConfig => ({ runners: [], designs: { sources } }) as KrudoConfig

/** A fake executable of this name in the root's own .bin, so a probe finds it without anything being spawned. */
const fakeBin = (root: string, name: string): void => {
  const bin = join(root, 'node_modules', '.bin', name)
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
}

/**
 * Runs with PATH pointed at the root's own .bin, so a probe finds exactly what
 * the test faked and none of this machine's tools.
 */
const inRootPath = async <T>(root: string, run: () => Promise<T>): Promise<T> => {
  const real = process.env['PATH']
  process.env['PATH'] = join(root, 'node_modules', '.bin')
  try {
    return await run()
  } finally {
    process.env['PATH'] = real
  }
}

/** Resolves `sources: 'auto'` for a root, probing only what the test faked. */
const resolveInRoot = (root: string): Promise<SourcesAllowed> => inRootPath(root, () => resolveAutoSources(root))

/** The configured source of most tests: one stdio stub answering agent-lsp's tools from `file`. */
const lspSource = (file: string): ConfiguredSource => ({ kind: 'agentLsp', source: stdioCommand('agent-lsp', file) })

/** The configured source of the TS 7 tests: the same stub, with the language server's args riding along, since it reads only argv[2..3]. */
const tsStubSource = (file: string, extra: ReadonlyArray<string>): ConfiguredSource => ({
  kind: 'agentLsp',
  source: { command: process.execPath, args: [join(fixtures, 'stdio.mjs'), 'agent-lsp', file, ...extra] }
})

/** The configured source of the graph tests: one stdio stub answering codebase-memory's tools from `file`. */
const graphSource = (file: string): ConfiguredSource => ({
  kind: 'codebaseMemory',
  source: stdioCommand('codebase-memory', file)
})

/** The process id the stub started with, read while its link is the only one running. */
const stubPid = (file: string): number => Number(readFileSync(`${file}.pid`, 'utf8'))

/** The failure a source gave; the test fails when it did not fail. */
const failureOf = async (opening: Promise<unknown>): Promise<SourceFailure> => {
  try {
    await opening
  } catch (error) {
    expect(error).toBeInstanceOf(SourceFailure)
    return error as SourceFailure
  }
  throw new Error('the source opened where the test expected a failure')
}

const refused = async (sources: unknown, ...words: Array<string>): Promise<void> => {
  const answer = sourcesOf(config(sources))
  expect(answer.ok, JSON.stringify(answer)).toBe(false)
  const message = answer.ok ? '' : answer.message
  expect(message).toContain('designs.sources')
  for (const word of words) expect(message, word).toContain(word)
}

describe('designs.sources in krudo.config.ts', () => {
  it('reads the sources in the order of precedence: agent-lsp before codebase-memory', () => {
    const answer = sourcesOf(
      config({
        codebaseMemory: { command: 'codebase-memory-mcp' },
        agentLsp: { command: 'agent-lsp', args: ['go:gopls'] }
      })
    )
    expect(answer).toEqual({
      ok: true,
      sources: [
        { kind: 'agentLsp', source: { command: 'agent-lsp', args: ['go:gopls'] } },
        { kind: 'codebaseMemory', source: { command: 'codebase-memory-mcp' } }
      ]
    })
  })

  it('no designs, no sources, or an empty sources is no source', () => {
    expect(sourcesOf(undefined)).toEqual({ ok: true, sources: [] })
    expect(sourcesOf({ runners: [] })).toEqual({ ok: true, sources: [] })
    expect(sourcesOf({ runners: [], designs: { languages: ['go'] } })).toEqual({ ok: true, sources: [] })
    expect(sourcesOf(config({}))).toEqual({ ok: true, sources: [] })
  })

  it("sources: 'auto' is no source but the sentinel, for the caller to resolve", () => {
    expect(sourcesOf(config('auto'))).toEqual({ ok: 'auto' })
  })

  it("another string for sources is refused, and 'auto' is named as the alternative", async () => {
    await refused('vite', 'not an object', 'auto', 'detect automatically')
  })

  it('a source with a command and a url is refused: krudo would not know whether to start it', async () => {
    await refused(
      { agentLsp: { command: 'agent-lsp', url: 'http://127.0.0.1:8080/mcp' } },
      'agentLsp',
      'a command and a url'
    )
  })

  it('a source with neither a command nor a url is refused', async () => {
    await refused({ codebaseMemory: {} }, 'codebaseMemory', 'neither a command nor a url')
    await refused({ agentLsp: { args: ['--stdio'] } }, 'agentLsp', 'neither a command nor a url')
  })

  it('an empty command, args that are not strings, a url that is not http or https, and a source that is not an object are each refused', async () => {
    await refused({ agentLsp: { command: '' } }, 'agentLsp', 'empty command')
    await refused({ agentLsp: { command: 'agent-lsp', args: ['go:gopls', 1] } }, 'args', 'strings')
    await refused({ codebaseMemory: { url: 'ftp://127.0.0.1/mcp' } }, 'codebaseMemory', 'ftp://127.0.0.1/mcp', 'http')
    await refused({ agentLsp: 'agent-lsp' }, 'agentLsp', 'not an object')
  })

  it('a tokenEnv on a command source is refused: only a url source takes one', async () => {
    await refused(
      { agentLsp: { command: 'agent-lsp', tokenEnv: 'AGENT_LSP_TOKEN' } },
      'agentLsp',
      'tokenEnv',
      'only a url source'
    )
  })

  it('an empty tokenEnv, one that is not a valid env var name, and one starting with a digit are each refused', async () => {
    await refused(
      { codebaseMemory: { url: 'https://example.com/mcp', tokenEnv: '' } },
      'codebaseMemory',
      'tokenEnv',
      'nothing'
    )
    await refused(
      { codebaseMemory: { url: 'https://example.com/mcp', tokenEnv: 'sk-abc123' } },
      'codebaseMemory',
      'tokenEnv',
      '"sk-abc123"',
      'valid environment variable'
    )
    await refused(
      { codebaseMemory: { url: 'https://example.com/mcp', tokenEnv: '9TOKEN' } },
      'codebaseMemory',
      'tokenEnv',
      '"9TOKEN"'
    )
  })

  it('a well-formed tokenEnv on a url source reads through', () => {
    const answer = sourcesOf(
      config({ codebaseMemory: { url: 'https://example.com/mcp', tokenEnv: 'AGENT_LSP_TOKEN' } })
    )
    expect(answer).toEqual({
      ok: true,
      sources: [{ kind: 'codebaseMemory', source: { url: 'https://example.com/mcp', tokenEnv: 'AGENT_LSP_TOKEN' } }]
    })
  })

  it('a source krudo does not know is refused, and the two it knows are named', async () => {
    await refused({ sourcetrail: { command: 'sourcetrail' } }, '"sourcetrail"', 'agentLsp', 'codebaseMemory')
  })

  it("the config is read once for the languages and the sources; one that cannot be loaded is refused with the loader's message", async () => {
    const root = scratch()
    expect(await designConfig(root)).toEqual({ ok: true, config: undefined })
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { languages: ['go'] } }\n")
    const loaded = await designConfig(root)
    expect(loaded.ok).toBe(true)
    expect(loaded.ok && languagesOf(loaded.config)).toEqual({ ok: true, languages: ['go'] })
    expect(loaded.ok && sourcesOf(loaded.config)).toEqual({ ok: true, sources: [] })

    // Another root: a module is loaded once per process, so a config rewritten in place would still read.
    // And a config vitest's transform refuses too: a syntax error would load here and not in the real binary.
    const elsewhere = scratch()
    write(elsewhere, 'krudo.config.ts', 'export default 7\n')
    const broken = await designConfig(elsewhere)
    expect(broken.ok).toBe(false)
    expect(!broken.ok && broken.message).toContain('krudo.config.ts could not be loaded')
  })
})

describe("sources: 'auto' (issue 113)", () => {
  afterEach(() => clearAutoSourcesCache())

  it('a tsconfig.json with typescript-language-server available configures the TS language server', async () => {
    const root = scratch()
    write(root, 'tsconfig.json', '{ "compilerOptions": { "strict": true } }\n')
    fakeBin(root, 'typescript-language-server')
    expect(await resolveInRoot(root)).toEqual({
      ok: true,
      sources: [{ kind: 'agentLsp', source: { command: 'typescript-language-server', args: ['--stdio'] } }]
    })
  })

  it('a go.mod with gopls available configures gopls', async () => {
    const root = scratch()
    write(root, 'go.mod', 'module example.com/cart\n\ngo 1.24\n')
    fakeBin(root, 'gopls')
    expect(await resolveInRoot(root)).toEqual({
      ok: true,
      sources: [{ kind: 'agentLsp', source: { command: 'gopls' } }]
    })
  })

  it('a polyglot root configures ONE language server for both languages', async () => {
    const root = scratch()
    write(root, 'tsconfig.json', '{ "compilerOptions": {} }\n')
    write(root, 'go.mod', 'module example.com/cart\n\ngo 1.24\n')
    fakeBin(root, 'typescript-language-server')
    fakeBin(root, 'gopls')
    expect(await resolveInRoot(root)).toEqual({
      ok: true,
      sources: [
        {
          kind: 'agentLsp',
          source: {
            command: 'typescript-language-server',
            args: ['go:gopls', 'typescript:typescript-language-server,--stdio']
          }
        }
      ]
    })
  })

  it('a go.mod without gopls anywhere configures no source for go', async () => {
    const root = scratch()
    write(root, 'go.mod', 'module example.com/cart\n\ngo 1.24\n')
    // Nothing is detected, so the diagnostic would fire; the spy keeps it quiet.
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await resolveInRoot(root)).toEqual({ ok: true, sources: [] })
    quiet.mockRestore()
  })

  it('an available codebase-memory-mcp adds the graph, after the language server', async () => {
    const root = scratch()
    write(root, 'tsconfig.json', '{ "compilerOptions": {} }\n')
    fakeBin(root, 'typescript-language-server')
    fakeBin(root, 'codebase-memory-mcp')
    expect(await resolveInRoot(root)).toEqual({
      ok: true,
      sources: [
        { kind: 'agentLsp', source: { command: 'typescript-language-server', args: ['--stdio'] } },
        { kind: 'codebaseMemory', source: { command: 'codebase-memory-mcp' } }
      ]
    })
  })

  it('nothing detected is no source, and one diagnostic names the root and what was checked', async () => {
    const root = scratch()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await resolveInRoot(root)).toEqual({ ok: true, sources: [] })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const line = String(errorSpy.mock.calls[0]?.[0])
    expect(line).toContain(root)
    for (const checked of ['tsconfig.json', 'go.mod', 'codebase-memory-mcp']) expect(line, checked).toContain(checked)
    errorSpy.mockRestore()
  })

  it('the answer is cached per root, and clearAutoSourcesCache makes the next call probe again', async () => {
    const root = scratch()
    write(root, 'tsconfig.json', '{ "compilerOptions": {} }\n')
    fakeBin(root, 'typescript-language-server')
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = await resolveInRoot(root)
    expect(first).toEqual({
      ok: true,
      sources: [{ kind: 'agentLsp', source: { command: 'typescript-language-server', args: ['--stdio'] } }]
    })
    // The marker is gone; the cached answer is not re-probed, so it still names the TS source.
    unlinkSync(join(root, 'tsconfig.json'))
    expect(await resolveInRoot(root)).toEqual(first)
    // A cleared cache makes the next call probe afresh, and now nothing is detected.
    clearAutoSourcesCache()
    expect(await resolveInRoot(root)).toEqual({ ok: true, sources: [] })
    quiet.mockRestore()
  })

  it("prepareRoot resolves sources: 'auto' into the detected sources of the root", async () => {
    const root = scratch()
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { sources: 'auto' } }\n")
    write(root, 'tsconfig.json', '{ "compilerOptions": {} }\n')
    fakeBin(root, 'typescript-language-server')
    const prepared = await inRootPath(root, () => prepareRoot(root, undefined))
    expect(prepared.ok).toBe(true)
    expect(prepared.ok && prepared.configured).toEqual([
      { kind: 'agentLsp', source: { command: 'typescript-language-server', args: ['--stdio'] } }
    ])
  })

  it('prepareRoot passes an explicit sources through unchanged', async () => {
    const root = scratch()
    write(
      root,
      'krudo.config.ts',
      "export default { runners: [], designs: { sources: { agentLsp: { command: 'x' } } } }\n"
    )
    const prepared = await prepareRoot(root, undefined)
    expect(prepared.ok).toBe(true)
    expect(prepared.ok && prepared.configured).toEqual([{ kind: 'agentLsp', source: { command: 'x' } }])
  })

  it("prepareRoot refuses a sources it cannot read, naming 'auto' as the alternative", async () => {
    const root = scratch()
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { sources: 'vite' } }\n")
    const prepared = await prepareRoot(root, undefined)
    expect(prepared.ok).toBe(false)
    expect(!prepared.ok && prepared.message).toContain('auto')
  })
})

describe('a source krudo starts (decision 11, 32)', () => {
  it('starts in the krudo root, with JSON output asked of agent-lsp, answers, and is gone when krudo closes it', async () => {
    const { root, file } = project()
    const link = await openSource({ kind: 'agentLsp', source: stdioCommand('agent-lsp', file) }, root)
    expect(link.name).toBe('agent-lsp')
    expect(stubSaw(file)).toEqual({ cwd: root, format: 'json' })
    // `$ROOT` in the canned answer is the root krudo started the source in; the recorded answer is the declaration start.
    expect(await link.call('go_to_symbol', { symbol_path: 'total' })).toEqual([
      { file: `${root}/src/app/cart.ts`, line: 3, column: 1, end_line: 3, end_column: 75 }
    ])
    await link.close()
    expect(alive(Number(readFileSync(`${file}.pid`, 'utf8')))).toBe(false)
  })

  it('an answer with several text parts is read from the first part alone, as the real agent-lsp answers the payload first and its hints after', async () => {
    const { root } = project()
    const file = answersFile(
      agentLspAnswers({
        find_symbol: { parts: ['[{"file":"$ROOT/a.ts","line":2}]', 'Next step: inspect_symbol for type info.'] }
      })
    )
    const link = await openSource({ kind: 'agentLsp', source: stdioCommand('agent-lsp', file) }, root)
    try {
      // payloadOf reads the first text part: the hint part is not part of the answer.
      expect(await link.call('find_symbol', { query: 'a' })).toEqual([{ file: `${root}/a.ts`, line: 2 }])
    } finally {
      await link.close()
    }
  })

  it('asks codebase-memory for nothing special in its environment', async () => {
    const { root } = project()
    const file = answersFile(codebaseMemoryAnswers())
    const link = await openSource({ kind: 'codebaseMemory', source: stdioCommand('codebase-memory', file) }, root)
    expect(stubSaw(file)).toEqual({ cwd: root, format: null })
    await link.close()
  })

  it('a call that does not answer in time is a failure that says so, and the source is still closed', async () => {
    const { root } = project()
    const file = answersFile(agentLspAnswers({ find_callers: { sleepMs: 3_000, result: { items: [], incoming: [] } } }))
    const link = await openSource({ kind: 'agentLsp', source: stdioCommand('agent-lsp', file) }, root, {
      timeoutMs: 400
    })
    const started = Date.now()
    await expect(link.call('find_callers', {})).rejects.toMatchObject({
      source: 'agent-lsp',
      message: expect.stringContaining('timed out')
    })
    expect(Date.now() - started).toBeLessThan(2_500)
    await link.close()
  })

  it('a source that cannot start keeps the first lines of what it said, where the reason is, and its last', async () => {
    const { root } = project()
    const failure = await failureOf(
      openSource(
        {
          kind: 'agentLsp',
          source: { command: process.execPath, args: [join(import.meta.dirname, 'fixtures/sources/noisy.mjs')] }
        },
        root
      )
    )
    expect(failure.message).toContain('it said: Error: the real reason is on this first line')
    expect(failure.message).toContain('Node.js v26.13.0')
    expect(failure.message).not.toContain('at elsewhere')
  })

  it('a command that is not there is a failure naming the command and the source', async () => {
    const { root } = project()
    const failure = await failureOf(
      openSource({ kind: 'agentLsp', source: { command: 'no-such-source-binary' } }, root)
    )
    expect(failure.source).toBe('agent-lsp')
    expect(failure.message).toContain('no-such-source-binary')
  })

  it('a tool that answers with an error, and a server that exits mid-call, are failures naming the tool', async () => {
    const { root } = project()
    const erroring = answersFile(
      agentLspAnswers({ go_to_implementation: { isError: true, text: 'callHierarchyProvider is not supported' } })
    )
    const link = await openSource({ kind: 'agentLsp', source: stdioCommand('agent-lsp', erroring) }, root)
    await expect(link.call('go_to_implementation', {})).rejects.toMatchObject({
      source: 'agent-lsp',
      message: expect.stringContaining('callHierarchyProvider is not supported')
    })
    await link.close()

    const dying = answersFile(agentLspAnswers({ find_callers: { exit: true } }))
    const link2 = await openSource({ kind: 'agentLsp', source: stdioCommand('agent-lsp', dying) }, root)
    await expect(link2.call('find_callers', {})).rejects.toMatchObject({ source: 'agent-lsp' })
    await link2.close()
  })
})

describe('a source krudo expects running (decision 11, 32)', () => {
  it('connects to the url, and the server is still running when krudo closes', async () => {
    const { root } = project()
    const file = answersFile(
      agentLspAnswers({
        find_symbol: { parts: ['[{"file":"a.ts","line":2}]', 'Next step: inspect_symbol for type info.'] }
      })
    )
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const link = await openSource({ kind: 'agentLsp', source: { url: stub.url } }, root)
      expect(await link.call('start_lsp', {})).toBe('LSP server started successfully')
      // Parts render the same over both transports: the hint part is not part of the answer.
      // No `$ROOT` here: a url source is started by the test, so the stub's cwd is not the krudo root.
      expect(await link.call('find_symbol', { query: 'a' })).toEqual([{ file: 'a.ts', line: 2 }])
      await link.close()
      expect(stub.child.exitCode).toBeNull()
    } finally {
      await stub.stop()
    }
  })

  it('a url source with tokenEnv sends the bearer token of that env var on every request', async () => {
    const { root } = project()
    const file = bearerFile(agentLspAnswers(), 'test-secret')
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const link = await openSource({ kind: 'agentLsp', source: { url: stub.url, tokenEnv: 'MY_TEST_TOKEN' } }, root, {
        env: { MY_TEST_TOKEN: 'test-secret' }
      })
      await link.call('start_lsp', {})
      await link.close()
      const headers = headersOf(file)
      expect(headers.length).toBeGreaterThanOrEqual(2)
      for (const header of headers) expect(header.authorization).toBe('Bearer test-secret')
    } finally {
      await stub.stop()
    }
  })

  it('a url source whose tokenEnv names a variable the environment does not have fails at open, naming the variable and the url', async () => {
    const { root } = project()
    const file = answersFile(agentLspAnswers())
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const failure = await failureOf(
        openSource({ kind: 'agentLsp', source: { url: stub.url, tokenEnv: 'MY_TEST_TOKEN' } }, root, { env: {} })
      )
      expect(failure.message).toContain('MY_TEST_TOKEN')
      expect(failure.message).toContain(stub.url)
    } finally {
      await stub.stop()
    }
  })

  it('a token is read per request: emptying the env var mid-session fails the next call, naming the variable', async () => {
    const { root } = project()
    const file = bearerFile(agentLspAnswers(), 'test-secret')
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const env: Record<string, string | undefined> = { MY_TEST_TOKEN: 'test-secret' }
      const link = await openSource({ kind: 'agentLsp', source: { url: stub.url, tokenEnv: 'MY_TEST_TOKEN' } }, root, {
        env
      })
      await link.call('start_lsp', {})
      delete env.MY_TEST_TOKEN
      await expect(link.call('start_lsp', {})).rejects.toMatchObject({
        source: 'agent-lsp',
        message: expect.stringContaining('MY_TEST_TOKEN')
      })
      await link.close()
    } finally {
      await stub.stop()
    }
  })

  it('a server that rejects the bearer token fails the open, naming the url and the variable', async () => {
    const { root } = project()
    const file = bearerFile(agentLspAnswers(), 'right-token')
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const failure = await failureOf(
        openSource({ kind: 'agentLsp', source: { url: stub.url, tokenEnv: 'MY_TEST_TOKEN' } }, root, {
          env: { MY_TEST_TOKEN: 'wrong' }
        })
      )
      expect(failure.message).toContain('401')
      expect(failure.message).toContain(stub.url)
      expect(failure.message).toContain('MY_TEST_TOKEN')
    } finally {
      await stub.stop()
    }
  })

  it('a tokened source sends one Authorization header per POST the stub sees: at least one more than the tool calls', async () => {
    const { root } = project()
    const file = answersFile(agentLspAnswers())
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const link = await openSource({ kind: 'agentLsp', source: { url: stub.url, tokenEnv: 'MY_TEST_TOKEN' } }, root, {
        env: { MY_TEST_TOKEN: 'test-secret' }
      })
      await link.call('start_lsp', {})
      await link.call('open_document', { file_path: 'src/app/cart.ts' })
      await link.close()
      const calls = callsOf(file)
      expect(calls.map((call) => call.name)).toEqual(['start_lsp', 'open_document'])
      const headers = headersOf(file)
      expect(headers.length).toBeGreaterThanOrEqual(calls.length + 1)
      for (const header of headers) expect(header.authorization).toBe('Bearer test-secret')
    } finally {
      await stub.stop()
    }
  })

  it('a url source without tokenEnv sends no Authorization header', async () => {
    const { root } = project()
    const file = answersFile(agentLspAnswers())
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const link = await openSource({ kind: 'agentLsp', source: { url: stub.url } }, root)
      await link.call('start_lsp', {})
      await link.close()
      for (const header of headersOf(file)) expect(header.authorization).toBe('')
    } finally {
      await stub.stop()
    }
  })

  it('a server that demands a bearer token fails the open of an untokened source, before any tool call', async () => {
    const { root } = project()
    const file = bearerFile(agentLspAnswers(), 'right-token')
    const stub = await startHttpStub('agent-lsp', file)
    try {
      const failure = await failureOf(openSource({ kind: 'agentLsp', source: { url: stub.url } }, root))
      expect(failure.message).toContain('401')
      expect(failure.message).toContain(stub.url)
      expect(failure.message).toContain('requires authentication')
      expect(callsOf(file)).toEqual([])
    } finally {
      await stub.stop()
    }
  })

  it('nothing listening at the url is a failure naming the url and the source', async () => {
    const { root } = project()
    const failure = await failureOf(
      openSource({ kind: 'codebaseMemory', source: { url: 'http://127.0.0.1:9/mcp' } }, root)
    )
    expect(failure.source).toBe('codebase-memory')
    expect(failure.message).toContain('http://127.0.0.1:9/mcp')
  })
})

describe("how a source's answer is read (decision 40)", () => {
  it('structuredContent when it is an object, else the first text as JSON, else the text, else nothing', () => {
    expect(payloadOf({ structuredContent: { a: 1 }, content: [{ type: 'text', text: '[1, 2]' }] })).toEqual({ a: 1 })
    expect(payloadOf({ content: [{ type: 'text', text: '[1, 2]' }] })).toEqual([1, 2])
    expect(payloadOf({ content: [{ type: 'text', text: '{"b":2}' }] })).toEqual({ b: 2 })
    expect(payloadOf({ content: [{ type: 'text', text: 'No call hierarchy item found at total' }] })).toBe(
      'No call hierarchy item found at total'
    )
    expect(
      payloadOf({
        content: [
          { type: 'image', data: '', mimeType: 'image/png' },
          { type: 'text', text: '"later"' }
        ]
      })
    ).toBe('later')
    expect(payloadOf({ content: [] })).toBeUndefined()
  })
})

describe('sourceFor outside a session (issue 25)', () => {
  it('two calls with the same config each start their own source and leave nothing running', async () => {
    const { root, file } = project()
    const configured = lspSource(file)
    const pids: Array<number> = []
    const seen: Array<{ reused: boolean; pointed: boolean; serves: unknown }> = []
    for (let round = 0; round < 2; round++) {
      await sourceFor(undefined, configured, root, async (sourced) => {
        // The pid is read while this call's stub is the only one that wrote it.
        pids.push(stubPid(file))
        seen.push({ reused: sourced.reused, pointed: sourced.pointed, serves: sourced.serves })
        return sourced.link.call('go_to_symbol', { symbol_path: 'total' })
      })
    }
    expect(pids[0]).not.toBe(pids[1])
    await until(() => !alive(pids[0]!))
    await until(() => !alive(pids[1]!))
    expect(seen).toEqual([
      { reused: false, pointed: true, serves: ['ts'] },
      { reused: false, pointed: true, serves: ['ts'] }
    ])
  })

  it('a question that fails still closes the source, and the failure comes through', async () => {
    const { root, file } = project()
    let pid: number | undefined
    const boom = sourceFor(undefined, lspSource(file), root, async () => {
      pid = stubPid(file)
      throw new Error('the question failed')
    })
    await expect(boom).rejects.toThrow('the question failed')
    expect(pid).toBeTypeOf('number')
    await until(() => !alive(pid!))
  })

  it('canonicalKey sorts keys at every level, so the order the config listed them in does not matter', () => {
    const one = {
      codebaseMemory: { url: 'http://127.0.0.1:1/mcp', extra: { b: 2, a: 1 } },
      agentLsp: { command: 'agent-lsp', args: ['go:gopls'] }
    }
    const two = {
      agentLsp: { args: ['go:gopls'], command: 'agent-lsp' },
      codebaseMemory: { extra: { a: 1, b: 2 }, url: 'http://127.0.0.1:1/mcp' }
    }
    expect(canonicalKey(one)).toBe(canonicalKey(two))
    expect(canonicalKey(one)).not.toBe(canonicalKey({ ...one, agentLsp: { command: 'agent-lsp' } }))
    // Arrays keep their order: the precedence of arguments is part of the config.
    expect(canonicalKey(one)).not.toBe(canonicalKey({ ...one, agentLsp: { command: 'agent-lsp', args: [] } }))
  })
})

describe('sourceFor in a session (issue 25)', () => {
  // The daemon runs inside KRUDO_SESSION=1 with a session id; the sources of the session
  // must be closed before the scratch folders go, or the stubs would outlive the test.
  afterEach(async () => {
    await closeAllSessionSources()
    delete process.env['KRUDO_SESSION']
    delete process.env['KRUDO_SESSION_ID']
  })

  it('two calls with the same config answer from the one source, and the second reuses it', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-reuse'
    const { root, file } = project()
    const sessionId = process.env['KRUDO_SESSION_ID']
    const pids: Array<number> = []
    const reused: Array<boolean> = []
    for (let round = 0; round < 2; round++) {
      await sourceFor(sessionId, lspSource(file), root, async (sourced) => {
        pids.push(stubPid(file))
        reused.push(sourced.reused)
        return sourced.link.call('go_to_symbol', { symbol_path: 'total' })
      })
    }
    expect(pids[0]).toBe(pids[1])
    expect(alive(pids[0]!)).toBe(true)
    expect(reused).toEqual([false, true])
    expect(processesOf(file)).toBe(1)
  })

  it('another session, or another config, does not share the connection', async () => {
    process.env['KRUDO_SESSION'] = '1'
    const { root, file } = project()
    const pids: Array<number> = []
    await sourceFor('session-one', lspSource(file), root, async () => {
      pids.push(stubPid(file))
    })
    await sourceFor('session-two', lspSource(file), root, async () => {
      pids.push(stubPid(file))
    })
    expect(pids[0]).not.toBe(pids[1])
    expect(alive(pids[0]!)).toBe(true)
    expect(alive(pids[1]!)).toBe(true)
    // The same session with a second configured source opens its own connection.
    const elsewhere = answersFile(agentLspAnswers())
    let other: number | undefined
    await sourceFor('session-one', lspSource(elsewhere), root, async () => {
      other = stubPid(elsewhere)
    })
    expect(other).not.toBe(pids[0])
    expect(alive(other!)).toBe(true)
    expect(alive(pids[1]!)).toBe(true)
  })

  it('a call that kills the source re-opens once, and the next call answers from the fresh process', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-reconnect'
    const { root } = project()
    const dying = answersFile(agentLspAnswers({ find_callers: { exit: true } }))
    const sessionId = process.env['KRUDO_SESSION_ID']
    const pids: Array<number> = []
    let questions = 0
    await sourceFor(sessionId, lspSource(dying), root, async (sourced) => {
      pids.push(stubPid(dying))
      // The first question kills the stub; the retry asks something that answers.
      return questions++ === 0
        ? sourced.link.call('find_callers', {})
        : sourced.link.call('go_to_symbol', { symbol_path: 'total' })
    })
    expect(questions).toBe(2)
    await until(() => !alive(pids[0]!))
    expect(pids[1]).not.toBe(pids[0])
    let reused = false
    await sourceFor(sessionId, lspSource(dying), root, async (sourced) => {
      reused = sourced.reused
      pids.push(stubPid(dying))
      return sourced.link.call('go_to_symbol', { symbol_path: 'total' })
    })
    expect(reused).toBe(true)
    expect(pids[2]).toBe(pids[1])
    expect(alive(pids[2]!)).toBe(true)
  })

  it('two concurrent calls on a miss open the source once', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-concurrent'
    const { root, file } = project()
    const sessionId = process.env['KRUDO_SESSION_ID']
    const pids = await Promise.all([
      sourceFor(sessionId, lspSource(file), root, async () => stubPid(file)),
      sourceFor(sessionId, lspSource(file), root, async () => stubPid(file))
    ])
    expect(pids[0]).toBe(pids[1])
    expect(processesOf(file)).toBe(1)
  })

  it('closeAllSessionSources waits for a call in flight, closes that session, and leaves another alone', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-close-a'
    const { root, file } = project()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let pidA: number | undefined
    const inFlight = sourceFor(process.env['KRUDO_SESSION_ID'], lspSource(file), root, async () => {
      pidA = stubPid(file)
      await gate
      return 'answered'
    })
    await until(() => pidA !== undefined)
    // Another session's connection, same config, opened while the first call is in flight.
    let pidB: number | undefined
    await sourceFor('session-close-b', lspSource(file), root, async () => {
      pidB = stubPid(file)
      return 'answered'
    })
    let settled = false
    const closing = closeAllSessionSources(process.env['KRUDO_SESSION_ID']).then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    // The close waits for the question in flight: the gate is still shut.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(settled).toBe(false)
    release()
    await closing
    expect(await inFlight).toBe('answered')
    await until(() => !alive(pidA!))
    expect(alive(pidB!)).toBe(true)
    // The closed session's cache entry is gone: the next call opens again.
    let reused = true
    await sourceFor(process.env['KRUDO_SESSION_ID'], lspSource(file), root, async (sourced) => {
      reused = sourced.reused
      return 'answered'
    })
    expect(reused).toBe(false)
  })

  it('two questions on an unchanged checkout index once, and the second reuses the connection', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-index-unchanged'
    const root = gitRoot()
    const file = answersFile(codebaseMemoryAnswers())
    const sessionId = process.env['KRUDO_SESSION_ID']
    const seen: Array<{ reused: boolean; pointed: boolean }> = []
    for (let round = 0; round < 2; round++) {
      await sourceFor(sessionId, graphSource(file), root, async (sourced) => {
        seen.push({ reused: sourced.reused, pointed: sourced.pointed })
        return sourced.link.call('search_graph', { query: 'total' })
      })
    }
    expect(seen).toEqual([
      { reused: false, pointed: true },
      { reused: true, pointed: false }
    ])
    const indexed = callsOf(file).filter((call) => call.name === 'index_repository')
    expect(indexed).toHaveLength(1)
  })

  it('a commit moves HEAD: the next question indexes the reused connection again, and then holds', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-index-commit'
    const root = gitRoot()
    const file = answersFile(codebaseMemoryAnswers())
    const sessionId = process.env['KRUDO_SESSION_ID']
    const seen: Array<{ reused: boolean; pointed: boolean }> = []
    const ask = (): Promise<unknown> =>
      sourceFor(sessionId, graphSource(file), root, async (sourced) => {
        seen.push({ reused: sourced.reused, pointed: sourced.pointed })
        return sourced.link.call('search_graph', { query: 'total' })
      })
    await ask()
    commitAgain(root, 'two')
    await ask()
    // No commit now: the revision the re-index stored holds, so nothing is indexed again.
    await ask()
    // The second question was answered from a reused connection, but HEAD had
    // moved, so it indexed again; the third then held at the new revision.
    expect(seen).toEqual([
      { reused: false, pointed: true },
      { reused: true, pointed: true },
      { reused: true, pointed: false }
    ])
    const indexed = callsOf(file).filter((call) => call.name === 'index_repository')
    expect(indexed).toHaveLength(2)
  })

  it('a moved HEAD never re-points agent-lsp: start_lsp ran once on the live connection', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-lsp-still'
    const root = gitRoot()
    const file = answersFile(agentLspAnswers())
    const sessionId = process.env['KRUDO_SESSION_ID']
    await sourceFor(sessionId, lspSource(file), root, async () => 'answered')
    commitAgain(root, 'two')
    await sourceFor(sessionId, lspSource(file), root, async () => 'answered')
    const names = callsOf(file).map((call) => call.name)
    expect(names.filter((name) => name === 'start_lsp')).toHaveLength(1)
    expect(names.filter((name) => name === 'detect_lsp_servers')).toHaveLength(1)
  })

  it('KRUDO_DEBUG=1 times the index on stderr, and without it nothing is logged', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-index-debug'
    const root = gitRoot()
    const file = answersFile(codebaseMemoryAnswers())
    const sessionId = process.env['KRUDO_SESSION_ID']
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      process.env['KRUDO_DEBUG'] = '1'
      await sourceFor(sessionId, graphSource(file), root, async () => 'answered')
      const lines = errorSpy.mock.calls.map((call) => call.map(String).join(' '))
      expect(lines.some((line) => line.includes('indexing') && line.includes(root))).toBe(true)
      expect(lines.some((line) => line.includes('indexed') && /\d+ms/.test(line))).toBe(true)
      // Without the flag even a fresh index says nothing.
      errorSpy.mockClear()
      delete process.env['KRUDO_DEBUG']
      commitAgain(root, 'two')
      await sourceFor(sessionId, graphSource(file), root, async () => 'answered')
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      delete process.env['KRUDO_DEBUG']
      errorSpy.mockRestore()
    }
  })

  it('closeAllSessionSources clears the stored revision with the connection: the first call indexes again', async () => {
    process.env['KRUDO_SESSION'] = '1'
    process.env['KRUDO_SESSION_ID'] = 'session-index-clear'
    const root = gitRoot()
    const file = answersFile(codebaseMemoryAnswers())
    const sessionId = process.env['KRUDO_SESSION_ID']
    const pointed: Array<boolean> = []
    const ask = (): Promise<unknown> =>
      sourceFor(sessionId, graphSource(file), root, async (sourced) => {
        pointed.push(sourced.pointed)
        return sourced.link.call('search_graph', { query: 'total' })
      })
    await ask()
    await closeAllSessionSources(sessionId)
    await ask()
    expect(pointed).toEqual([true, true])
    const indexed = callsOf(file).filter((call) => call.name === 'index_repository')
    expect(indexed).toHaveLength(2)
  })
})

describe('pointAt warns when the workspace TypeScript has no tsserver', () => {
  it('TypeScript 7 with typescript-language-server and no --config warns once, naming TypeScript 7, tsserver.js and CONTRIBUTING', async () => {
    const root = scratch()
    write(root, 'node_modules/typescript/package.json', JSON.stringify({ version: '7.0.2' }))
    const file = answersFile(agentLspAnswers())
    const configured = tsStubSource(file, ['typescript:typescript-language-server,--stdio'])
    const link = await openSource(configured, root)
    const warned: Array<string> = []
    const warn = (msg: string): void => {
      warned.push(msg)
    }
    try {
      await pointAt(configured, link, root, warn)
    } finally {
      await link.close()
    }
    expect(warned).toHaveLength(1)
    expect(warned[0]).toContain('TypeScript 7')
    expect(warned[0]).toContain('tsserver.js')
    expect(warned[0]).toContain('CONTRIBUTING')
  })

  it('a --config in the args means the tsserver is already addressed in JSON: no warning', async () => {
    const root = scratch()
    write(root, 'node_modules/typescript/package.json', JSON.stringify({ version: '7.0.2' }))
    const file = answersFile(agentLspAnswers())
    const configured = tsStubSource(file, [
      '--config',
      'krudo/agent-lsp.json',
      'typescript:typescript-language-server,--stdio'
    ])
    const link = await openSource(configured, root)
    const warned: Array<string> = []
    const warn = (msg: string): void => {
      warned.push(msg)
    }
    try {
      await pointAt(configured, link, root, warn)
    } finally {
      await link.close()
    }
    expect(warned).toEqual([])
  })

  it('gopls-only args on a root with no resolvable TypeScript: no warning', async () => {
    const root = scratch()
    const file = answersFile(agentLspAnswers())
    const configured = tsStubSource(file, ['go:gopls'])
    const link = await openSource(configured, root)
    const warned: Array<string> = []
    const warn = (msg: string): void => {
      warned.push(msg)
    }
    try {
      await pointAt(configured, link, root, warn)
    } finally {
      await link.close()
    }
    expect(warned).toEqual([])
  })

  it('a TypeScript 6 workspace still has its tsserver.js: no warning', async () => {
    const root = scratch()
    write(root, 'node_modules/typescript/package.json', JSON.stringify({ version: '6.9.3' }))
    const file = answersFile(agentLspAnswers())
    const configured = tsStubSource(file, ['typescript:typescript-language-server,--stdio'])
    const link = await openSource(configured, root)
    const warned: Array<string> = []
    const warn = (msg: string): void => {
      warned.push(msg)
    }
    try {
      await pointAt(configured, link, root, warn)
    } finally {
      await link.close()
    }
    expect(warned).toEqual([])
  })
})
