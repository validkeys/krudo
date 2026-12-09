import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { Effect } from 'effect'
import { FeatureTypeId, RequirementTypeId, type Feature, type Requirement, slug as makeSlug } from '@krudo/core'
import { type Command, err, out, parse, runEffect, UsageError } from './command.js'
import { featureFiles, relativeTo, resolveWorkspace, type WorkspaceError } from './workspace.js'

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
// Source-rewriting helpers
// ---------------------------------------------------------------------------

/**
 * Attempts to inject `code` into the source text for the given export.
 *
 * Strategy:
 * 1. Find an existing `.pipe(meta({` or standalone `meta({` call and inject into it.
 * 2. Find an inline object literal passed to feature/requirement and inject into it.
 * 3. Append `.pipe(meta({ code: '...' }))` before the terminal `\n` of the declaration.
 *
 * Returns undefined when the code is already present, or when patching is not safe.
 */
const injectCode = (source: string, exportName: string, kind: 'F' | 'R', code: string): string | undefined => {
  const exportPattern = new RegExp(`export\\s+const\\s+${exportName}\\s*=`)
  const exportMatch = exportPattern.exec(source)
  if (!exportMatch) return undefined

  const regionStart = exportMatch.index
  const nextExportMatch = /\nexport\s+(const|function|class|let|var|type|interface)\s/.exec(
    source.slice(regionStart + 1)
  )
  const regionEnd = nextExportMatch ? regionStart + 1 + nextExportMatch.index : source.length
  const region = source.slice(regionStart, regionEnd)

  // Case 1: existing meta({ ... }) call — inject into the object.
  const metaCallPattern = /(?:\.pipe\s*\(\s*)?meta\s*\(\s*\{/
  const metaMatch = metaCallPattern.exec(region)
  if (metaMatch) {
    const openBrace = region.indexOf('{', metaMatch.index + metaMatch[0].length - 1)
    const after = region.slice(openBrace + 1, openBrace + 80)
    if (after.includes('code:')) return undefined // already has code
    const insertAt = regionStart + openBrace + 1
    return source.slice(0, insertAt) + ` code: '${code}',` + source.slice(insertAt)
  }

  // Case 2: feature/requirement called with an inline object as meta arg.
  const fnName = kind === 'F' ? 'feature' : 'requirement'
  const inlineMetaPattern = new RegExp(`${fnName}\\s*\\(`)
  const fnMatch = inlineMetaPattern.exec(region)
  if (fnMatch) {
    // Find the last `{` argument that could be a meta object.
    const afterFn = region.slice(fnMatch.index + fnMatch[0].length)
    const metaObjMatch = /,\s*\{/.exec(afterFn)
    if (metaObjMatch) {
      const openBrace = region.indexOf('{', fnMatch.index + fnMatch[0].length + metaObjMatch.index)
      const after = region.slice(openBrace + 1, openBrace + 80)
      if (after.includes('code:')) return undefined
      const insertAt = regionStart + openBrace + 1
      return source.slice(0, insertAt) + ` code: '${code}',` + source.slice(insertAt)
    }
  }

  // Case 3: append .pipe(meta({ code })) at end of declaration.
  // Find end of statement: last `)` before a newline or `;`.
  const endPattern = /(\))\s*\n/
  const endMatch = endPattern.exec(region)
  if (endMatch) {
    const insertAt = regionStart + endMatch.index + 1 // after the last `)`
    return source.slice(0, insertAt) + `.pipe(meta({ code: '${code}' }))` + source.slice(insertAt)
  }

  return undefined
}

// ---------------------------------------------------------------------------
// Canonical filename for a code
// ---------------------------------------------------------------------------

/** The canonical basename for a node with a given code, preserving the original extension pattern. */
const canonicalBasename = (code: string, originalBasename: string): string => {
  const isFeatureFile = originalBasename.endsWith('.feature.ts')
  if (isFeatureFile) return `${code}.feature.ts`
  const ext = extname(originalBasename)
  return `${code}${ext}`
}

// ---------------------------------------------------------------------------
// Scan and assign
// ---------------------------------------------------------------------------

/** Loads a module by file path. */
type Loader = (file: string) => Promise<unknown>
const defaultLoader: Loader = (file) => import(new URL(`file://${file}`).href)

/** One node that received a code. */
export interface AssignResult {
  readonly file: string
  readonly exportName: string
  readonly code: string
  readonly renamed: boolean
  readonly newFile: string | undefined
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

const isFeature = (value: unknown): value is Feature =>
  typeof value === 'object' && value !== null && FeatureTypeId in value

const isRequirement = (value: unknown): value is Requirement =>
  typeof value === 'object' && value !== null && RequirementTypeId in value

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
    // Track files that were renamed so subsequent exports in the same file use the new path.
    const renamedFiles = new Map<string, string>()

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

      for (const [exportName, value] of entry.exports) {
        let kind: 'F' | 'R'
        let name: string
        let nodeMeta: { readonly namespace?: string | undefined; readonly code?: string | undefined }
        let parentMeta: { readonly namespace?: string | undefined; readonly code?: string | undefined } | undefined

        if (isFeature(value)) {
          if (value.meta.code) continue
          kind = 'F'
          name = value.name
          nodeMeta = value.meta
        } else if (isRequirement(value)) {
          if (value.meta.code) continue
          kind = 'R'
          name = value.name
          nodeMeta = value.meta
          parentMeta = value.parent.meta
        } else {
          continue
        }

        const code = deriveCode(kind, name, nodeMeta, parentMeta)
        if (!code) {
          skipped.push({
            file: relFile,
            exportName,
            reason:
              "no namespace found — set meta.namespace on the feature or a parent node, e.g. feature('Name', { namespace: 'CART' })"
          })
          continue
        }

        // Rewrite source (use the potentially-renamed path).
        const currentPath = renamedFiles.get(entry.file) ?? entry.file
        let source: string
        try {
          source = readFileSync(currentPath, 'utf8')
        } catch (e) {
          skipped.push({ file: relFile, exportName, reason: `could not read file: ${e}` })
          continue
        }

        const newSource = injectCode(source, exportName, kind, code)
        if (newSource === undefined) {
          skipped.push({
            file: relFile,
            exportName,
            reason: `could not inject code into source — add code: '${code}' to the meta manually`
          })
          continue
        }

        try {
          writeFileSync(currentPath, newSource, 'utf8')
        } catch (e) {
          skipped.push({ file: relFile, exportName, reason: `could not write file: ${e}` })
          continue
        }

        // Rename file if needed.
        const originalBase = basename(currentPath)
        const canonical = canonicalBasename(code, originalBase)
        const dir = dirname(currentPath)
        const newPath = join(dir, canonical)
        let renamed = false
        let newFile: string | undefined

        if (originalBase !== canonical) {
          try {
            renameSync(currentPath, newPath)
            renamedFiles.set(entry.file, newPath)
            renamed = true
            newFile = relativeTo(root, newPath)
          } catch (e) {
            // Non-fatal: source was already rewritten.
            err(`krudo codes: could not rename ${originalBase} → ${canonical}: ${e}`)
          }
        }

        assigned.push({ file: relFile, exportName, code, renamed, newFile })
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
name slug, rewrites the source file to add it, and renames the file to the
canonical form.

Code format: <NAMESPACE>-<F|R>.<slug>
  CART-F.shopping-cart    feature
  CART-R.add-to-cart      requirement

The namespace is resolved from:
  1. meta.namespace on the node itself
  2. The namespace prefix of the parent feature's code
  3. meta.namespace on the parent feature

Add a namespace to unlock automatic code assignment:
  export const Cart = feature('Shopping cart', { namespace: 'CART' })

Usage:
  krudo codes [--root <dir>] [--json] [package]

Options:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        A package name or a path, to assign that package only

Exit codes: 0, or 1 when any codes could not be assigned.`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'codes takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )

    const filesByPkg = await Promise.all(workspace.packages.map((pkg) => runEffect(featureFiles(pkg.path))))
    const files = filesByPkg.flat()

    const report = await runEffect(assignCodes(workspace.root, files))

    if (parsed.json) {
      out(JSON.stringify(report, null, 2))
    } else {
      for (const a of report.assigned) {
        const rename = a.renamed && a.newFile ? ` → ${a.newFile}` : ''
        out(`  assigned  ${a.code}  (${a.exportName} in ${a.file}${rename})`)
      }
      for (const s of report.skipped) {
        err(`  skipped   ${s.exportName} in ${s.file}: ${s.reason}`)
      }
      out(`\n${report.assigned.length} assigned, ${report.skipped.length} skipped`)
    }

    return report.skipped.length === 0 ? 0 : 1
  }
}
