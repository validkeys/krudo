import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KrudoConfig } from '@krudo/core'
import { afterEach, describe, expect, it } from 'vitest'
import { designConfig, languagesOf } from '../src/rulelint.js'
import { openSource, payloadOf, SourceFailure, sourcesOf } from '../src/sources.js'
import {
  agentLspAnswers,
  alive,
  answersFile,
  bearerFile,
  callsOf,
  codebaseMemoryAnswers,
  headersOf,
  rmdirs,
  scratch,
  startHttpStub,
  stdioCommand,
  stubSaw,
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

/** A config whose `designs.sources` is whatever the test wrote, well-formed or not. */
const config = (sources: unknown): KrudoConfig => ({ runners: [], designs: { sources } }) as KrudoConfig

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
