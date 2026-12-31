import { parseSync } from 'oxc-parser'
import type { Class, MethodDefinition, TSInterfaceDeclaration, TSTypeAliasDeclaration } from '@oxc-project/types'
import type { SymbolHit } from '@krudo/core'

// ---------------------------------------------------------------------------
// The line a position is on (mirroring codemap's line logic)
// ---------------------------------------------------------------------------

/** Where each line of a source starts, so a position can be turned into a line. */
const lineStartsOf = (source: string): ReadonlyArray<number> => {
  const starts: Array<number> = [0]
  for (let newline = source.indexOf('\n'); newline !== -1; newline = source.indexOf('\n', newline + 1)) {
    starts.push(newline + 1)
  }
  return starts
}

/** The 1-based line a position is on. */
const lineAt = (lineStarts: ReadonlyArray<number>, position: number): number => {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if ((lineStarts[middle] ?? 0) <= position) low = middle
    else high = middle - 1
  }
  return low + 1
}

// ---------------------------------------------------------------------------
// The TS/JS half: symbols from the oxc parser, the parser codemap already uses
// ---------------------------------------------------------------------------

/** The names a binding pattern binds: the bindings, not the properties read. */
const bindingPatternNames = (pattern: unknown): ReadonlyArray<string> => {
  const node = pattern as {
    type: string
    name?: string
    left?: unknown
    elements?: unknown[]
    properties?: unknown[]
    argument?: unknown
    value?: unknown
  }
  switch (node.type) {
    case 'Identifier':
      return [node.name!]
    case 'AssignmentPattern':
      return bindingPatternNames(node.left)
    case 'ArrayPattern':
      return node.elements!.flatMap((element) =>
        element === null
          ? []
          : (element as { type: string }).type === 'RestElement'
            ? bindingPatternNames((element as { argument: unknown }).argument)
            : bindingPatternNames(element)
      )
    case 'ObjectPattern':
      return node.properties!.flatMap((property) => {
        const p = property as { type: string; argument?: unknown; value?: unknown }
        return bindingPatternNames(p.type === 'RestElement' ? p.argument : p.value)
      })
    default:
      return []
  }
}

/** The names a class body's methods bind, one level deep; nested classes are not walked. */
const methodHits = (klass: Class, path: string, lineStarts: ReadonlyArray<number>): ReadonlyArray<SymbolHit> =>
  klass.body.body.flatMap((member) => {
    if (member.type !== 'MethodDefinition') return []
    const method = member as MethodDefinition
    const key = method.key as { type: string; name?: string; value?: unknown }
    const name =
      key.type === 'Identifier' || key.type === 'PrivateIdentifier'
        ? key.name
        : key.type === 'StringLiteral'
          ? String(key.value)
          : undefined
    return name === undefined
      ? []
      : [{ name, kind: 'method' as const, path, line: lineAt(lineStarts, method.key.start), source: 'oxc' as const }]
  })

/**
 * Reads the declarations of one TypeScript or JavaScript source with the oxc
 * parser — the parser codemap already uses, so one parse serves both the map
 * and the table, and no tree-sitter grammar is loaded for TS/JS.
 *
 * Only the top level is walked, plus a class body one level deep: the table
 * is a table of declarations, not of every binding. `export const` is the
 * only constant kind here — `let`/`var` rebind and a plain `const` is private
 * to its module, so neither is a constant of the table. Export itself does
 * not matter for the other kinds: a declaration counts whether it is
 * exported or not.
 *
 * A file that cannot be parsed gives nothing at all, the codemap posture:
 * what the parser salvages from a broken file may be wrong, so no hit is
 * better than a wrong one. This file never throws on a bad source.
 */
export const tsJsSymbols = (source: string, path: string): ReadonlyArray<SymbolHit> => {
  let result: ReturnType<typeof parseSync>
  try {
    result = parseSync(path, source)
  } catch {
    return []
  }
  if (result.errors.some((error) => error.severity === 'Error')) return []

  const lineStarts = lineStartsOf(source)
  const hits: Array<SymbolHit> = []
  for (const statement of result.program.body) {
    // Export matters only for the constant rule; the declaration inside is walked either way.
    const exported = statement.type === 'ExportNamedDeclaration'
    const node = exported ? statement.declaration : statement
    if (node === null) continue
    switch (node.type) {
      case 'FunctionDeclaration':
        if (node.id !== null)
          hits.push({
            name: node.id.name,
            kind: 'function',
            path,
            line: lineAt(lineStarts, node.id.start),
            source: 'oxc'
          })
        break
      case 'ClassDeclaration':
        if (node.id !== null)
          hits.push({ name: node.id.name, kind: 'class', path, line: lineAt(lineStarts, node.id.start), source: 'oxc' })
        hits.push(...methodHits(node, path, lineStarts))
        break
      case 'TSInterfaceDeclaration': {
        const face = node as TSInterfaceDeclaration
        hits.push({
          name: face.id.name,
          kind: 'interface',
          path,
          line: lineAt(lineStarts, face.id.start),
          source: 'oxc'
        })
        break
      }
      case 'TSTypeAliasDeclaration': {
        const alias = node as TSTypeAliasDeclaration
        hits.push({ name: alias.id.name, kind: 'type', path, line: lineAt(lineStarts, alias.id.start), source: 'oxc' })
        break
      }
      case 'TSEnumDeclaration':
        hits.push({ name: node.id.name, kind: 'type', path, line: lineAt(lineStarts, node.id.start), source: 'oxc' })
        break
      // A named module is a declaration; `declare module "x"` (a string id) is not a name to find.
      case 'TSModuleDeclaration':
        if (node.id.type === 'Identifier')
          hits.push({ name: node.id.name, kind: 'type', path, line: lineAt(lineStarts, node.id.start), source: 'oxc' })
        break
      case 'VariableDeclaration':
        if (exported && node.kind === 'const') {
          for (const declarator of node.declarations) {
            for (const name of bindingPatternNames(declarator.id)) {
              hits.push({ name, kind: 'constant', path, line: lineAt(lineStarts, declarator.id.start), source: 'oxc' })
            }
          }
        }
        break
      default:
        break
    }
  }
  return hits
}
