// A stub MCP source over stdio for the tests: newline-delimited JSON-RPC, answering each tool from a file of
// canned results. `$ROOT` in a result is the working directory krudo started it in (the krudo root). Every
// call is appended to `<answers>.calls.jsonl`; the process id goes to `<answers>.pid`.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [name, answersFile] = process.argv.slice(2)
const answers = JSON.parse(readFileSync(answersFile, 'utf8'))
writeFileSync(`${answersFile}.pid`, String(process.pid))
writeFileSync(
  `${answersFile}.env.json`,
  JSON.stringify({ cwd: process.cwd(), format: process.env['AGENT_LSP_OUTPUT_FORMAT'] ?? null })
)

const root = process.cwd()
const withRoot = (value) => {
  if (typeof value === 'string') return value.split('$ROOT').join(root)
  if (Array.isArray(value)) return value.map(withRoot)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRoot(v)]))
  return value
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const TREE_TOOLS = new Set([
  'search_graph',
  'trace_path',
  'query_graph',
  'check_index_coverage',
  'get_architecture',
  'index_status'
])

createInterface({ input: process.stdin }).on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name, version: '0.0.0' }
      }
    })
    return
  }
  if (message.id === undefined) return
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} })
    return
  }
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { tools: Object.keys(answers.tools).map((tool) => ({ name: tool, inputSchema: { type: 'object' } })) }
    })
    return
  }
  if (message.method === 'tools/call') {
    const tool = message.params?.name
    appendFileSync(
      `${answersFile}.calls.jsonl`,
      `${JSON.stringify({ name: tool, arguments: message.params?.arguments ?? {} })}\n`
    )
    const canned = answers.tools[tool]
    if (canned === undefined) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `Unknown tool: ${tool}` } })
      return
    }
    // As the real graph does: without format json these tools answer in their tree format, which is not JSON.
    if (canned.treeFormat !== false && TREE_TOOLS.has(tool) && message.params?.arguments?.format !== 'json') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: `project: stub\n${tool}: 1 (cols: name)` }] }
      })
      return
    }
    if (canned.sleepMs !== undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, canned.sleepMs)
    if (canned.exit === true) process.exit(canned.code ?? 1)
    // A canned result that echoes the paths it was asked about, as codebase-memory's coverage check does.
    if (canned.echoPaths === true) {
      const asked = message.params?.arguments?.paths ?? []
      const paths = asked.map((path) => ({
        requested_path: path,
        path,
        status: 'no_recorded_issue',
        freshness: canned.notFresh?.[path] ?? 'metadata_match',
        recommended_action: 'use_graph_with_best_effort_caveat',
        coverage: []
      }))
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                signal: 'best_effort',
                paths,
                path_total: paths.length,
                path_returned: paths.length,
                path_has_more: false,
                has_more: false
              })
            }
          ]
        }
      })
      return
    }
    if (canned.isError === true) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { isError: true, content: [{ type: 'text', text: canned.text }] }
      })
      return
    }
    // As the real agent-lsp does: one answer can carry several text parts, the JSON payload first, then hints.
    if (canned.parts !== undefined) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: canned.parts.map((part) => ({ type: 'text', text: withRoot(part) })) }
      })
      return
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(withRoot(canned.result ?? canned.text)) }],
        ...(canned.structured === true ? { structuredContent: withRoot(canned.result) } : {})
      }
    })
    return
  }
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } })
})
