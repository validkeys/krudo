import { type Command, out, err, runEffect } from './command.js'
import { resolveWorkspace } from './workspace.js'
import { listExamples, searchExamples, getExample, renderExample, renderExampleSummary } from './examplestore.js'
import { type Verb, type VerbResult, inkToString } from './verb.js'

const help = `krudo examples: list, search, and read example claims

Usage:
  krudo examples                    list all examples
  krudo examples <query>            search by id, title, tag or description
  krudo examples --get <id>         print one example in full

Options:
  -h, --help   Show this help

Examples:
  $ krudo examples
  $ krudo examples auth
  $ krudo examples --get constrained-auth-and-error-shape

Project-local examples live in krudo/examples/ as markdown files with
YAML front matter. They extend and override the built-in library.

Front matter fields:
  id:          stable identifier (derived from filename when absent)
  title:       short human-readable title
  tags:        comma-separated tags (e.g. fulfilled, api, auth)
  description: one sentence shown in list output`

// ---------------------------------------------------------------------------
// Core logic (shared by command and verb)
// ---------------------------------------------------------------------------

interface ExampleResult {
  readonly examples?: ReadonlyArray<{ id: string; title: string; tags: string[]; description: string; source: string }>
  readonly body?: string
}

const run = async (
  args: ReadonlyArray<string>,
  cwd: string
): Promise<VerbResult<ExampleResult>> => {
  // Parse --get <id>
  const getIdx = args.indexOf('--get')
  const getId = getIdx !== -1 ? args[getIdx + 1] : undefined

  // Try to find the workspace for project-local examples; fall back to built-ins only.
  let pkgPath: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
  } catch {
    pkgPath = undefined
  }

  if (getId !== undefined) {
    if (getId.startsWith('-')) {
      return { exit: 2, result: {}, text: 'krudo: --get requires an example id', diagnostics: [] }
    }
    const ex = getExample(getId, pkgPath)
    if (ex === undefined) {
      return {
        exit: 1,
        result: {},
        text: `No example with id "${getId}".`,
        diagnostics: []
      }
    }
    return {
      exit: 0,
      result: { body: ex.body },
      text: renderExample(ex),
      diagnostics: []
    }
  }

  const query = args.filter((a) => !a.startsWith('-')).join(' ').trim()
  const examples = query ? searchExamples(query, pkgPath) : listExamples(pkgPath)

  if (examples.length === 0) {
    const msg = query ? `No examples match "${query}".` : 'No examples found.'
    return { exit: 0, result: { examples: [] }, text: msg, diagnostics: [] }
  }

  if (query) {
    // With a query, print each matching example in full.
    const result = {
      examples: examples.map((ex) => ({
        id: ex.id,
        title: ex.title,
        tags: [...ex.tags],
        description: ex.description,
        source: ex.source
      }))
    }
    return {
      exit: 0,
      result,
      text: examples.map(renderExample).join('\n\n---\n\n'),
      diagnostics: []
    }
  }

  // List mode.
  const lines = [
    'Use `krudo examples --get <id>` to read an example in full.\n',
    ...examples.map(renderExampleSummary)
  ]
  return {
    exit: 0,
    result: {
      examples: examples.map((ex) => ({
        id: ex.id,
        title: ex.title,
        tags: [...ex.tags],
        description: ex.description,
        source: ex.source
      }))
    },
    text: lines.join('\n'),
    diagnostics: []
  }
}

// ---------------------------------------------------------------------------
// Verb (used by MCP and daemon routing)
// ---------------------------------------------------------------------------

export const examplesVerb: Verb<ExampleResult> = {
  name: 'examples',
  run
}

// ---------------------------------------------------------------------------
// Command (used by the CLI dispatcher)
// ---------------------------------------------------------------------------

export const examplesCmd: Command = {
  name: 'examples',
  summary: 'List, search, and read example claims',
  help,
  main: async (args, cwd) => {
    const result = await run(args, cwd)
    for (const line of result.diagnostics) err(line)
    if (result.text) {
      const text = typeof result.text === 'string' ? result.text : inkToString(result.text)
      out(text)
    }
    return result.exit
  }
}
