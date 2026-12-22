import { createRequire } from 'node:module'

// ---------------------------------------------------------------------------
// Languages krudo reads (F4, F11)
// ---------------------------------------------------------------------------

/** A language krudo recognises by file extension. */
export type Language = 'go' | 'ts' | 'js' | 'python' | 'java' | 'kotlin'

/** Every language krudo recognises, in the order the coverage line lists them. */
export const languages: ReadonlyArray<Language> = ['go', 'ts', 'js', 'python', 'java', 'kotlin']

/** One import as extracted: what was imported, and the line it is on. */
export interface ImportSpec {
  /** The import as written: a module path, a package, or a relative specifier. Quotes are stripped. */
  readonly specifier: string
  /** The 1-based line of the import statement. */
  readonly line: number
  /**
   * Python only: the names a `from` statement binds. Each may be a module
   * of the one named; whether it is one is the resolver's to say (F5).
   */
  readonly names?: ReadonlyArray<string> | undefined
}

/** What the extractor gives for one file. */
export interface Extraction {
  readonly kind: 'imports'
  readonly imports: ReadonlyArray<ImportSpec>
  /** True when the file did not parse cleanly. */
  readonly parseError: boolean
}

/** A grammar package, and the grammar to take from it when it holds several. */
interface GrammarSpec {
  readonly pkg: string
  readonly pick?: string | undefined
}

/** How to extract imports from one set of file extensions: a grammar, a query, and a reader of its matches. */
interface Extractor {
  readonly language: Language
  readonly extensions: ReadonlyArray<string>
  readonly grammar: GrammarSpec
  readonly query: string
  /** Reads the imports off the query's matches, in the order the file has them. */
  readonly read: (matches: ReadonlyArray<QueryMatch>) => ReadonlyArray<ImportSpec>
}

// tree-sitter ships a CommonJS module whose named exports Node's ESM loader
// cannot see, so it is loaded through require and typed by its own d.ts. The
// grammar packages ship no types.
const require = createRequire(import.meta.url)
const TreeSitter: typeof import('tree-sitter') = require('tree-sitter')
type Query = InstanceType<typeof TreeSitter.Query>
type QueryMatch = ReturnType<Query['matches']>[number]
export type SyntaxNode = ReturnType<InstanceType<typeof TreeSitter>['parse']>['rootNode']

let parser: InstanceType<typeof TreeSitter> | undefined
const grammarCache = new Map<string, unknown>()
const queryCache = new Map<unknown, Map<string, Query>>()

const grammarOf = (spec: GrammarSpec): unknown => {
  const key = `${spec.pkg}:${spec.pick ?? ''}`
  let grammar = grammarCache.get(key)
  if (grammar === undefined) {
    const mod = require(spec.pkg) as { readonly default?: Record<string, unknown> }
    const loaded = (mod.default ?? mod) as Record<string, unknown>
    grammar = spec.pick === undefined ? loaded : loaded[spec.pick]
    grammarCache.set(key, grammar)
  }
  return grammar
}

const queryFor = (grammar: unknown, source: string): Query => {
  let bySource = queryCache.get(grammar)
  if (bySource === undefined) {
    bySource = new Map()
    queryCache.set(grammar, bySource)
  }
  let query = bySource.get(source)
  if (query === undefined) {
    query = new TreeSitter.Query(grammar as never, source)
    bySource.set(source, query)
  }
  return query
}

/**
 * Parses a file with the grammar its extension names and runs a query over
 * the tree. Undefined when krudo does not read that kind of file. One parser
 * serves every grammar: it is set afresh for each file.
 *
 * A text predicate in a query must sit inside its pattern's parentheses: this
 * binding ignores one written after the closing parenthesis.
 */
export const queryTree = (
  source: string,
  path: string,
  query: string
):
  | { readonly matches: ReadonlyArray<QueryMatch>; readonly root: SyntaxNode; readonly parseError: boolean }
  | undefined => {
  const spec = specOf(path)
  if (spec === undefined) return undefined
  const grammar = grammarOf(spec.grammar)
  parser ??= new TreeSitter()
  parser.setLanguage(grammar as never)
  const tree = parser.parse(source)
  return {
    matches: queryFor(grammar, query).matches(tree.rootNode),
    root: tree.rootNode,
    parseError: tree.rootNode.hasError
  }
}

const lineOf = (node: SyntaxNode): number => node.startPosition.row + 1

const capture = (match: QueryMatch, name: string): SyntaxNode => match.captures.find((c) => c.name === name)!.node

const byLine = (imports: ReadonlyArray<ImportSpec>): ReadonlyArray<ImportSpec> =>
  [...imports].sort((a, b) => a.line - b.line)

// ---------------------------------------------------------------------------
// The extractors
// ---------------------------------------------------------------------------

/**
 * TypeScript and JavaScript: every statement that names a module. A dynamic
 * `import()` is read as a call; a type position `import('x')` too, which is
 * right, since the type is a dependency on the module.
 */
const tsJs: Extractor = {
  language: 'ts',
  extensions: ['.ts', '.mts', '.cts'],
  grammar: { pkg: 'tree-sitter-typescript', pick: 'typescript' },
  query: `
(import_statement source: (string (string_fragment) @spec)) @stmt
(import_statement (import_require_clause source: (string (string_fragment) @spec))) @stmt
(export_statement source: (string (string_fragment) @spec)) @stmt
(call_expression function: (import) arguments: (arguments (string (string_fragment) @spec))) @stmt
(call_expression function: (identifier) @req arguments: (arguments (string (string_fragment) @spec)) (#eq? @req "require")) @stmt
`,
  read: (matches) =>
    byLine(
      matches.map((match) => ({
        specifier: capture(match, 'spec').text,
        line: lineOf(capture(match, 'stmt'))
      }))
    )
}

const tsx: Extractor = {
  ...tsJs,
  extensions: ['.tsx'],
  grammar: { pkg: 'tree-sitter-typescript', pick: 'tsx' }
}

/** The query without `import x = require()`: that statement is TypeScript's, and the JavaScript grammar has no node for it. */
const jsQuery = `
(import_statement source: (string (string_fragment) @spec)) @stmt
(export_statement source: (string (string_fragment) @spec)) @stmt
(call_expression function: (import) arguments: (arguments (string (string_fragment) @spec))) @stmt
(call_expression function: (identifier) @req arguments: (arguments (string (string_fragment) @spec)) (#eq? @req "require")) @stmt
`

const js: Extractor = {
  ...tsJs,
  language: 'js',
  extensions: ['.js', '.jsx', '.mjs', '.cjs'],
  grammar: { pkg: 'tree-sitter-javascript' },
  query: jsQuery
}

/** Go: `import_spec` nodes; the path is the interpreted string literal. */
const go: Extractor = {
  language: 'go',
  extensions: ['.go'],
  grammar: { pkg: 'tree-sitter-go' },
  query: '(import_spec path: (interpreted_string_literal) @path) @spec',
  read: (matches) =>
    byLine(
      matches.map((match) => {
        const spec = capture(match, 'spec')
        const hit = /"([^"]*)"/.exec(spec.text)
        return { specifier: hit?.[1] ?? capture(match, 'path').text.replace(/^"|"$/g, ''), line: lineOf(spec) }
      })
    )
}

/** The module a Python child names: a dotted name, or the name an alias renames. */
const pythonModuleOf = (node: SyntaxNode): string =>
  node.type === 'aliased_import' ? node.childForFieldName('name')!.text : node.text

/**
 * Python: `import a.b`, an alias, several on one line; `from m import …`
 * with the names it binds, relative or not. A `from __future__` statement is
 * a statement of its own kind and is read the same way.
 */
const python: Extractor = {
  language: 'python',
  extensions: ['.py'],
  grammar: { pkg: 'tree-sitter-python' },
  query: '(import_statement) @stmt (import_from_statement) @stmt (future_import_statement) @stmt',
  read: (matches) =>
    byLine(
      matches.flatMap((match) => {
        const stmt = capture(match, 'stmt')
        const line = lineOf(stmt)
        const bound = stmt.namedChildren.filter((child) =>
          ['dotted_name', 'aliased_import', 'wildcard_import'].includes(child.type)
        )
        if (stmt.type === 'import_statement') {
          return bound.map((child) => ({ specifier: pythonModuleOf(child), line }))
        }
        // A `from __future__` statement names no module node: `__future__` is an anonymous word.
        if (stmt.type === 'future_import_statement')
          return [{ specifier: '__future__', line, names: bound.map(pythonModuleOf) }]
        const module = stmt.childForFieldName('module_name')!
        const names = bound.filter((child) => child.type !== 'wildcard_import' && child !== module).map(pythonModuleOf)
        return [{ specifier: module.text, line, names }]
      })
    )
}

/** Java and Kotlin write an import as `import [static] a.b.C[.*][ as d];`: the text is the specifier. */
const JVM_IMPORT = /^import\s+(?:static\s+)?([\w.]+?)(\.\*)?(?:\s+as\s+[\w.]+)?;?$/

const jvmRead =
  (specifierOf: (hit: RegExpExecArray) => string): Extractor['read'] =>
  (matches) =>
    byLine(
      matches.flatMap((match) => {
        const stmt = capture(match, 'stmt')
        const hit = JVM_IMPORT.exec(stmt.text.replace(/\s+/g, ' ').trim())
        return hit === null ? [] : [{ specifier: specifierOf(hit), line: lineOf(stmt) }]
      })
    )

const java: Extractor = {
  language: 'java',
  extensions: ['.java'],
  grammar: { pkg: 'tree-sitter-java' },
  query: '(import_declaration) @stmt',
  read: jvmRead((hit) => `${hit[1]}${hit[2] ?? ''}`)
}

const kotlin: Extractor = {
  language: 'kotlin',
  extensions: ['.kt', '.kts'],
  grammar: { pkg: '@tree-sitter-grammars/tree-sitter-kotlin' },
  query: '(import) @stmt',
  read: java.read
}

const extractors: ReadonlyArray<Extractor> = [go, tsJs, tsx, js, python, java, kotlin]

/** The language of a file, by its extension; undefined when krudo does not read that kind of file. */
export const languageOf = (path: string): Language | undefined => specOf(path)?.language

const specOf = (path: string): Extractor | undefined =>
  extractors.find((spec) => spec.extensions.some((extension) => path.toLowerCase().endsWith(extension)))

/** Directories that hold dependencies or build output, never the project's own code. */
const SKIPPED_DIRS = ['node_modules', '.git', 'dist', 'vendor', '.krudo']

/** Of a list of files, the source files krudo can read: sorted, unique, outside dependencies and build output. */
export const sourceFiles = (files: ReadonlyArray<string>): ReadonlyArray<string> => {
  const kept = files.filter((file) => {
    if (languageOf(file) === undefined) return false
    const dirs = file.split('/')
    return !dirs.slice(0, -1).some((dir) => SKIPPED_DIRS.includes(dir))
  })
  return [...new Set(kept)].sort()
}

/**
 * Extracts the imports of one file. Undefined when krudo does not read that
 * kind of file. A file that did not parse cleanly still gives the imports
 * that were read, with `parseError` set.
 */
export const extractImports = (source: string, path: string): Extraction | undefined => {
  const spec = specOf(path)
  if (spec === undefined) return undefined
  const grammar = grammarOf(spec.grammar)
  parser ??= new TreeSitter()
  parser.setLanguage(grammar as never)
  const tree = parser.parse(source)
  return {
    kind: 'imports',
    imports: spec.read(queryFor(grammar, spec.query).matches(tree.rootNode)),
    parseError: tree.rootNode.hasError
  }
}
