import type {
  CallExpression,
  Expression,
  ExportNamedDeclaration,
  MemberExpression,
  ObjectExpression,
  Statement,
  VariableDeclaration
} from '@oxc-project/types'
import { parseSync } from 'oxc-parser'

// ---------------------------------------------------------------------------
// AST helpers (moved here from codes.ts so both can share them)
// ---------------------------------------------------------------------------

/** True when the expression is a CallExpression with .pipe as the method. */
export const isPipeCall = (expr: Expression): expr is CallExpression => {
  if (expr.type !== 'CallExpression') return false
  const callee = expr.callee
  if (callee.type !== 'MemberExpression') return false
  const member = callee as MemberExpression
  return member.property.type === 'Identifier' && member.property.name === 'pipe'
}

/**
 * Collect every node in the .pipe chain from outermost to innermost, then the base call.
 * chain[0] is the outermost .pipe(), chain[last] is the base call.
 */
export const pipeChain = (node: CallExpression): ReadonlyArray<CallExpression> => {
  const chain: Array<CallExpression> = []
  let current: Expression = node
  while (isPipeCall(current)) {
    chain.push(current)
    // Safe: isPipeCall guarantees callee is MemberExpression with an `object` field.
    current = (current.callee as MemberExpression).object
  }
  // The base call is the innermost expression; it may not be a CallExpression
  // (e.g. a plain identifier), but insertCode has already verified that init is one.
  chain.push(current as unknown as CallExpression)
  return chain
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** A byte-offset range in source text. */
export interface TextRange {
  /** Inclusive start offset. */
  readonly start: number
  /** Exclusive end offset. */
  readonly end: number
}

/** The source facts of one executor in a claim file. */
export interface ExecutorSource {
  /** The identifier as written, e.g. `App`. */
  readonly tag: string
  /** The act expression text, extracted from the source. */
  readonly act: string
  /** The observe expression text, extracted from the source. */
  readonly observe: string
  /** The range of the act expression in the source text. */
  readonly actRange: TextRange
  /** The range of the observe expression in the source text. */
  readonly observeRange: TextRange
  /**
   * When set, this is a todo executor: the boundary is claimed but not run.
   * The string is the reason as written in the source (e.g. 'remove button not built yet').
   */
  readonly todo?: string | undefined
  /**
   * When set, this is a permanently skipped executor: the boundary is acknowledged
   * but will never run. The string is the reason as written in the source.
   */
  readonly skip?: string | undefined
}

/** The source facts of one exported requirement in a claim file. */
export interface ClaimSource {
  /** The name the requirement is exported under, e.g. `addToCart`. */
  readonly export: string
  /** The plain name from the first argument of `requirement(...)`. */
  readonly name: string
  /** The identifier of the feature argument, e.g. `Cart`. */
  readonly feature: string
  /**
   * The identifier names of the given arguments, in order; null where an
   * argument is not a plain identifier (an inline `given(...)` call or a
   * spread), so positions stay aligned with the runtime `value.givens` array.
   */
  readonly givens: ReadonlyArray<string | null>
  /** The executors in pipe order. */
  readonly executors: ReadonlyArray<ExecutorSource>
  /**
   * When set, the shape of this claim was not understood.
   * The claim is still returned, but its executors may be incomplete.
   */
  readonly unreadable?: string | undefined
}

/** The result of reading a claim file. */
export type ClaimFileSource = { readonly claims: ReadonlyArray<ClaimSource> } | { readonly error: string }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** True when `expr` calls `executor(Tag, { ... })`. */
const isExecutorCall = (expr: Expression): expr is CallExpression =>
  expr.type === 'CallExpression' &&
  expr.callee.type === 'Identifier' &&
  (expr.callee as { name: string }).name === 'executor'

/** True when `expr` calls `todo(Tag, 'reason')`. */
const isTodoCall = (expr: Expression): expr is CallExpression =>
  expr.type === 'CallExpression' &&
  expr.callee.type === 'Identifier' &&
  (expr.callee as { name: string }).name === 'todo'

/** True when `expr` calls `skip(Tag, 'reason')`. */
const isSkipCall = (expr: Expression): expr is CallExpression =>
  expr.type === 'CallExpression' &&
  expr.callee.type === 'Identifier' &&
  (expr.callee as { name: string }).name === 'skip'

/**
 * Extract the todo source from a `todo(Tag, 'reason')` call.
 * Returns a minimal ExecutorSource with todo set; or { unreadable } on bad shape.
 */
const readTodo = (text: string, call: CallExpression): ExecutorSource | { readonly unreadable: string } => {
  const args = call.arguments
  if (args.length < 2) return { unreadable: 'todo() call has fewer than two arguments' }
  const tagArg = args[0]
  if (!tagArg || tagArg.type !== 'Identifier') return { unreadable: 'todo() first argument is not an identifier' }
  const tag = (tagArg as { name: string }).name
  const reasonArg = args[1]
  if (!reasonArg) return { unreadable: 'todo() second argument is missing' }
  // Extract the reason string literal value.
  let reason = ''
  if (reasonArg.type === 'Literal') {
    reason = String((reasonArg as { value: unknown }).value)
  } else {
    // Template literal or other: use the raw source text.
    reason = text.slice((reasonArg as { start: number }).start, (reasonArg as { end: number }).end)
  }
  // A todo has no real act/observe — use empty placeholder ranges.
  const placeholderRange: TextRange = { start: call.start, end: call.end }
  return {
    tag,
    act: '',
    observe: '',
    actRange: placeholderRange,
    observeRange: placeholderRange,
    todo: reason
  }
}

/**
 * Extract the skip source from a `skip(Tag, 'reason')` call.
 * Returns a minimal ExecutorSource with skip set; or { unreadable } on bad shape.
 */
const readSkip = (text: string, call: CallExpression): ExecutorSource | { readonly unreadable: string } => {
  const args = call.arguments
  if (args.length < 2) return { unreadable: 'skip() call has fewer than two arguments' }
  const tagArg = args[0]
  if (!tagArg || tagArg.type !== 'Identifier') return { unreadable: 'skip() first argument is not an identifier' }
  const tag = (tagArg as { name: string }).name
  const reasonArg = args[1]
  if (!reasonArg) return { unreadable: 'skip() second argument is missing' }
  // Extract the reason string literal value.
  let reason = ''
  if (reasonArg.type === 'Literal') {
    reason = String((reasonArg as { value: unknown }).value)
  } else {
    // Template literal or other: use the raw source text.
    reason = text.slice((reasonArg as { start: number }).start, (reasonArg as { end: number }).end)
  }
  // A skip has no real act/observe — use empty placeholder ranges.
  const placeholderRange: TextRange = { start: call.start, end: call.end }
  return {
    tag,
    act: '',
    observe: '',
    actRange: placeholderRange,
    observeRange: placeholderRange,
    skip: reason
  }
}

/**
 * Extract the executor source from an `executor(Tag, { act, observe })` call.
 * Returns the tag name, act and observe texts and their ranges; or returns
 * { unreadable } when the shape is not what was expected.
 */
const readExecutor = (text: string, call: CallExpression): ExecutorSource | { readonly unreadable: string } => {
  const args = call.arguments
  // First arg: the tag identifier.
  if (args.length < 2) return { unreadable: 'executor() call has fewer than two arguments' }

  const tagArg = args[0]
  if (!tagArg || tagArg.type === 'SpreadElement' || tagArg.type !== 'Identifier') {
    return { unreadable: 'executor() first argument is not an identifier' }
  }
  const tag = (tagArg as { name: string }).name

  // Second arg: the spec object { act, observe }.
  const specArg = args[1]
  if (!specArg || specArg.type === 'SpreadElement') {
    return { unreadable: 'executor() second argument is a spread element' }
  }
  if ((specArg as Expression).type !== 'ObjectExpression') {
    return { unreadable: 'executor() second argument is not an object literal' }
  }
  const spec = specArg as unknown as ObjectExpression

  let actRange: TextRange | undefined
  let observeRange: TextRange | undefined

  for (const prop of spec.properties) {
    // A spread in the spec object is not understood.
    if (prop.type === 'SpreadElement') {
      return { unreadable: 'executor() spec has a spread element' }
    }
    // A shorthand property (e.g. `{ act }`) is not understood.
    if (prop.type === 'Property') {
      const p = prop as {
        type: 'Property'
        shorthand: boolean
        key: { type: string; name?: string }
        value: Expression
      }
      if (p.shorthand) {
        return { unreadable: 'executor() spec has a shorthand property' }
      }
      if (p.key.type === 'Identifier' && p.key.name === 'act') {
        actRange = { start: p.value.start, end: p.value.end }
      } else if (p.key.type === 'Identifier' && p.key.name === 'observe') {
        observeRange = { start: p.value.start, end: p.value.end }
      }
    }
  }

  if (!actRange) return { unreadable: 'executor() spec has no act property' }
  if (!observeRange) return { unreadable: 'executor() spec has no observe property' }

  return {
    tag,
    act: text.slice(actRange.start, actRange.end),
    observe: text.slice(observeRange.start, observeRange.end),
    actRange,
    observeRange
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Read the source facts of every exported requirement in a claim file.
 *
 * Returns `{ claims }` on success (even if some claims have `unreadable` set),
 * or `{ error }` when the file cannot be parsed at all.
 *
 * No file I/O is done here: `path` is used only by the oxc parser for error messages.
 */
export const readClaimSource = (path: string, text: string): ClaimFileSource => {
  const result = parseSync(path, text, { lang: 'ts' })
  if (result.errors.length > 0) {
    return { error: result.errors[0]!.message }
  }

  const body = result.program.body as Array<Statement>
  const claims: Array<ClaimSource> = []

  for (const stmt of body) {
    if (stmt.type !== 'ExportNamedDeclaration') continue
    const named = stmt as ExportNamedDeclaration
    if (!named.declaration || named.declaration.type !== 'VariableDeclaration') continue
    const varDecl = named.declaration as VariableDeclaration
    for (const declarator of varDecl.declarations) {
      if (declarator.id.type !== 'Identifier') continue
      const exportName = (declarator.id as { name: string }).name
      if (!declarator.init || declarator.init.type !== 'CallExpression') continue

      const init = declarator.init as CallExpression
      const chain = pipeChain(init)
      // chain[last] is the base call, chain[0..last-1] are .pipe() calls (outermost first).
      const baseCall = chain[chain.length - 1]!

      // The base call must be `requirement(...)`.
      if (baseCall.callee.type !== 'Identifier' || (baseCall.callee as { name: string }).name !== 'requirement') {
        continue
      }

      // First arg: name string.
      const nameArg = baseCall.arguments[0]
      if (!nameArg || nameArg.type === 'SpreadElement') continue
      const nameExpr = nameArg as Expression
      // oxc uses 'Literal' for string literals (not 'StringLiteral').
      if (nameExpr.type !== 'Literal') continue
      const name = (nameExpr as { value: string }).value
      if (typeof name !== 'string') continue

      // Second arg: feature identifier.
      const featureArg = baseCall.arguments[1]
      if (!featureArg || featureArg.type === 'SpreadElement') continue
      const featureExpr = featureArg as Expression
      if (featureExpr.type !== 'Identifier') continue
      const feature = (featureExpr as { name: string }).name

      // Remaining args: one slot per given argument — the identifier name,
      // or null when the argument is not a plain identifier (an inline
      // given(...) call or a spread). Nothing is skipped, so positions stay
      // aligned with the runtime value.givens array.
      const givens: Array<string | null> = []
      for (const arg of baseCall.arguments.slice(2)) {
        givens.push(arg.type === 'Identifier' ? (arg as { name: string }).name : null)
      }

      // Walk the pipe chain (outermost first) to collect executor calls.
      // We skip non-pipe, non-executor calls (meta, etc.).
      let unreadable: string | undefined
      const executors: Array<ExecutorSource> = []

      // Collect from the pipe arguments, outermost pipe first.
      // For a pipe chain: outermost.args are the last piped calls; we want them in
      // declaration order (first pipe arg to last), so we reverse the chain slice
      // and walk each pipe's arguments in order.
      //
      // The pipe chain is: outermost → ... → innermost-pipe → base.
      // chain[0] is outermost, chain[last] is base.
      // For pipe order: innermost pipe args come first.
      // So we walk chain[last-1], chain[last-2], ... chain[0] and collect executors.
      const pipeCalls = chain.slice(0, -1).reverse() // innermost first
      for (const pipeCall of pipeCalls) {
        for (const arg of pipeCall.arguments) {
          if (arg.type === 'SpreadElement') continue
          const argExpr = arg as Expression
          if (isExecutorCall(argExpr)) {
            const executorResult = readExecutor(text, argExpr as CallExpression)
            if ('unreadable' in executorResult) {
              unreadable = executorResult.unreadable
            } else {
              executors.push(executorResult)
            }
          } else if (isTodoCall(argExpr)) {
            const todoResult = readTodo(text, argExpr as CallExpression)
            if ('unreadable' in todoResult) {
              unreadable = todoResult.unreadable
            } else {
              executors.push(todoResult)
            }
          } else if (isSkipCall(argExpr)) {
            const skipResult = readSkip(text, argExpr as CallExpression)
            if ('unreadable' in skipResult) {
              unreadable = skipResult.unreadable
            } else {
              executors.push(skipResult)
            }
          }
        }
      }

      claims.push({ export: exportName, name, feature, givens, executors, unreadable })
    }
  }

  return { claims }
}

/**
 * Returns a copy of `text` with the bytes at `range` replaced by `replacement`.
 * Used by the Healer (m9) to rewrite a single act.
 */
export const replaceRange = (text: string, range: TextRange, replacement: string): string =>
  text.slice(0, range.start) + replacement + text.slice(range.end)

// ---------------------------------------------------------------------------
// readGivenSources
// ---------------------------------------------------------------------------

/**
 * Extracts the source text of every `given(...)` call in a file.
 *
 * Walks all variable declarations (both exported and private) and returns a
 * map from identifier name to the full source text of the `given(...)` call.
 * This lets the Healer see what each given actually sets up — for example
 * whether it adds an item to the cart — so it can correctly distinguish
 * "act should call addItem first" from "the given itself needs to change".
 *
 * @example
 * // const cart = given(Effect.gen(function* () { ... }))
 * readGivenSources('f.ts', text) // → Map { 'cart' => 'given(Effect.gen(...))' }
 */
export const readGivenSources = (path: string, text: string): ReadonlyMap<string, string> => {
  const result = parseSync(path, text, { lang: 'ts' })
  if (result.errors.length > 0) return new Map()
  const map = new Map<string, string>()
  const body = result.program.body as Array<Statement>
  for (const stmt of body) {
    // Handle both exported (`export const x = given(...)`) and
    // private (`const x = given(...)`) declarations.
    let varDecl: VariableDeclaration | undefined
    if (stmt.type === 'ExportNamedDeclaration') {
      const named = stmt as ExportNamedDeclaration
      if (named.declaration?.type === 'VariableDeclaration') {
        varDecl = named.declaration as VariableDeclaration
      }
    } else if (stmt.type === 'VariableDeclaration') {
      varDecl = stmt as VariableDeclaration
    }
    if (!varDecl) continue
    for (const declarator of varDecl.declarations) {
      if (declarator.id.type !== 'Identifier') continue
      const name = (declarator.id as { name: string }).name
      if (!declarator.init || declarator.init.type !== 'CallExpression') continue
      const call = declarator.init as CallExpression
      if (call.callee.type !== 'Identifier') continue
      if ((call.callee as { name: string }).name !== 'given') continue
      map.set(name, text.slice((call as { start: number }).start, (call as { end: number }).end))
    }
  }
  return map
}
