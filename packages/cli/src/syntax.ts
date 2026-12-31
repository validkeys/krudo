import { createRequire } from 'node:module'
import { type ArchitectureLanguage, architectureLanguages } from '@krudo/core'

// ---------------------------------------------------------------------------
// Languages krudo reads (F4, F11)
// ---------------------------------------------------------------------------

/** A language krudo recognises by file extension: the names `designs.languages` takes. */
export type Language = ArchitectureLanguage

/** Every language krudo recognises, in the order the coverage line lists them. */
export const languages: ReadonlyArray<Language> = architectureLanguages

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
  /**
   * TypeScript and JavaScript only: the specifier is a directory prefix a
   * template literal named (`./plugins/`), not one module. The caller places
   * the file under the prefix, not at one module.
   */
  readonly prefix?: true | undefined
}

/** Why an import list may be short, and what would make it whole. */
export interface ShortList {
  readonly reason: 'an import names no module' | 'parse error'
  readonly verifiedBy: string
}

/** What the extractor gives for one file. */
export interface Extraction {
  readonly kind: 'imports'
  readonly imports: ReadonlyArray<ImportSpec>
  /** True when the file did not parse cleanly. */
  readonly parseError: boolean
  /**
   * Why the list may be short; undefined when it is whole. tree-sitter reads
   * a file from left to right, so an error after the last import that holds
   * no import cannot change the imports before it. A file whose list may be
   * short is unverified (decision 24).
   */
  readonly listShort: ShortList | undefined
}

/** A grammar package, and the grammar to take from it when it holds several. */
interface GrammarSpec {
  readonly pkg: string
  readonly pick?: string | undefined
}

/** One import and the statement it came from. */
interface Read {
  readonly spec: ImportSpec
  readonly node: SyntaxNode
}

/** One declaration as the reader gives it: the name token, its kind, and the line. */
export interface Declaration {
  /** The declaration's name, as written: `Greet`, `Speaker`, `MAX_ITEMS`. */
  readonly name: string
  readonly kind: 'function' | 'class' | 'interface' | 'method' | 'type' | 'constant'
  /** The 1-based line of the name token, not of the whole statement. */
  readonly line: number
}

/** How to extract imports from one set of file extensions: a grammar, two queries, and a reader of their matches. */
interface Extractor {
  readonly language: Language
  readonly extensions: ReadonlyArray<string>
  readonly grammar: GrammarSpec
  /** The import statements with the module each names: `@spec` is the module, `@stmt` the statement. */
  readonly query: string
  /** Every import statement, as `@stmt`. One the query above does not reach names no module. */
  readonly all: string
  /** Reads the imports off the query's matches, each with its statement. */
  readonly read: (matches: ReadonlyArray<QueryMatch>) => ReadonlyArray<Read>
  /**
   * Reads a computed import call the query did not reach into the imports it
   * names. Undefined leaves the statement unplaced. Only TypeScript and
   * JavaScript have it: the dynamic `import()` and `require()` calls.
   */
  readonly dynamic?: (
    stmt: SyntaxNode,
    constMap: ReadonlyMap<string, ReadonlyArray<string>>
  ) => ReadonlyArray<ImportSpec> | undefined
  /**
   * The declarations with their name token captured as `@name`, and the reader
   * that turns the matches into rows. A language whose symbols come from
   * another reader (ts and js, read by oxc) has none.
   */
  readonly declarations?: {
    readonly query: string
    readonly read: (matches: ReadonlyArray<QueryMatch>) => ReadonlyArray<Declaration>
  }
}

// tree-sitter ships a CommonJS module whose named exports Node's ESM loader
// cannot see, so it is loaded through require and typed by its own d.ts. The
// grammar packages ship no types.
const require = createRequire(import.meta.url)
const TreeSitter: typeof import('tree-sitter') = require('tree-sitter')
type Query = InstanceType<typeof TreeSitter.Query>
type QueryMatch = ReturnType<Query['matches']>[number]
/** A node of a syntax tree, as tree-sitter gives it. */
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

/** A file parsed with the grammar its extension names. */
export interface ParsedTree {
  readonly grammar: unknown
  readonly root: SyntaxNode
  readonly parseError: boolean
}

/** Parses a file. Undefined when krudo does not read that kind of file. One parser serves every grammar: it is set afresh for each file. */
export const parseTree = (source: string, path: string): ParsedTree | undefined => {
  const spec = specOf(path)
  if (spec === undefined) return undefined
  const grammar = grammarOf(spec.grammar)
  parser ??= new TreeSitter()
  parser.setLanguage(grammar as never)
  const tree = parser.parse(source)
  return { grammar, root: tree.rootNode, parseError: tree.rootNode.hasError }
}

/**
 * Runs a query over a parsed file. A text predicate in a query must sit
 * inside its pattern's parentheses: this binding ignores one written after
 * the closing parenthesis.
 */
export const queryTree = (parsed: ParsedTree, query: string): ReadonlyArray<QueryMatch> =>
  queryFor(parsed.grammar, query).matches(parsed.root)

const lineOf = (node: SyntaxNode): number => node.startPosition.row + 1

const capture = (match: QueryMatch, name: string): SyntaxNode => match.captures.find((c) => c.name === name)!.node

/**
 * Asserts a `@name` capture is a leaf node — the name token itself, so the
 * line the table reports is the name's line. A failing assertion means the
 * query is wrong, not the data: the message names the query's first line and
 * the node type the query wrongly captured whole.
 */
export const assertNameLeaf = (node: SyntaxNode, query: string): void => {
  if (node.childCount === 0) return
  const firstLine =
    query
      .split('\n')
      .find((line) => line.trim() !== '')
      ?.trim() ?? ''
  throw new Error(
    `@name must capture the name token, but the query '${firstLine}' captured a ${node.type} node with children`
  )
}

/** Every import a reader reached, in the order of the file. */
const specsOf = (read: ReadonlyArray<Read>): ReadonlyArray<ImportSpec> =>
  read.map((r) => r.spec).sort((a, b) => a.line - b.line)

/** The text of every error node: an error holds everything inside it, so its children are not walked. */
const errorTexts = (root: SyntaxNode): ReadonlyArray<string> => {
  const out: Array<string> = []
  const stack: Array<SyntaxNode> = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'ERROR') {
      out.push(node.text)
      continue
    }
    if (node.isMissing) out.push('')
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i)
      if (child !== null) stack.push(child)
    }
  }
  return out
}

/** What makes an error read as an import: every import of the six languages holds one of these. */
const READS_AS_IMPORT = /\bimport\b|\brequire\s*\(/

/** Whether a node or anything in it is an error: an ERROR node, or a token the parser had to invent. */
const holdsError = (node: SyntaxNode): boolean =>
  node.type === 'ERROR' ||
  node.isMissing ||
  Array.from({ length: node.childCount }, (_, i) => node.child(i)).some((child) => child !== null && holdsError(child))

// ---------------------------------------------------------------------------
// The dynamic import: what a computed import call names (issue 28)
// ---------------------------------------------------------------------------

/** The text of a node's string fragment: the quotes sit outside it; the node's own text when the fragment is missing. */
const fragmentText = (node: SyntaxNode): string => {
  const fragment = node.namedChildren.find((child) => child.type === 'string_fragment')
  return fragment === undefined ? node.text : fragment.text
}

const UNWRAPS = new Set(['as_expression', 'satisfies_expression', 'non_null_expression', 'parenthesized_expression'])

/**
 * The expression a TS wrapper holds: as/satisfies/non-null/parenthesised keep
 * it in their first named child, a type assertion in its last (its first is
 * the type arguments). A wrapper with no such child comes back as itself
 * rather than throwing.
 */
const unwrap = (node: SyntaxNode): SyntaxNode => {
  let at = node
  for (;;) {
    if (UNWRAPS.has(at.type)) {
      const inner = at.namedChildren[0]
      if (inner === undefined) return at
      at = inner
    } else if (at.type === 'type_assertion') {
      const inner = at.namedChildren[at.namedChildren.length - 1]
      if (inner === undefined) return at
      at = inner
    } else return at
  }
}

/** The one string a node is when it is a literal whole: a string, or a template with nothing to fill in; otherwise undefined. */
const literalTextOf = (node: SyntaxNode): string | undefined => {
  if (node.type === 'string') return fragmentText(node)
  // A substitution means the text is not whole until the program runs, so it is not a value the map can hold.
  if (node.type === 'template_string' && !node.namedChildren.some((child) => child.type === 'template_substitution'))
    return fragmentText(node)
  return undefined
}

/**
 * Every top-level const the file binds to one statically known string: the
 * pre-pass behind `resolveDynamicImport`. Only the program body is read — a
 * closure's private const is not a placement. A name declared again is
 * replaced: the file reads top to bottom, and the last binding wins. The
 * caller builds the map once per file and passes it to every dynamic import
 * of that file.
 */
export const constMapOf = (root: SyntaxNode): ReadonlyMap<string, ReadonlyArray<string>> => {
  const map = new Map<string, ReadonlyArray<string>>()
  for (const child of root.namedChildren) {
    const declaration =
      child.type === 'lexical_declaration' && child.child(0)?.text === 'const'
        ? child
        : child.type === 'export_statement'
          ? child.namedChildren.find(
              (inner) => inner.type === 'lexical_declaration' && inner.child(0)?.text === 'const'
            )
          : undefined
    if (declaration === undefined) continue
    for (const declarator of declaration.namedChildren) {
      if (declarator.type !== 'variable_declarator') continue
      const name = declarator.childForFieldName('name')
      // A destructuring or default pattern binds no one name the map could key.
      if (name === null || name.type !== 'identifier') continue
      const init = declarator.childForFieldName('value')
      if (init === null) continue
      const value = literalTextOf(unwrap(init))
      if (value === undefined) continue
      map.set(name.text, [value])
    }
  }
  return map
}

/**
 * Says what one computed `import(...)` argument names, against the const map
 * `constMapOf` built for the same file. The caller builds the map once per
 * file and passes it in (O(n+m), not O(n×m)). Five tiers, in order, through
 * the TS wrappers: a string literal or a pure template names one module
 * exactly; a template with substitutions names the prefix the file reads
 * under, and only when the template does not open with the substitution — a
 * prefix must come from the file's own text, and an empty prefix carries
 * none; a name in the const map names what that const was bound to.
 * Everything else — a `let`, a `var`, a parameter, a call result — is
 * undefined: the file stays unverified, which is honest. `kind: 'prefix'`
 * means "this file imports something under this directory prefix": the
 * caller places it at the prefix, not as one module specifier.
 */
export const resolveDynamicImport = (
  source: SyntaxNode,
  constMap: ReadonlyMap<string, ReadonlyArray<string>>
): { readonly kind: 'exact' | 'prefix'; readonly values: ReadonlyArray<string> } | undefined => {
  const node = unwrap(source)
  const literal = literalTextOf(node)
  if (literal !== undefined) return { kind: 'exact', values: [literal] }
  if (node.type === 'template_string') {
    // The type check is the whole empty-prefix rule: a template that opens with a substitution names no text before it — the empty prefix — so nothing is placed; one that opens with a string_fragment carries that fragment as the prefix.
    const first = node.namedChildren[0]
    if (first === undefined || first.type !== 'string_fragment') return undefined
    return { kind: 'prefix', values: [first.text] }
  }
  if (node.type === 'identifier') {
    const values = constMap.get(node.text)
    return values === undefined ? undefined : { kind: 'exact', values }
  }
  return undefined
}

/** The import statements the all-query caught and the reader did not read: each names no module the query placed. */
const notReachedOf = (parsed: ParsedTree, read: ReadonlyArray<Read>, all: string): ReadonlyArray<QueryMatch> => {
  const reached = new Set(read.map((r) => r.node.id))
  return queryTree(parsed, all).filter((match) => !reached.has(match.captures[0]!.node.id))
}

/**
 * Why an import list may be short, or undefined when it is whole — and what
 * the not-reached statements placed anyway. An error that reads as an import
 * comes first: it may hold one, and nothing is placed from a broken
 * statement. Then an import statement that named no module, as `import(name)`
 * does: a call whose module the file's const map names is placed, and what
 * was placed comes back even when another call still names nothing. A file
 * that parsed cleanly and has no import is whole.
 */
const verdictOf = (
  parsed: ParsedTree,
  read: ReadonlyArray<Read>,
  all: string,
  language: Language,
  dynamic: Extractor['dynamic']
): { readonly listShort: ShortList | undefined; readonly placements: ReadonlyArray<Read> } => {
  const notReached = notReachedOf(parsed, read, all)
  // An error may hold an import whole, or break one where it stands; then it is the grammar that would verify the file.
  if (
    parsed.parseError &&
    (errorTexts(parsed.root).some((text) => READS_AS_IMPORT.test(text)) ||
      notReached.some((match) => holdsError(match.captures[0]!.node)))
  ) {
    return {
      listShort: { reason: 'parse error', verifiedBy: `a ${language} grammar that parses this file` },
      placements: []
    }
  }
  if (notReached.length === 0) return { listShort: undefined, placements: [] }
  // The const map is built once per file and shared by every not-reached call of it.
  const constMap = constMapOf(parsed.root)
  const placements: Array<Read> = []
  const unresolved = notReached.filter((match) => {
    const stmt = match.captures[0]!.node
    const named = dynamic?.(stmt, constMap)
    if (named === undefined) return true
    placements.push(...named.map((spec) => ({ spec, node: stmt })))
    return false
  })
  return {
    listShort:
      unresolved.length === 0
        ? undefined
        : { reason: 'an import names no module', verifiedBy: 'a module written where the import is' },
    placements
  }
}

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
  // A re-export or an `export =` with no module is not an import: only the forms that can name one are counted.
  all: `
(import_statement) @stmt
(call_expression function: (import)) @stmt
(call_expression function: (identifier) @req (arguments) (#eq? @req "require")) @stmt
`,
  read: (matches) =>
    matches.map((match) => {
      const stmt = capture(match, 'stmt')
      return { spec: { specifier: capture(match, 'spec').text, line: lineOf(stmt) }, node: stmt }
    }),
  dynamic: (stmt, constMap) => {
    // Only the two computed calls name a module at run time; everything else the query reached already.
    if (stmt.type !== 'call_expression') return undefined
    const fn = stmt.childForFieldName('function')
    if (fn === null || !(fn.type === 'import' || (fn.type === 'identifier' && fn.text === 'require'))) return undefined
    const arg = stmt.childForFieldName('arguments')?.namedChildren[0]
    if (arg === undefined) return undefined
    const named = resolveDynamicImport(arg, constMap)
    if (named === undefined) return undefined
    const line = lineOf(stmt)
    // A prefix names the directory the file reads under, not one module: one spec, marked.
    return named.values.map((specifier) =>
      named.kind === 'prefix' ? { specifier, line, prefix: true } : { specifier, line }
    )
  }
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

/** The go kinds that read straight off the name token's parent node. */
const GO_KINDS: Record<string, Declaration['kind']> = {
  function_declaration: 'function',
  method_declaration: 'method',
  const_spec: 'constant',
  type_alias: 'type'
}

/** Go: `import_spec` nodes; the path is a string literal, interpreted or raw. */
const go: Extractor = {
  language: 'go',
  extensions: ['.go'],
  grammar: { pkg: 'tree-sitter-go' },
  query: '(import_spec path: (_) @path) @stmt',
  all: '(import_spec) @stmt',
  read: (matches) =>
    matches.map((match) => {
      const stmt = capture(match, 'stmt')
      return {
        spec: { specifier: capture(match, 'path').text.replace(/^["`]|["`]$/g, ''), line: lineOf(stmt) },
        node: stmt
      }
    }),
  /**
   * The kinds off the name token's parent, so one query serves every shape:
   * a struct `type_spec` reads as a class, an `interface_type` as an
   * interface, any other `type_spec` or `type_alias` as a type.
   */
  declarations: {
    query: `
(function_declaration name: (identifier) @name)
(method_declaration name: (field_identifier) @name)
(type_spec name: (type_identifier) @name)
(type_alias name: (type_identifier) @name)
(const_declaration (const_spec name: (identifier) @name))
`,
    read: (matches) =>
      matches.flatMap((match) => {
        const name = capture(match, 'name')
        const parent = name.parent
        if (parent === null) return []
        if (parent.type === 'type_spec') {
          const type = parent.childForFieldName('type')
          const kind = type?.type === 'struct_type' ? 'class' : type?.type === 'interface_type' ? 'interface' : 'type'
          return [{ name: name.text, kind, line: lineOf(name) }]
        }
        const kind = GO_KINDS[parent.type]
        return kind === undefined ? [] : [{ name: name.text, kind, line: lineOf(name) }]
      })
  }
}

const pythonStatements = '(import_statement) @stmt (import_from_statement) @stmt (future_import_statement) @stmt'

/** The module a Python child names: a dotted name, or the name an alias renames. */
const pythonModuleOf = (node: SyntaxNode): string =>
  node.type === 'aliased_import' ? node.childForFieldName('name')!.text : node.text

/** Python constants are ALL_CAPS by convention (PEP 8); anything else is not read as one. */
const PYTHON_CONSTANT = /^[A-Z][A-Z0-9_]*$/

/**
 * Whether an assignment stands at the top of its module. The assignment's
 * parent is an `expression_statement` even at the top level, so "module
 * level" means no function or class sits between it and the module node.
 */
const pythonAtModuleLevel = (node: SyntaxNode): boolean => {
  let up: SyntaxNode | null = node.parent
  while (up !== null) {
    if (up.type === 'module') return true
    if (up.type === 'function_definition' || up.type === 'class_definition') return false
    up = up.parent
  }
  return false
}

/**
 * Python: `import a.b`, an alias, several on one line; `from m import …`
 * with the names it binds, relative or not. A `from __future__` statement is
 * a statement of its own kind and is read the same way.
 */
const python: Extractor = {
  language: 'python',
  extensions: ['.py'],
  grammar: { pkg: 'tree-sitter-python' },
  query: pythonStatements,
  all: pythonStatements,
  read: (matches) =>
    matches.flatMap((match) => {
      const stmt = capture(match, 'stmt')
      const line = lineOf(stmt)
      const bound = stmt.namedChildren.filter((child) =>
        ['dotted_name', 'aliased_import', 'wildcard_import'].includes(child.type)
      )
      const read = (spec: ImportSpec): Read => ({ spec, node: stmt })
      if (stmt.type === 'import_statement')
        return bound.map((child) => read({ specifier: pythonModuleOf(child), line }))
      // A `from __future__` statement names no module node: `__future__` is an anonymous word.
      if (stmt.type === 'future_import_statement') {
        return [read({ specifier: '__future__', line, names: bound.map(pythonModuleOf) })]
      }
      const module = stmt.childForFieldName('module_name')!
      const names = bound.filter((child) => child.type !== 'wildcard_import' && child !== module).map(pythonModuleOf)
      return [read({ specifier: module.text, line, names })]
    }),
  /**
   * Constants are module-level `ALL_CAPS` assignments by convention (PEP 8):
   * lowercase, nested or underscore-led assignments are skipped. There is no
   * method kind: a def inside a class reads as a function.
   */
  declarations: {
    query: `
(function_definition name: (identifier) @name)
(class_definition name: (identifier) @name)
(assignment left: (identifier) @name)
`,
    read: (matches) =>
      matches.flatMap((match): ReadonlyArray<Declaration> => {
        const name = capture(match, 'name')
        const parent = name.parent
        if (parent === null) return []
        if (parent.type === 'assignment') {
          return pythonAtModuleLevel(parent) && PYTHON_CONSTANT.test(name.text)
            ? [{ name: name.text, kind: 'constant', line: lineOf(name) }]
            : []
        }
        const kind = parent.type === 'class_definition' ? 'class' : 'function'
        return [{ name: name.text, kind, line: lineOf(name) }]
      })
  }
}

/** Java and Kotlin write an import as `import [static] a.b.C[.*][ as d];`: the text is the specifier. */
const JVM_IMPORT = /^import\s+(?:static\s+)?([\w.]+?)(\.\*)?(?:\s+as\s+[\w.]+)?;?$/

/** A statement the text does not read as an import gives nothing, which leaves the list not whole. */
const jvmRead =
  (specifierOf: (hit: RegExpExecArray) => string): Extractor['read'] =>
  (matches) =>
    matches.flatMap((match) => {
      const stmt = capture(match, 'stmt')
      const hit = JVM_IMPORT.exec(stmt.text.replace(/\s+/g, ' ').trim())
      return hit === null ? [] : [{ spec: { specifier: specifierOf(hit), line: lineOf(stmt) }, node: stmt }]
    })

/** The java kinds that read straight off the name token's parent node. */
const JAVA_KINDS: Record<string, Declaration['kind']> = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  variable_declarator: 'constant'
}

const java: Extractor = {
  language: 'java',
  extensions: ['.java'],
  grammar: { pkg: 'tree-sitter-java' },
  query: '(import_declaration) @stmt',
  all: '(import_declaration) @stmt',
  read: jvmRead((hit) => `${hit[1]}${hit[2] ?? ''}`),
  /**
   * Java has no `type` or `function` kind: classes and interfaces cover the
   * types, and every function is a method. Constants are `static final`
   * fields — the modifiers must stand in that order, the usual convention.
   */
  declarations: {
    query: `
(class_declaration name: (identifier) @name)
(interface_declaration name: (identifier) @name)
(method_declaration name: (identifier) @name)
(field_declaration (modifiers "static" "final") (variable_declarator name: (identifier) @name))
`,
    read: (matches) =>
      matches.flatMap((match): ReadonlyArray<Declaration> => {
        const name = capture(match, 'name')
        const parent = name.parent
        if (parent === null) return []
        const kind = parent.type === 'method_declaration' ? 'method' : JAVA_KINDS[parent.type]
        return kind === undefined ? [] : [{ name: name.text, kind, line: lineOf(name) }]
      })
  }
}

/**
 * Whether a node sits inside a class body: a fun declared there is a method,
 * a top-level one a function. Object and companion bodies are class bodies
 * too, so their funs read as methods.
 */
const kotlinInClassBody = (node: SyntaxNode): boolean => {
  let up: SyntaxNode | null = node.parent
  while (up !== null) {
    if (up.type === 'class_body') return true
    up = up.parent
  }
  return false
}

const kotlin: Extractor = {
  language: 'kotlin',
  extensions: ['.kt', '.kts'],
  grammar: { pkg: '@tree-sitter-grammars/tree-sitter-kotlin' },
  query: '(import) @stmt',
  all: '(import) @stmt',
  read: java.read,
  /**
   * A fun whose name sits in a class body is a method, a top-level one a
   * function. The grammar reads interface and class alike as a
   * `class_declaration`; the anonymous keyword child tells them apart.
   * Constants are `const val` properties, wherever they stand (top level or
   * in a companion object). There is no `type` kind: the grammar's
   * `type_alias` names no field to read, so aliases are not covered.
   */
  declarations: {
    query: `
(function_declaration name: (identifier) @name)
(class_declaration name: (identifier) @name)
(property_declaration (modifiers (property_modifier "const")) (variable_declaration (identifier) @name))
`,
    read: (matches) =>
      matches.flatMap((match): ReadonlyArray<Declaration> => {
        const name = capture(match, 'name')
        const parent = name.parent
        if (parent === null) return []
        if (parent.type === 'function_declaration')
          return [{ name: name.text, kind: kotlinInClassBody(parent) ? 'method' : 'function', line: lineOf(name) }]
        if (parent.type === 'class_declaration') {
          // The keyword is an anonymous child: "interface" reads as an interface, the rest as a class.
          const isInterface = parent.children.some((child) => child !== null && child.type === 'interface')
          return [{ name: name.text, kind: isInterface ? 'interface' : 'class', line: lineOf(name) }]
        }
        return parent.type === 'variable_declaration' ? [{ name: name.text, kind: 'constant', line: lineOf(name) }] : []
      })
  }
}

const extractors: ReadonlyArray<Extractor> = [go, tsJs, tsx, js, python, java, kotlin]

/**
 * File types krudo reads no symbols of, with the reason, so callers can say
 * what is not covered. They have no language entry: extracting on one gives
 * no answer, never a throw.
 */
export const unsupportedExtensions: Readonly<Record<string, string>> = {
  '.vue': 'no grammar: vue single-file components are not read for symbols',
  '.svelte': 'no grammar: svelte components are not read for symbols',
  '.astro': 'no grammar: astro components are not read for symbols'
}

/**
 * Why krudo reads a path for no symbols, or undefined when its kind is read.
 * The one ends-with test, so every caller agrees with the table above on
 * what is unsupported.
 */
export const unsupportedNoteOf = (path: string): string | undefined => {
  const lower = path.toLowerCase()
  const extension = Object.keys(unsupportedExtensions).find((extension) => lower.endsWith(extension))
  return extension === undefined ? undefined : unsupportedExtensions[extension]
}

/** The language of a file, by its extension; undefined when krudo does not read that kind of file. */
export const languageOf = (path: string): Language | undefined => specOf(path)?.language

const specOf = (path: string): Extractor | undefined =>
  extractors.find((spec) => spec.extensions.some((extension) => path.toLowerCase().endsWith(extension)))

/** Directories that hold dependencies or build output under a name no source directory takes. */
const SKIPPED_DIRS = ['node_modules', '.git', 'dist', 'vendor', '.krudo', '.venv', 'venv', '__pycache__']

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
 * that were read, with `parseError` set; `listShort` says whether the list
 * can be trusted, and if not, why. A computed import whose module the file
 * names — a const, or a template the resolver reads — is placed among the
 * imports it joins.
 */
export const extractImports = (source: string, path: string): Extraction | undefined => {
  const parsed = parseTree(source, path)
  if (parsed === undefined) return undefined
  const spec = specOf(path)!
  const read = spec.read(queryTree(parsed, spec.query))
  const { listShort, placements } = verdictOf(parsed, read, spec.all, spec.language, spec.dynamic)
  return {
    kind: 'imports',
    imports: specsOf([...read, ...placements]),
    parseError: parsed.parseError,
    listShort
  }
}

/**
 * Extracts the declarations of one file: functions, types, constants — the
 * names a symbol search will find. Undefined when krudo does not read that
 * kind of file. Empty when the language has no declaration query: ts and js
 * return empty here, since their symbols come from the oxc parser instead
 * (m2), and tree-sitter would read them a second time. The rows come in the
 * order of the file, sorted by line. Every `@name` capture is checked to be
 * a leaf before reading, so a wrong query fails loudly here rather than
 * quietly reporting a statement's line.
 */
export const extractDeclarations = (source: string, path: string): ReadonlyArray<Declaration> | undefined => {
  const parsed = parseTree(source, path)
  if (parsed === undefined) return undefined
  const spec = specOf(path)!
  if (spec.declarations === undefined) return []
  const query = spec.declarations.query
  const matches = queryTree(parsed, query)
  for (const match of matches) {
    for (const cap of match.captures) {
      if (cap.name === 'name') assertNameLeaf(cap.node, query)
    }
  }
  const read = spec.declarations.read(matches)
  return [...read].sort((a, b) => a.line - b.line)
}
