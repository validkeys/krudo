/**
 * The shared symbol vocabulary: the kinds of declaration the in-process
 * symbol table knows, one hit, and the lookup contract over them. The shape
 * is fixed here so the D5 gate and `evidence search` speak one language.
 */

/**
 * The kinds of declaration the in-process symbol table knows.
 */
export type SymbolKind = 'function' | 'class' | 'interface' | 'method' | 'type' | 'constant'

/**
 * One declaration the in-process symbol table found.
 */
export interface SymbolHit {
  readonly name: string
  readonly kind: SymbolKind
  readonly path: string
  /** The 1-based line of the declaration's name token. */
  readonly line: number
  /** What read the declaration: oxc for TS/JS, the tree-sitter grammar otherwise. */
  readonly source: 'oxc' | 'tree-sitter'
}

/**
 * A lookup over the declarations of a krudo root. The options exist from the
 * start so consumers never need an interface change later.
 */
export interface SymbolTable {
  lookup(query: string, options?: { readonly fuzzy?: boolean; readonly prefix?: boolean }): ReadonlyArray<SymbolHit>
}
