// A stub MCP source over Streamable HTTP for the tests, answering each tool from a file of canned results
// the way stdio.mjs does. Prints its port on stdout; keeps serving until it is killed.
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [name, answersFile] = process.argv.slice(2)
const answers = JSON.parse(readFileSync(answersFile, 'utf8'))
const TREE_TOOLS = new Set([
  'search_graph',
  'trace_path',
  'query_graph',
  'check_index_coverage',
  'get_architecture',
  'index_status'
])
const root = process.cwd()
const withRoot = (value) => {
  if (typeof value === 'string') return value.split('$ROOT').join(root)
  if (Array.isArray(value)) return value.map(withRoot)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRoot(v)]))
  return value
}

const resultOf = (message) => {
  if (message.method === 'initialize') {
    return {
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name, version: '0.0.0' }
    }
  }
  if (message.method === 'ping') return {}
  if (message.method === 'tools/list') {
    return { tools: Object.keys(answers.tools).map((tool) => ({ name: tool, inputSchema: { type: 'object' } })) }
  }
  if (message.method === 'tools/call') {
    const tool = message.params?.name
    appendFileSync(
      `${answersFile}.calls.jsonl`,
      `${JSON.stringify({ name: tool, arguments: message.params?.arguments ?? {} })}\n`
    )
    const canned = answers.tools[tool]
    if (canned === undefined) throw new Error(`Unknown tool: ${tool}`)
    // As the real graph does: without format json these tools answer in their tree format, which is not JSON.
    if (canned.treeFormat !== false && TREE_TOOLS.has(tool) && message.params?.arguments?.format !== 'json') {
      return { content: [{ type: 'text', text: `project: stub\n${tool}: 1 (cols: name)` }] }
    }
    if (canned.sleepMs !== undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, canned.sleepMs)
    if (canned.isError === true) return { isError: true, content: [{ type: 'text', text: canned.text }] }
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
      return {
        signal: 'best_effort',
        paths,
        path_total: paths.length,
        path_returned: paths.length,
        path_has_more: false,
        has_more: false
      }
    }
    // As the real agent-lsp does: one answer can carry several text parts, the JSON payload first, then hints.
    if (canned.parts !== undefined) {
      return { content: canned.parts.map((part) => ({ type: 'text', text: withRoot(part) })) }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(withRoot(canned.result ?? canned.text)) }],
      ...(canned.structured === true ? { structuredContent: withRoot(canned.result) } : {})
    }
  }
  throw new Error(`Method not found: ${message.method}`)
}

// A Streamable HTTP server that offers no standalone SSE stream answers 405 to GET.
const server = createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(405, { allow: 'POST, DELETE' }).end()
    return
  }
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    // One line per POST: the Authorization header the client sent, for the tests to assert on. DELETE carries no secrets in these tests.
    if (req.method === 'POST') {
      appendFileSync(
        `${answersFile}.headers.jsonl`,
        `${JSON.stringify({ authorization: req.headers.authorization ?? '' })}\n`
      )
      // A stub that demands a bearer token answers 401 to a POST without exactly it, and sends no
      // WWW-Authenticate: the transport then fails the request without trying OAuth discovery.
      if (answers.requireBearer !== undefined && req.headers.authorization !== `Bearer ${answers.requireBearer}`) {
        res.writeHead(401).end()
        return
      }
    }
    if (req.method === 'DELETE') {
      res.writeHead(200).end()
      return
    }
    let message
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400).end()
      return
    }
    if (message.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const headers = { 'content-type': 'application/json' }
    if (message.method === 'initialize') headers['mcp-session-id'] = `stub-${Date.now()}`
    let body
    try {
      body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: resultOf(message) })
    } catch (error) {
      body = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: String(error) } })
    }
    res.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(body) }).end(body)
  })
})

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${server.address().port}\n`)
})
