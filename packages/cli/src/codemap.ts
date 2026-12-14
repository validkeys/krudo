import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { parseSync, type Comment } from 'oxc-parser'
import type {
  BindingPattern,
  CallExpression,
  Declaration,
  Decorator,
  ModuleExportName,
  Program
} from '@oxc-project/types'

// ---------------------------------------------------------------------------
// What is read, and what is left out
// ---------------------------------------------------------------------------

/** The default ceiling on the map's text, in characters. */
const DEFAULT_MAX_CHARS = 30_000

/** The longest a doc comment's first line is shown as. */
const DOC_MAX = 120

/**
 * The deepest bracket nesting the parser is given. Past a few thousand the
 * parser overflows its own stack, which ends the process and not the parse,
 * and the limit is lower on some platforms. Nothing written by hand comes
 * near it.
 */
const MAX_NESTING = 200

/** The file types that are parsed for what they export and declare. */
const PARSED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

/** The file types krudo cannot read. Each is listed by its path alone. */
const LISTED_EXTENSIONS = new Set([
  '.vue',
  '.svelte',
  '.astro',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.cs',
  '.php',
  '.ex',
  '.exs',
  '.scala',
  '.dart'
])

/**
 * Folders that are never entered. A dot-folder is never entered either, which
 * covers `.git`, `.next` and `.krudo`. `krudo` holds the claims, which every
 * role already knows.
 */
const SKIPPED_FOLDERS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'krudo',
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  '__fixtures__',
  'fixtures'
])

/** The properties whose call with two arguments registers a route. */
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'del', 'all', 'head', 'options', 'route'])

/** The decorators whose call declares a route or a controller. */
const ROUTE_DECORATORS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Controller', 'Command'])

/** The name of a page: its file name says so, or its type does. */
const PAGE_NAME = /^(page|route|layout)\./
const PAGE_TYPE = /\.(vue|svelte|astro)$/

// ---------------------------------------------------------------------------
// Finding the files
// ---------------------------------------------------------------------------

/** The kind of a file by its name: parsed, listed by path alone, or no source file at all. */
const kindOf = (name: string): 'parsed' | 'listed' | undefined => {
  const lastDot = name.lastIndexOf('.')
  if (lastDot <= 0) return undefined
  const extension = name.slice(lastDot)
  if (PARSED_EXTENSIONS.has(extension)) return 'parsed'
  return LISTED_EXTENSIONS.has(extension) ? 'listed' : undefined
}

/** A test file or a declaration file: neither says what the product has. */
const isTestOrDeclaration = (name: string): boolean => /\.(test|spec)\./.test(name) || /\.d\.[cm]?ts$/.test(name)

/** Every source file under the krudo root, by path with forward slashes, in a stable order. */
const sourceFiles = (root: string): ReadonlyArray<string> => {
  const files: Array<string> = []
  const walk = (dir: string): void => {
    let entries: ReadonlyArray<Dirent>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      // A folder that cannot be read is left out.
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_FOLDERS.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile() && kindOf(entry.name) !== undefined && !isTestOrDeclaration(entry.name)) {
        files.push(relative(root, full).split(sep).join('/'))
      }
    }
  }
  walk(root)
  return files.sort()
}

// ---------------------------------------------------------------------------
// Reading one parsed file
// ---------------------------------------------------------------------------

/**
 * An exported name and where it is declared, so the doc comment above it can
 * be found. `after` is where that comment must begin: a comment that sits
 * above something else documents that something else.
 */
interface ExportedName {
  readonly name: string
  readonly anchor: number
  readonly after: number
}

/** The name a module export goes by: an identifier, or a string such as `"a-b"`. */
const exportNameOf = (name: ModuleExportName): string => (name.type === 'Identifier' ? name.name : name.value)

/**
 * The names a binding pattern binds, which are the names it exports: the
 * bindings, not the properties read. `export const { a, b: c } = o` exports `a` and `c`.
 */
const bindingNames = (pattern: BindingPattern): ReadonlyArray<string> => {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name]
    case 'AssignmentPattern':
      return bindingNames(pattern.left)
    case 'ArrayPattern':
      return pattern.elements.flatMap((element) =>
        element === null ? [] : element.type === 'RestElement' ? bindingNames(element.argument) : bindingNames(element)
      )
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value)
      )
    default:
      return []
  }
}

/** The names a declaration binds, which are the names it exports. */
const declarationNames = (node: Declaration): ReadonlyArray<string> => {
  switch (node.type) {
    case 'VariableDeclaration':
      return node.declarations.flatMap((declarator) => bindingNames(declarator.id))
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
    case 'TSEmptyBodyFunctionExpression':
    case 'ClassDeclaration':
      return node.id === null ? [] : [node.id.name]
    case 'TSTypeAliasDeclaration':
    case 'TSInterfaceDeclaration':
    case 'TSEnumDeclaration':
    case 'TSImportEqualsDeclaration':
      return [node.id.name]
    case 'TSModuleDeclaration':
      return node.id.type === 'Identifier' ? [node.id.name] : []
    default:
      return []
  }
}

/** What the top level of a file exports, in source order. */
const declaredExports = (program: Program): ReadonlyArray<ExportedName> => {
  const names: Array<ExportedName> = []
  // Where the statement before ends, so a comment above that statement is not taken for this one's.
  let before = 0
  for (const statement of program.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      names.push({ name: 'default', anchor: statement.start, after: before })
    } else if (statement.type === 'ExportAllDeclaration') {
      // `export * as ns from`: the namespace is a name the file exports.
      if (statement.exported !== null)
        names.push({ name: exportNameOf(statement.exported), anchor: statement.start, after: before })
    } else if (statement.type === 'ExportNamedDeclaration') {
      const { declaration, specifiers } = statement
      if (declaration !== null) {
        // A decorator sits above the `export` keyword, so the doc comment is above the decorator.
        const decorators = declaration.type === 'ClassDeclaration' ? declaration.decorators : []
        const anchor = Math.min(statement.start, ...decorators.map((decorator) => decorator.start))
        for (const name of declarationNames(declaration)) names.push({ name, anchor, after: before })
      }
      // A name in an export list has a doc only from a comment above it inside the list. The exports of
      // the list are documented where they are declared, which the map shows at that file.
      let listedBefore = statement.start
      for (const specifier of specifiers) {
        names.push({ name: exportNameOf(specifier.exported), anchor: specifier.start, after: listedBefore })
        listedBefore = specifier.end
      }
    }
    before = statement.end
  }
  return names
}

/**
 * Whether a source nests brackets deeper than the parser is given. Strings,
 * template literals and comments are stepped over, well enough for a guard:
 * a slip miscounts a bracket or two, and only a generated file comes near.
 */
const nestsTooDeep = (source: string): boolean => {
  let depth = 0
  let at = 0
  while (at < source.length) {
    const char = source.charAt(at)
    if (char === '/' && source.charAt(at + 1) === '/') {
      const end = source.indexOf('\n', at)
      if (end === -1) return false
      at = end + 1
    } else if (char === '/' && source.charAt(at + 1) === '*') {
      const end = source.indexOf('*/', at)
      if (end === -1) return false
      at = end + 2
    } else if (char === "'" || char === '"' || char === '`') {
      // A string ends at its quote or at the end of its line; a backtick string at its backtick.
      at++
      while (at < source.length && source.charAt(at) !== char && (char === '`' || source.charAt(at) !== '\n')) {
        at += source.charAt(at) === '\\' ? 2 : 1
      }
      at++
    } else {
      if (char === '(' || char === '[' || char === '{') {
        if (++depth > MAX_NESTING) return true
      } else if (char === ')' || char === ']' || char === '}') {
        depth--
      }
      at++
    }
  }
  return false
}

/** Where each line of a source starts, so a position can be turned into a line. */
const lineStartsOf = (source: string): ReadonlyArray<number> => {
  const starts: Array<number> = [0]
  for (let newline = source.indexOf('\n'); newline !== -1; newline = source.indexOf('\n', newline + 1)) {
    starts.push(newline + 1)
  }
  return starts
}

/** The line a position is on. */
const lineOf = (lineStarts: ReadonlyArray<number>, position: number): number => {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if ((lineStarts[middle] ?? 0) <= position) low = middle
    else high = middle - 1
  }
  return low
}

/** The first line with words in it, its comment marks and asterisks stripped. */
const firstLineOf = (values: ReadonlyArray<string>, block: boolean): string | undefined => {
  for (const value of values) {
    // The end of a block holds its closing mark, which leaves asterisks at the end of its value.
    const text = block ? value.replace(/[*\s]+$/, '') : value
    for (const line of text.split('\n')) {
      const words = line.replace(/^[\s/*]+/, '').trimEnd()
      if (words !== '') return words.slice(0, DOC_MAX)
    }
  }
  return undefined
}

/**
 * The doc comment above a position and after another: a JSDoc block, or a run
 * of line comments on adjacent lines, ending within the two lines above it.
 * Its first line is what is shown. Undefined when there is none.
 */
const docAbove = (
  comments: ReadonlyArray<Comment>,
  source: string,
  lineStarts: ReadonlyArray<number>,
  anchor: number,
  after: number
): string | undefined => {
  // A comment with code before or after it on its line is not above anything.
  const standsAlone = (comment: Comment): boolean => {
    const firstLine = lineStarts[lineOf(lineStarts, comment.start)] ?? 0
    const nextLine = lineStarts[lineOf(lineStarts, comment.end - 1) + 1] ?? source.length
    return source.slice(firstLine, comment.start).trim() === '' && source.slice(comment.end, nextLine).trim() === ''
  }

  // Comments come in source order, so the last one to end before the anchor is the one above it.
  const last = comments.findLastIndex((comment) => comment.end <= anchor && comment.start >= after)
  const comment = comments[last]
  if (comment === undefined || !standsAlone(comment)) return undefined
  const distance = lineOf(lineStarts, anchor) - lineOf(lineStarts, comment.end - 1)
  if (distance < 1 || distance > 2) return undefined

  if (comment.type === 'Block')
    return source.startsWith('/**', comment.start) ? firstLineOf([comment.value], true) : undefined
  // Line comments on adjacent lines are one doc comment, and its first line is shown.
  let first = last
  while (first > 0) {
    const above = comments[first - 1]
    const below = comments[first]
    if (
      above === undefined ||
      below === undefined ||
      above.type !== 'Line' ||
      above.start < after ||
      lineOf(lineStarts, above.start) + 1 !== lineOf(lineStarts, below.start) ||
      !standsAlone(above)
    ) {
      break
    }
    first--
  }
  return firstLineOf(
    comments.slice(first, last + 1).map((line) => line.value),
    false
  )
}

/** The string a call takes first, when it takes a string first. */
const stringFirstArgument = (call: CallExpression): string | undefined => {
  const first = call.arguments[0]
  return first !== undefined && first.type === 'Literal' && typeof first.value === 'string' ? first.value : undefined
}

/** The name a call is made on: `app.get` and `app['get']` are `get`. */
const propertyName = (call: CallExpression): string | undefined => {
  const callee = call.callee
  if (callee.type !== 'MemberExpression') return undefined
  if (!callee.computed) return callee.property.name
  const property = callee.property
  return property.type === 'Literal' && typeof property.value === 'string' ? property.value : undefined
}

/** The routes, pages and commands a program declares outright, in source order. */
const endpointsOf = (program: Program): ReadonlyArray<string> => {
  const found: Array<{ readonly start: number; readonly text: string }> = []
  // A stack, not recursion: a generated file can nest deeper than the call stack allows.
  const pending: Array<unknown> = [program.body]
  while (pending.length > 0) {
    const node = pending.pop()
    if (Array.isArray(node)) {
      for (const item of node) pending.push(item)
      continue
    }
    if (typeof node !== 'object' || node === null) continue
    const type = (node as { type?: unknown }).type
    if (type === 'CallExpression') {
      const call = node as CallExpression
      const path = stringFirstArgument(call)
      const name = propertyName(call)
      // Two arguments are what keeps out `map.get('key')`.
      if (
        path !== undefined &&
        name !== undefined &&
        ((ROUTE_METHODS.has(name) && call.arguments.length >= 2) || name === 'command')
      ) {
        found.push({ start: call.start, text: `${name} ${path}` })
      }
    } else if (type === 'Decorator') {
      const decorator = node as Decorator
      const call = decorator.expression
      if (
        call.type === 'CallExpression' &&
        call.callee.type === 'Identifier' &&
        ROUTE_DECORATORS.has(call.callee.name)
      ) {
        const path = stringFirstArgument(call)
        if (path !== undefined) found.push({ start: decorator.start, text: `@${call.callee.name} ${path}` })
      }
    }
    for (const key in node) {
      const value = (node as Record<string, unknown>)[key]
      if (typeof value === 'object' && value !== null) pending.push(value)
    }
  }
  return found.sort((a, b) => a.start - b.start).map((endpoint) => endpoint.text)
}

/** What one file exports, each with the first line of the doc comment above it. */
const exportsOf = (program: Program, comments: ReadonlyArray<Comment>, source: string): MappedFile['exports'] => {
  const lineStarts = lineStartsOf(source)
  const seen = new Set<string>()
  return declaredExports(program).flatMap(({ name, anchor, after }) => {
    // An overloaded function is exported under one name several times over.
    if (seen.has(name)) return []
    seen.add(name)
    return [{ name, doc: docAbove(comments, source, lineStarts, anchor, after) }]
  })
}

// ---------------------------------------------------------------------------
// The map
// ---------------------------------------------------------------------------

/** One source file as the map shows it. */
export interface MappedFile {
  /** The file's path relative to the krudo root, with forward slashes. */
  readonly path: string
  /** Whether it was parsed for exports and endpoints, or only listed. */
  readonly parsed: boolean
  /** Routes and commands the file declares outright, in source order, each as it is shown in the text. */
  readonly endpoints: ReadonlyArray<string>
  /** What the file exports, in source order. `default` for a default export. */
  readonly exports: ReadonlyArray<{ readonly name: string; readonly doc: string | undefined }>
}

/** The map of the code: what a role reads, and the same in a form a caller can use. */
export interface CodeMap {
  /** The files the text shows, in the order the text shows them. */
  readonly files: ReadonlyArray<MappedFile>
  /** What a role reads. */
  readonly text: string
  /** How many source files were found. */
  readonly total: number
  /** How many the text shows. */
  readonly shown: number
}

/** What the text says under a file that could not be parsed, and under one the parser is not given. */
const COULD_NOT_PARSE = '(could not be parsed)'
const NESTED_TOO_DEEP = '(nested too deeply to be read)'

/** A file as the map reads it, with the lines it is shown as. */
interface Mapped {
  readonly file: MappedFile
  readonly text: string
}

/** The last line of the text, saying how much of the code it leaves out. */
const marker = (hidden: number, total: number): string => `… and ${hidden} more files of ${total} not shown`

/** Reads one file: its path, then indented under it its endpoints and its exports. */
const mapFile = (absolute: string, path: string): Mapped => {
  const name = basename(path)
  const head = PAGE_NAME.test(name) || PAGE_TYPE.test(path) ? `${path} (page)` : path
  if (kindOf(name) !== 'parsed') return { file: { path, parsed: false, endpoints: [], exports: [] }, text: head }

  // Nothing can be said about a file that cannot be read or parsed, so its line says so.
  const unreadable = (why: string): Mapped => ({
    file: { path, parsed: false, endpoints: [], exports: [] },
    text: `${head}\n  ${why}`
  })
  let source: string
  try {
    source = readFileSync(absolute, 'utf8')
  } catch {
    return unreadable(COULD_NOT_PARSE)
  }
  if (nestsTooDeep(source)) return unreadable(NESTED_TOO_DEEP)
  let result: ReturnType<typeof parseSync>
  try {
    result = parseSync(absolute, source)
  } catch {
    return unreadable(COULD_NOT_PARSE)
  }
  // A file with a syntax error is left unread: what the parser salvaged from it may be wrong.
  if (result.errors.some((error) => error.severity === 'Error')) return unreadable(COULD_NOT_PARSE)

  const endpoints = endpointsOf(result.program)
  const exports = exportsOf(result.program, result.comments, source)
  const under = [
    ...endpoints.map((endpoint) => `  ${endpoint}`),
    ...exports.map((entry) => (entry.doc === undefined ? `  ${entry.name}` : `  ${entry.name} — ${entry.doc}`))
  ]
  return { file: { path, parsed: true, endpoints, exports }, text: [head, ...under].join('\n') }
}

/**
 * Maps the code under the krudo root: every source file, wherever it sits and
 * whatever language it is in, with what each file exports and the routes,
 * pages and commands it declares outright.
 *
 * Nothing here decides anything. The map says what is there, and how much of
 * it the map leaves out, so that a role can trust it.
 */
export const codeMap = (root: string, options?: { readonly maxChars?: number | undefined }): CodeMap => {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS
  const paths = sourceFiles(root)
  const total = paths.length
  const files: Array<MappedFile> = []
  const blocks: Array<string> = []
  // The length of the text shown so far, before any marker.
  let length = 0
  for (const [index, path] of paths.entries()) {
    const { file, text } = mapFile(join(root, path), path)
    // A newline joins this file to what is already shown.
    const joined = length + (blocks.length > 0 ? 1 : 0) + text.length
    // Files left after this one are named by the marker, and the marker counts.
    const needed = index + 1 < total ? joined + 1 + marker(total - index - 1, total).length : joined
    // The first file is always shown, whatever its size. The first file that does not fit ends the map, so no
    // file after it is read.
    if (blocks.length > 0 && needed > maxChars) break
    files.push(file)
    blocks.push(text)
    length = joined
  }
  const shown = files.length
  const lines = shown < total ? [...blocks, marker(total - shown, total)] : blocks
  return { files, text: lines.join('\n'), total, shown }
}
