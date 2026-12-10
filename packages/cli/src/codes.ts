import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type {
  CallExpression,
  ExportNamedDeclaration,
  Expression,
  ImportDeclaration,
  MemberExpression,
  ObjectExpression,
  Statement,
  VariableDeclaration
} from '@oxc-project/types'
import { parseSync } from 'oxc-parser'
import { Effect } from 'effect'
import { type Feature, type Requirement, slug as makeSlug } from '@krudo/core'
import { type Command, err, out, parse, runEffect, UsageError } from './command.js'
import { isFeature, isRequirement, type Loader } from './claims.js'
import { claimFiles, relativeTo, resolveWorkspace, type WorkspaceError } from './workspace.js'

// ---------------------------------------------------------------------------
// Code derivation helpers
// ---------------------------------------------------------------------------

/** Parses the namespace and kind from a code string. Returns undefined when malformed. */
export const parseCode = (code: string): { namespace: string; kind: 'F' | 'R'; slug: string } | undefined => {
  const match = /^([A-Z][A-Z0-9_]*)-([FR])\.(.+)$/.exec(code)
  if (!match) return undefined
  return { namespace: match[1]!, kind: match[2]! as 'F' | 'R', slug: match[3]! }
}

/** Derives the namespace for a node from itself, its parent chain, or the given default. */
const resolveNamespace = (
  meta: { readonly namespace?: string | undefined; readonly code?: string | undefined },
  parentMeta?: { readonly namespace?: string | undefined; readonly code?: string | undefined }
): string | undefined => {
  if (meta.namespace) return meta.namespace
  if (meta.code) return parseCode(meta.code)?.namespace
  if (parentMeta?.namespace) return parentMeta.namespace
  if (parentMeta?.code) return parseCode(parentMeta.code)?.namespace
  return undefined
}

/** Builds a code for a feature or requirement. Returns undefined when no namespace can be found. */
export const deriveCode = (
  kind: 'F' | 'R',
  name: string,
  meta: { readonly namespace?: string | undefined; readonly code?: string | undefined },
  parentMeta?: { readonly namespace?: string | undefined; readonly code?: string | undefined }
): string | undefined => {
  const namespace = resolveNamespace(meta, parentMeta)
  if (!namespace) return undefined
  return `${namespace}-${kind}.${makeSlug(name)}`
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

/** True when the expression is a CallExpression with .pipe as the method. */
const isPipeCall = (expr: Expression): expr is CallExpression => {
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
const pipeChain = (node: CallExpression): ReadonlyArray<CallExpression> => {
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

/** Insert `code: '<code>', ` after `{` or replace an empty `{}` with `{ code: '<code>' }`. */
const insertIntoObject = (source: string, obj: ObjectExpression, code: string): string => {
  const { start, end } = obj
  if (obj.properties.length === 0) {
    // Empty object: replace entirely.
    return source.slice(0, start) + `{ code: '${code}' }` + source.slice(end)
  }
  // Insert after the opening brace; existing properties keep their position.
  return source.slice(0, start + 1) + ` code: '${code}',` + source.slice(start + 1)
}

/** Add `, meta` after the last specifier of the @krudo/core import, if meta is not already there. */
const ensureMetaImport = (source: string, stmt: ImportDeclaration): string => {
  const hasMeta = stmt.specifiers.some((s) => s.type === 'ImportSpecifier' && s.local.name === 'meta')
  if (hasMeta) return source
  const lastSpec = stmt.specifiers[stmt.specifiers.length - 1]
  if (!lastSpec) return source
  return source.slice(0, lastSpec.end) + ', meta' + source.slice(lastSpec.end)
}

/** True when `expr` is a call to `meta({ ... })`. */
const isMetaCall = (expr: Expression): expr is CallExpression =>
  expr.type === 'CallExpression' &&
  expr.callee.type === 'Identifier' &&
  (expr.callee as { name: string }).name === 'meta'

/**
 * Inserts `code` into the source text for the named export using the oxc parser.
 * Returns `{ text }` with the new source (or the original when already set), or `{ reason }`
 * when insertion is not safe. Never writes to disk.
 */
export const insertCode = (
  path: string,
  source: string,
  exportName: string,
  code: string
): { text: string } | { reason: string } => {
  // Parse with the real TypeScript parser; a syntax error must not corrupt the file.
  const result = parseSync(path, source, { lang: 'ts' })
  if (result.errors.length > 0) {
    return { reason: `parse error: ${result.errors[0]!.message}` }
  }

  const body = result.program.body as Array<Statement>

  // Find the @krudo/core import declaration.
  const coreImport = body.find(
    (stmt): stmt is ImportDeclaration =>
      stmt.type === 'ImportDeclaration' && (stmt as ImportDeclaration).source.value === '@krudo/core'
  )
  if (!coreImport) {
    return { reason: "no import from '@krudo/core' found" }
  }

  // Find the ExportNamedDeclaration whose VariableDeclaration has a declarator named exportName.
  let init: CallExpression | undefined
  let exportDecl: ExportNamedDeclaration | undefined

  for (const stmt of body) {
    if (stmt.type !== 'ExportNamedDeclaration') continue
    const named = stmt as ExportNamedDeclaration
    if (!named.declaration || named.declaration.type !== 'VariableDeclaration') continue
    const varDecl = named.declaration as VariableDeclaration
    const declarator = varDecl.declarations.find(
      (d) => d.id.type === 'Identifier' && (d.id as { name: string }).name === exportName
    )
    if (!declarator) continue
    if (!declarator.init || declarator.init.type !== 'CallExpression') {
      return { reason: `export '${exportName}' is not a call expression` }
    }
    exportDecl = named
    init = declarator.init as CallExpression
    break
  }

  if (!exportDecl || !init) {
    return { reason: `no 'export const ${exportName}' found` }
  }

  const chain = pipeChain(init)
  // chain[0..last-1] are .pipe() calls (outermost first), chain[last] is the base call.
  // The innermost pipe, if any, is chain[chain.length - 2].

  // Check whether any pipe argument is already a meta({ ... }) call.
  for (const pipeCall of chain.slice(0, -1)) {
    for (const arg of pipeCall.arguments) {
      if (arg.type === 'SpreadElement') continue
      const argExpr = arg as Expression
      if (!isMetaCall(argExpr)) continue
      const metaArg = argExpr.arguments[0]
      if (!metaArg || metaArg.type === 'SpreadElement' || metaArg.type !== 'ObjectExpression') {
        return { reason: `meta() call has no object argument` }
      }
      const metaObj = metaArg as ObjectExpression
      const hasCode = metaObj.properties.some(
        (p) => p.type === 'Property' && p.key.type === 'Identifier' && (p.key as { name: string }).name === 'code'
      )
      // Already has the code: return unchanged (a "skip").
      if (hasCode) return { text: source }
      // Insert into the existing meta object.
      return { text: insertIntoObject(source, metaObj, code) }
    }
  }

  // No existing meta. Find out which case we are in.
  const hasPipe = chain.length > 1

  if (hasPipe) {
    // Insert meta({ code: '<code>' }) as the first argument of the innermost pipe call,
    // preserving the whitespace that precedes the existing first argument so the next
    // argument keeps its line.
    const innermostPipe = chain[chain.length - 2]!
    const firstArg = innermostPipe.arguments[0]
    if (!firstArg) {
      return { reason: `innermost .pipe() has no arguments` }
    }
    // innermostPipe.callee ends at the ')' of '.pipe', so +1 is the '(', and we look
    // for the whitespace from there to the start of the first argument.
    const afterParen = source.slice(innermostPipe.callee.end + 1, firstArg.start)
    const insertion = `meta({ code: '${code}' }),${afterParen}`
    // Ensure meta is in the import, then splice in the insertion.
    const spliced = source.slice(0, firstArg.start) + insertion + source.slice(firstArg.start)
    // The coreImport offsets are still valid because we only inserted after them.
    return { text: ensureMetaImport(spliced, coreImport) }
  }

  // Bare call. If its last argument is an ObjectExpression, insert code into it.
  const baseCall = chain[chain.length - 1]!
  const lastArg = baseCall.arguments[baseCall.arguments.length - 1]
  if (lastArg && lastArg.type !== 'SpreadElement' && lastArg.type === 'ObjectExpression') {
    const metaObj = lastArg as ObjectExpression
    const hasCode = metaObj.properties.some(
      (p) => p.type === 'Property' && p.key.type === 'Identifier' && (p.key as { name: string }).name === 'code'
    )
    if (hasCode) return { text: source }
    return { text: insertIntoObject(source, metaObj, code) }
  }

  // No object argument and no pipe. Append .pipe(meta({ code: '<code>' })).
  // We need meta in scope; inserting it shifts offsets by the length of ', meta'.
  const hasMeta = coreImport.specifiers.some((s) => s.type === 'ImportSpecifier' && s.local.name === 'meta')
  const shift = hasMeta ? 0 : ', meta'.length
  const withMeta = hasMeta ? source : ensureMetaImport(source, coreImport)
  const adjustedEnd = init.end + shift
  return { text: withMeta.slice(0, adjustedEnd) + `.pipe(meta({ code: '${code}' }))` + withMeta.slice(adjustedEnd) }
}

// ---------------------------------------------------------------------------
// Scan and assign
// ---------------------------------------------------------------------------

const defaultLoader: Loader = (file) => import(pathToFileURL(file).href)

/** One node that received a code. */
export interface AssignResult {
  readonly file: string
  readonly exportName: string
  readonly code: string
}

/** One node that could not receive a code. */
export interface SkipResult {
  readonly file: string
  readonly exportName: string
  readonly reason: string
}

/** What `assignCodes` returns. */
export interface CodesReport {
  readonly assigned: ReadonlyArray<AssignResult>
  readonly skipped: ReadonlyArray<SkipResult>
  readonly root: string
}

/** The meta that a parent node (domain, system) contributes to namespace resolution. */
type ParentMeta = { readonly namespace?: string | undefined; readonly code?: string | undefined }

/**
 * Walk up from a feature's parent chain (domain → system) and return the meta of the
 * first ancestor that carries a namespace or code.  This lets a feature under a
 * namespaced domain inherit that namespace even though `deriveCode` only looks one level.
 */
const ancestorMeta = (node: Feature | Requirement): ParentMeta | undefined => {
  const feature: Feature = isRequirement(node) ? node.parent : (node as Feature)
  // feature.parent is Domain | undefined; Domain.parent is System | undefined.
  const dom = feature.parent
  if (!dom) return undefined
  if (dom.meta.namespace !== undefined || dom.meta.code !== undefined) return dom.meta
  const sys = dom.parent
  if (!sys) return undefined
  if (sys.meta.namespace !== undefined || sys.meta.code !== undefined) return sys.meta
  return undefined
}

/**
 * Returns true when the given TypeScript source text declares
 * `export const <exportName> = ...` (i.e. the node is declared here, not
 * just re-exported).
 * Pure — no I/O.
 */
export const declaresExport = (source: string, exportName: string): boolean =>
  new RegExp(`(?:^|\\n)export\\s+const\\s+${exportName}\\s*[=<(]`).test(source)

/** The authoritative declaring file and export name for one node. */
export interface ResolvedDeclaration {
  /** The same object reference used as a Map key; enables identity comparison. */
  readonly value: unknown
  /** Relative path of the file that declares (not just re-exports) the node. */
  readonly declaringFile: string
  /** The export name under which the node is exported from the declaring file. */
  readonly exportName: string
}

/**
 * Given a list of loaded file entries, returns one ResolvedDeclaration per
 * node that has an authoritative declaring file.
 * Nodes seen only in re-exporting files are absent from the result.
 * Pure — no I/O.
 */
export const resolveDeclaringFiles = (
  entries: ReadonlyArray<{
    readonly file: string
    readonly exports: ReadonlyArray<readonly [string, unknown]>
    readonly source: string
  }>
): ReadonlyArray<ResolvedDeclaration> => {
  // Map from value reference → resolved declaration (or undefined when only re-exports seen so far).
  const resolved = new Map<unknown, ResolvedDeclaration | undefined>()

  for (const entry of entries) {
    for (const [exportName, value] of entry.exports) {
      // Already resolved to a declaring file; skip subsequent appearances.
      if (resolved.get(value) !== undefined) continue

      if (declaresExport(entry.source, exportName)) {
        // This file declares the node.
        resolved.set(value, { value, declaringFile: entry.file, exportName })
      } else {
        // Re-export: record as seen but unresolved (only if not already tracked).
        if (!resolved.has(value)) {
          resolved.set(value, undefined)
        }
      }
    }
  }

  const results: Array<ResolvedDeclaration> = []
  for (const decl of resolved.values()) {
    if (decl !== undefined) results.push(decl)
  }
  return results
}

/** Assigns codes to all features and requirements in the given files that lack them. */
export const assignCodes = (
  root: string,
  files: ReadonlyArray<string>,
  loader: Loader = defaultLoader
): Effect.Effect<CodesReport, WorkspaceError> =>
  Effect.gen(function* () {
    const loaded = yield* Effect.forEach(
      files,
      (file) =>
        Effect.promise(() =>
          loader(file).then(
            (module) => ({
              file,
              exports: Object.entries(module as Record<string, unknown>) as Array<readonly [string, unknown]>,
              error: undefined as unknown
            }),
            (error: unknown) => ({ file, exports: [] as Array<readonly [string, unknown]>, error })
          )
        ),
      { concurrency: 4 }
    )

    const assigned: Array<AssignResult> = []
    const skipped: Array<SkipResult> = []

    // Collect file-load errors and build entries for resolveDeclaringFiles.
    // For each node, also track the first file it was seen in (for skip attribution).
    const firstSeenFile = new Map<unknown, string>()
    const resolveEntries: Array<{ file: string; exports: ReadonlyArray<readonly [string, unknown]>; source: string }> =
      []

    for (const entry of loaded) {
      const relFile = relativeTo(root, entry.file)
      if (entry.error !== undefined) {
        skipped.push({
          file: relFile,
          exportName: '(file)',
          reason: entry.error instanceof Error ? entry.error.message : String(entry.error)
        })
        continue
      }

      // Track first-seen file for every node (for unresolvable skip attribution).
      for (const [, value] of entry.exports) {
        if (!firstSeenFile.has(value)) firstSeenFile.set(value, relFile)
      }

      let source: string
      try {
        source = readFileSync(entry.file, 'utf8')
      } catch (e) {
        skipped.push({ file: relFile, exportName: '(file)', reason: `could not read file: ${e}` })
        continue
      }

      resolveEntries.push({ file: entry.file, exports: entry.exports, source })
    }

    // Determine the authoritative declaring file for every node.
    const declarations = resolveDeclaringFiles(resolveEntries)

    // Track which values have been fully handled (assigned or given a final skip).
    const handled = new Set<unknown>()

    for (const decl of declarations) {
      const { value, declaringFile, exportName } = decl
      const relFile = relativeTo(root, declaringFile)

      if (!isFeature(value) && !isRequirement(value)) continue
      if (value.meta.code) continue

      let kind: 'F' | 'R'
      let name: string
      let nodeMeta: ParentMeta
      let parentMeta: ParentMeta | undefined

      if (isFeature(value)) {
        kind = 'F'
        name = value.name
        nodeMeta = value.meta
        parentMeta = ancestorMeta(value)
      } else {
        kind = 'R'
        name = value.name
        nodeMeta = value.meta
        const featureMeta = value.parent.meta
        parentMeta =
          featureMeta.code !== undefined || featureMeta.namespace !== undefined ? featureMeta : ancestorMeta(value)
      }

      const code = deriveCode(kind, name, nodeMeta, parentMeta)
      if (!code) {
        handled.add(value)
        skipped.push({
          file: relFile,
          exportName,
          reason:
            "no namespace found — set meta.namespace on the feature or a parent node, e.g. feature('Name', { namespace: 'CART' })"
        })
        continue
      }

      let source: string
      try {
        source = readFileSync(declaringFile, 'utf8')
      } catch (e) {
        handled.add(value)
        skipped.push({ file: relFile, exportName, reason: `could not read file: ${e}` })
        continue
      }

      const result = insertCode(declaringFile, source, exportName, code)
      if ('reason' in result) {
        handled.add(value)
        skipped.push({
          file: relFile,
          exportName,
          reason: `could not insert code — ${result.reason}. Add code: '${code}' to the meta manually`
        })
        continue
      }

      // No change means the code is already in the source.
      if (result.text === source) {
        handled.add(value)
        skipped.push({ file: relFile, exportName, reason: 'source already has a code' })
        continue
      }

      handled.add(value)
      try {
        writeFileSync(declaringFile, result.text, 'utf8')
      } catch (e) {
        skipped.push({ file: relFile, exportName, reason: `could not write file: ${e}` })
        continue
      }

      assigned.push({ file: relFile, exportName, code })
    }

    // Report a skip for any feature/requirement node seen across the loaded files but
    // absent from declarations (all files only re-exported it, no declaring file found).
    for (const [value, firstFile] of firstSeenFile) {
      if (handled.has(value)) continue
      if (!isFeature(value) && !isRequirement(value)) continue
      if (value.meta.code) continue

      const exportName = resolveEntries.flatMap((e) => e.exports).find(([, v]) => v === value)?.[0] ?? '(unknown)'

      const name = value.name
      const kind = isFeature(value) ? 'F' : 'R'
      const nodeMeta = value.meta
      const parentMeta = isFeature(value)
        ? ancestorMeta(value)
        : (() => {
            const featureMeta = (value as Requirement).parent.meta
            return featureMeta.code !== undefined || featureMeta.namespace !== undefined
              ? featureMeta
              : ancestorMeta(value)
          })()
      const code = deriveCode(kind, name, nodeMeta, parentMeta)
      if (code) {
        skipped.push({
          file: firstFile,
          exportName,
          reason: `could not insert code — no 'export const ${exportName}' found. Add code: '${code}' to the meta manually`
        })
      }
    }

    return { assigned, skipped, root }
  })

/** `krudo codes`: assign frozen claim codes to features and requirements that lack them. */
export const codes: Command = {
  name: 'codes',
  summary: 'Assign frozen claim codes to features and requirements that lack them',
  help: `krudo codes: assign frozen claim codes

Scans the workspace for features and requirements without a 'code' in their
meta. For each one, derives a code from the namespace and the node's current
name slug, inserts it into a meta({ ... }) call in the source file, and
writes the result back. The file is never renamed. Run prettier on the file
after if the indentation needs adjustment.

Code format: <NAMESPACE>-<F|R>.<slug>
  CART-F.shopping-cart    feature
  CART-R.add-to-cart      requirement

The namespace is resolved from:
  1. meta.namespace on the node itself
  2. The namespace prefix of the node's own code
  3. meta.namespace on the parent feature, domain or system
  4. The namespace prefix of the code of the parent feature, domain or system

Add a namespace to unlock automatic code assignment:
  export const Cart = feature('Shopping cart', { namespace: 'CART' })

Usage:
  krudo codes [--root <dir>] [--json] [package]

Options:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        A package name, or a path relative to the current directory

Exit codes: 0, or 1 when any codes could not be assigned.`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'codes takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )

    const filesByPkg = await Promise.all(workspace.packages.map((pkg) => runEffect(claimFiles(pkg.path))))
    const files = filesByPkg.flat()

    const report = await runEffect(assignCodes(workspace.root, files))

    if (parsed.json) {
      out(JSON.stringify(report, null, 2))
    } else {
      for (const a of report.assigned) {
        out(`  assigned  ${a.code}  (${a.exportName} in ${a.file})`)
      }
      for (const s of report.skipped) {
        err(`  skipped   ${s.exportName} in ${s.file}: ${s.reason}`)
      }
      out(`\n${report.assigned.length} assigned, ${report.skipped.length} skipped`)
    }

    return report.skipped.length === 0 ? 0 : 1
  }
}
