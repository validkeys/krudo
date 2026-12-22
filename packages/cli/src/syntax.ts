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
}

/** What the extractor gives for one file. */
export type Extraction =
  | {
      readonly kind: 'imports'
      readonly imports: ReadonlyArray<ImportSpec>
      /** True when the file did not parse cleanly; the imports are what could still be read. */
      readonly parseError: boolean
    }
  | { readonly kind: 'unverified'; readonly reason: string; readonly verifiedBy: string }

/** How to extract imports from one language: a grammar and a query whose `spec` capture is the import statement. */
interface Extractor {
  readonly grammar: () => unknown
  readonly query: string
  /** Reads the specifier off the captured statement. */
  readonly specifierOf: (spec: { readonly text: string }) => string
}

interface LanguageSpec {
  readonly language: Language
  readonly extensions: ReadonlyArray<string>
  readonly extractor: Extractor | undefined
}

// tree-sitter ships a CommonJS module whose named exports Node's ESM loader
// cannot see, so it is loaded through require and typed by its own d.ts.
const require = createRequire(import.meta.url)
const TreeSitter: typeof import('tree-sitter') = require('tree-sitter')
type Query = InstanceType<typeof TreeSitter.Query>
type SyntaxNode = ReturnType<InstanceType<typeof TreeSitter>['parse']>['rootNode']

let parser: InstanceType<typeof TreeSitter> | undefined
const queries = new Map<unknown, Query>()

const grammarOf = (pkg: string): (() => unknown) => {
  let grammar: unknown
  return () => {
    grammar ??= (require(pkg) as { readonly default?: unknown }).default ?? require(pkg)
    return grammar
  }
}

const STRIPPED = /^"([^"]*)"|^'([^']*)'|^`([^`]*)`$/
const quoted = (spec: { readonly text: string }): string => {
  const match = STRIPPED.exec(spec.text.trim())
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? spec.text.trim()
}

/** Go: `import_spec` nodes; the path is the interpreted string literal. */
const go: Extractor = {
  grammar: grammarOf('tree-sitter-go'),
  query: '(import_spec path: (interpreted_string_literal) @path) @spec',
  specifierOf: (spec) => {
    const match = /"([^"]*)"/.exec(spec.text)
    return match?.[1] ?? quoted(spec)
  }
}

const specs: ReadonlyArray<LanguageSpec> = [
  { language: 'go', extensions: ['.go'], extractor: go },
  { language: 'ts', extensions: ['.ts', '.tsx', '.mts', '.cts'], extractor: undefined },
  { language: 'js', extensions: ['.js', '.jsx', '.mjs', '.cjs'], extractor: undefined },
  { language: 'python', extensions: ['.py'], extractor: undefined },
  { language: 'java', extensions: ['.java'], extractor: undefined },
  { language: 'kotlin', extensions: ['.kt', '.kts'], extractor: undefined }
]

/** The language of a file, by its extension; undefined when krudo does not read that kind of file. */
export const languageOf = (path: string): Language | undefined =>
  specs.find((spec) => spec.extensions.some((extension) => path.toLowerCase().endsWith(extension)))?.language

const specOf = (path: string): LanguageSpec | undefined =>
  specs.find((spec) => spec.extensions.some((extension) => path.toLowerCase().endsWith(extension)))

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
 * kind of file; `unverified` when the language is recognised but has no
 * extractor yet, saying what would verify it.
 */
export const extractImports = (source: string, path: string): Extraction | undefined => {
  const spec = specOf(path)
  if (spec === undefined) return undefined
  const extractor = spec.extractor
  if (extractor === undefined) {
    return { kind: 'unverified', reason: 'no extractor yet', verifiedBy: `a ${spec.language} import extractor` }
  }
  const grammar = extractor.grammar()
  parser ??= new TreeSitter()
  parser.setLanguage(grammar as never)
  let query = queries.get(grammar)
  if (query === undefined) {
    query = new TreeSitter.Query(grammar as never, extractor.query)
    queries.set(grammar, query)
  }
  const tree = parser.parse(source)
  const imports = query
    .matches(tree.rootNode)
    .map((match) => match.captures.find((capture) => capture.name === 'spec')!.node)
    .map((node: SyntaxNode) => ({ specifier: extractor.specifierOf(node), line: node.startPosition.row + 1 }))
  return { kind: 'imports', imports, parseError: tree.rootNode.hasError }
}
