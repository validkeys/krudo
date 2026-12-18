import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// Example — one entry in the library
// ---------------------------------------------------------------------------

/** One example in the library, parsed from its markdown front matter. */
export interface Example {
  /** Stable identifier, e.g. "fulfilled-happy-path". Derived from the filename. */
  readonly id: string
  /** Short human-readable title. */
  readonly title: string
  /** Comma-separated tags (e.g. "fulfilled, domain, api"). */
  readonly tags: ReadonlyArray<string>
  /** One-sentence description shown in list output. */
  readonly description: string
  /** The full markdown body (everything after the front matter). */
  readonly body: string
  /** Where this example came from: 'builtin' or 'project'. */
  readonly source: 'builtin' | 'project'
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parses YAML-style front matter from a markdown string. Returns fields + body. */
const parseFrontMatter = (text: string): { fields: Record<string, string>; body: string } => {
  const fence = '---'
  if (!text.startsWith(fence)) return { fields: {}, body: text }
  const end = text.indexOf('\n---', fence.length)
  if (end === -1) return { fields: {}, body: text }
  const header = text.slice(fence.length, end).trim()
  const body = text.slice(end + 4).trimStart()
  const fields: Record<string, string> = {}
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    fields[key] = value
  }
  return { fields, body }
}

/** Parses one markdown file into an Example. Returns undefined when front matter is missing or invalid. */
const parseExample = (file: string, source: 'builtin' | 'project'): Example | undefined => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const { fields, body } = parseFrontMatter(text)
  const id = fields['id'] ?? file.replace(/\.md$/, '').split('/').pop() ?? 'unknown'
  const title = fields['title'] ?? id
  const description = fields['description'] ?? ''
  const tags = (fields['tags'] ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  if (!body.trim()) return undefined
  return { id, title, tags, description, body, source }
}

/** Reads all .md files from a directory and parses them as examples. */
const loadDir = (dir: string, source: 'builtin' | 'project'): ReadonlyArray<Example> => {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((e) => {
        const ex = parseExample(join(dir, e.name), source)
        return ex !== undefined ? [ex] : []
      })
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Built-in directory
// ---------------------------------------------------------------------------

/** The directory that ships with the CLI, beside this file. */
const builtinDir = (): string => join(fileURLToPath(import.meta.url), '..', 'examples')

// ---------------------------------------------------------------------------
// loadExamples — the main entry point
// ---------------------------------------------------------------------------

/**
 * Loads the full example library.
 *
 * Built-ins are loaded first, then project-local examples from
 * `<pkgPath>/krudo/examples/`. Project-local examples with the same id as a
 * built-in replace the built-in.
 */
export const loadExamples = (pkgPath?: string): ReadonlyArray<Example> => {
  const builtin = loadDir(builtinDir(), 'builtin')
  const local = pkgPath !== undefined ? loadDir(join(pkgPath, 'krudo', 'examples'), 'project') : []

  // Project-local examples override built-ins with the same id.
  const byId = new Map<string, Example>()
  for (const ex of builtin) byId.set(ex.id, ex)
  for (const ex of local) byId.set(ex.id, ex)

  return [...byId.values()]
}

// ---------------------------------------------------------------------------
// Helpers — list, search, get
// ---------------------------------------------------------------------------

/** Returns all examples, sorted by source (builtin first) then id. */
export const listExamples = (pkgPath?: string): ReadonlyArray<Example> => {
  const all = loadExamples(pkgPath)
  return [...all].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'builtin' ? -1 : 1
    return a.id.localeCompare(b.id)
  })
}

/**
 * Searches examples by query string.
 * Matches against id, title, description, and tags (case-insensitive substring).
 */
export const searchExamples = (query: string, pkgPath?: string): ReadonlyArray<Example> => {
  const q = query.toLowerCase()
  return listExamples(pkgPath).filter(
    (ex) =>
      ex.id.toLowerCase().includes(q) ||
      ex.title.toLowerCase().includes(q) ||
      ex.description.toLowerCase().includes(q) ||
      ex.tags.some((t) => t.toLowerCase().includes(q))
  )
}

/** Returns one example by exact id, or undefined when not found. */
export const getExample = (id: string, pkgPath?: string): Example | undefined =>
  loadExamples(pkgPath).find((ex) => ex.id === id)

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Renders an example for terminal output: title, source badge, description, then body. */
export const renderExample = (ex: Example): string => {
  const badge = ex.source === 'project' ? ' [project]' : ' [builtin]'
  const tagLine = ex.tags.length > 0 ? `tags: ${ex.tags.join(', ')}\n` : ''
  return `# ${ex.title}${badge}\n${tagLine}\n${ex.body}`
}

/** Renders a one-line summary of an example for list output. */
export const renderExampleSummary = (ex: Example): string => {
  const badge = ex.source === 'project' ? '[project]' : '[builtin]'
  return `${badge} ${ex.id.padEnd(36)} ${ex.description}`
}
