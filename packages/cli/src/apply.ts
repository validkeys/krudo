import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExportNamedDeclaration, Statement, VariableDeclaration } from '@oxc-project/types'
import { parseSync } from 'oxc-parser'
import { slug as makeSlug } from '@krudo/core'

// ---------------------------------------------------------------------------
// Declaration — what is placed
// ---------------------------------------------------------------------------

/**
 * A declaration the Author proposes to place into the claims tree.
 *
 * The kind, name, exportName and parent identify where it goes. The source is
 * the full text of the file (for a create or edit), or empty (for exists).
 */
export interface Declaration {
  /** The kind of node: system, domain, feature, requirement or given. */
  readonly kind: 'system' | 'domain' | 'feature' | 'requirement' | 'given'
  /** The plain-text name. */
  readonly name: string
  /** The name the constant is exported under. */
  readonly exportName: string
  /**
   * The parent name: the feature name for a requirement; the domain name for
   * a feature; the system name for a domain.
   */
  readonly parent: string
  /** The full source text of the file to create. */
  readonly source: string
}

// ---------------------------------------------------------------------------
// FilePlan — what planFiles decides
// ---------------------------------------------------------------------------

/** One planned action on one file. */
export type FilePlan =
  | {
      /** Relative path from the package root. */
      readonly path: string
      readonly action: 'create'
      /** The export name as it will appear in the barrel. */
      readonly exportName: string
      /** The source text to write. */
      readonly source: string
    }
  | {
      readonly path: string
      /**
       * Like `create`, but the file is known to already exist and may be
       * overwritten. The previous content is preserved for undo.
       */
      readonly action: 'overwrite'
      readonly exportName: string
      readonly source: string
    }
  | {
      readonly path: string
      readonly action: 'edit'
      /** The export name being replaced. */
      readonly exportName: string
      /**
       * The new source text for the named export (not the whole file).
       * applyFiles will splice it in by range.
       */
      readonly source: string
    }
  | {
      /** Relative path from the package root (may be empty for exists). */
      readonly path: string
      readonly action: 'exists'
      readonly exportName: string
    }

// ---------------------------------------------------------------------------
// AppliedEntry — what applyFiles records
// ---------------------------------------------------------------------------

/** One thing applyFiles did; undoFiles reverses it. */
export type AppliedEntry =
  | {
      /** Relative path from the package root. */
      readonly path: string
      readonly action: 'create'
      readonly exportName: string
      /** The barrel line that was appended. */
      readonly barrelLine: string
    }
  | {
      readonly path: string
      /**
       * An existing file that was overwritten. The previous content is stored
       * so undoFiles can restore the file byte for byte.
       */
      readonly action: 'overwrite'
      readonly exportName: string
      /** The previous file content. */
      readonly previousText: string
    }
  | {
      readonly path: string
      readonly action: 'edit'
      readonly exportName: string
      /** The previous file content, so undoFiles can restore it byte for byte. */
      readonly previousText: string
    }
  | {
      readonly path: string
      readonly action: 'exists'
      readonly exportName: string
    }

// ---------------------------------------------------------------------------
// Index — the claims index shape planFiles needs
// ---------------------------------------------------------------------------

/**
 * The minimal index planFiles needs to deconflict.
 *
 * `names` is the set of export names already in the barrel.
 * `claimNames` is the set of requirement plain-text names already claimed.
 */
export interface ClaimIndex {
  /** All export names already present in krudo/index.ts. */
  readonly names: Set<string>
  /** All claim names already in the index (optional; for name-based deconfliction). */
  readonly claimNames?: Set<string> | undefined
}

// ---------------------------------------------------------------------------
// File naming
// ---------------------------------------------------------------------------

/** Returns the NAMESPACE derived from the parent name. */
const namespaceFromParent = (parent: string): string => {
  // The namespace is derived from the slug of the parent's first word.
  const slugged = makeSlug(parent)
  const segment = slugged.split('-')[0] ?? slugged
  // Clamp to at most 4 chars to stay readable, then uppercase.
  return segment.slice(0, 4).toUpperCase()
}

/** Returns the relative path (from package root) for a feature file. */
const featureFilePath = (namespace: string, name: string): string => `krudo/${namespace}-F.${makeSlug(name)}.feature.ts`

/** Returns the relative path (from package root) for a requirement file. */
const requirementFilePath = (namespace: string, name: string): string => `krudo/${namespace}-R.${makeSlug(name)}.ts`

// ---------------------------------------------------------------------------
// planFiles — pure
// ---------------------------------------------------------------------------

/**
 * Plans what to do for each declaration.
 *
 * Returns one `FilePlan` per declaration. The plan is pure: it reads the
 * index but writes nothing.
 *
 * Rules:
 * - A requirement or feature whose export name is already in the barrel is
 *   planned as `exists`.
 * - A requirement whose name is already a claim in the index is planned as
 *   `exists` (name-based deconfliction).
 * - An export name that collides with something OTHER than the declaration
 *   itself gets a number appended (e.g. `addItem2`).
 */
export const planFiles = (
  pkgPath: string,
  index: ClaimIndex,
  declarations: ReadonlyArray<Declaration>
): ReadonlyArray<FilePlan> => {
  // Track names we have used (seed from the existing barrel names).
  const usedNames = new Set(index.names)
  const result: Array<FilePlan> = []

  for (const decl of declarations) {
    // Name-based deconfliction: a claim with this name already exists.
    if (index.claimNames?.has(decl.name)) {
      result.push({ path: '', action: 'exists', exportName: decl.exportName })
      continue
    }

    // Export-name already in the index (this exact declaration was placed before,
    // only if the file also exists on disk).
    if (index.names.has(decl.exportName)) {
      // Decide the file path so the caller knows where the file is.
      let path: string
      if (decl.kind === 'feature' || decl.kind === 'domain' || decl.kind === 'system') {
        path = featureFilePath(namespaceFromParent(decl.parent), decl.name)
      } else {
        path = requirementFilePath(namespaceFromParent(decl.parent), decl.name)
      }
      // If the file exists on disk, it was placed before → exists.
      // If not, the name is taken by something else → deconflict below.
      if (existsSync(join(pkgPath, path))) {
        result.push({ path, action: 'exists', exportName: decl.exportName })
        continue
      }
    }

    // Decide the file path.
    let path: string
    if (decl.kind === 'feature' || decl.kind === 'domain' || decl.kind === 'system') {
      const namespace = namespaceFromParent(decl.parent)
      path = featureFilePath(namespace, decl.name)
    } else {
      const namespace = namespaceFromParent(decl.parent)
      path = requirementFilePath(namespace, decl.name)
    }

    // Export-name deconfliction: derive a unique export name for new declarations.
    let exportName = decl.exportName
    if (usedNames.has(exportName)) {
      let n = 2
      while (usedNames.has(`${exportName}${n}`)) n++
      exportName = `${exportName}${n}`
    }

    usedNames.add(exportName)
    result.push({ path, action: 'create', exportName, source: decl.source })
  }

  return result
}

// ---------------------------------------------------------------------------
// Barrel helpers
// ---------------------------------------------------------------------------

const BARREL_FILE = 'krudo/index.ts'

/** Reads the barrel text; returns empty string when absent. */
const readBarrel = (pkgPath: string): string => {
  const file = join(pkgPath, BARREL_FILE)
  if (!existsSync(file)) return ''
  return readFileSync(file, 'utf8')
}

/** Writes the barrel text, ensuring the directory exists. */
const writeBarrel = (pkgPath: string, text: string): void => {
  const file = join(pkgPath, BARREL_FILE)
  mkdirSync(join(pkgPath, 'krudo'), { recursive: true })
  writeFileSync(file, text, 'utf8')
}

/** Returns the re-export line for one created file. */
const makeBarrelLine = (plan: FilePlan & { action: 'create' }): string => {
  // Convert the .ts path to .js for the import (Node ESM).
  const importPath = './' + plan.path.replace(/^krudo\//, '').replace(/\.ts$/, '.js')
  return `export { ${plan.exportName} } from '${importPath}'`
}

// ---------------------------------------------------------------------------
// Export range finder
// ---------------------------------------------------------------------------

/**
 * Finds the byte range (start, end) of the `export const <name> = ...`
 * statement in the given source text using oxc-parser.
 *
 * Returns undefined when the named export is not found or cannot be parsed.
 */
const findExportRange = (
  path: string,
  text: string,
  exportName: string
): { start: number; end: number } | undefined => {
  const result = parseSync(path, text, { lang: 'ts' })
  if (result.errors.length > 0) return undefined

  const body = result.program.body as Array<Statement>
  for (const stmt of body) {
    if (stmt.type !== 'ExportNamedDeclaration') continue
    const named = stmt as ExportNamedDeclaration
    if (!named.declaration || named.declaration.type !== 'VariableDeclaration') continue
    const varDecl = named.declaration as VariableDeclaration
    const hasExport = varDecl.declarations.some(
      (d) => d.id.type === 'Identifier' && (d.id as { name: string }).name === exportName
    )
    if (hasExport) {
      return { start: stmt.start, end: stmt.end }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// applyFiles
// ---------------------------------------------------------------------------

/**
 * Executes a plan returned by `planFiles`.
 *
 * - `create`: writes the file, then appends one re-export line to the barrel.
 * - `overwrite`: writes the file unconditionally (even if it exists), records
 *   the previous content for undo. Does not touch the barrel.
 * - `edit`: reads the existing file text, records it, then splices in the new
 *   source for the named export's range (the rest of the file is unchanged).
 * - `exists`: records the entry without touching any file.
 *
 * Returns the applied entries so `undoFiles` can reverse them exactly.
 * Never rewrites a file that already exists (create action).
 */
export const applyFiles = (pkgPath: string, plan: ReadonlyArray<FilePlan>): ReadonlyArray<AppliedEntry> => {
  const applied: Array<AppliedEntry> = []

  for (const p of plan) {
    if (p.action === 'exists') {
      applied.push({ path: p.path, action: 'exists', exportName: p.exportName })
      continue
    }

    if (p.action === 'edit') {
      const absPath = join(pkgPath, p.path)
      const previousText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : ''

      // Find the range of the export to replace using the parser.
      const range = findExportRange(absPath, previousText, p.exportName)
      let newText: string
      if (range !== undefined) {
        // Replace only the export's range with the new source.
        // The new source for `edit` is the full declaration text (without trailing newline usually).
        const newDecl = p.source.trimEnd()
        newText = previousText.slice(0, range.start) + newDecl + previousText.slice(range.end)
      } else {
        // Fallback: append to the file.
        newText = previousText + '\n' + p.source
      }

      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, newText, 'utf8')
      applied.push({ path: p.path, action: 'edit', exportName: p.exportName, previousText })
      continue
    }

    // action === 'create'
    if (p.action === 'create') {
      const absPath = join(pkgPath, p.path)
      // Never overwrite an existing file.
      if (!existsSync(absPath)) {
        mkdirSync(dirname(absPath), { recursive: true })
        writeFileSync(absPath, p.source, 'utf8')
      }

      // Append the barrel line.
      const line = makeBarrelLine(p)
      let barrel = readBarrel(pkgPath)
      // Ensure a trailing newline before we append.
      if (barrel.length > 0 && !barrel.endsWith('\n')) barrel += '\n'
      barrel += line + '\n'
      writeBarrel(pkgPath, barrel)

      applied.push({ path: p.path, action: 'create', exportName: p.exportName, barrelLine: line })
    }

    // action === 'overwrite'
    if (p.action === 'overwrite') {
      const absPath = join(pkgPath, p.path)
      const previousText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : ''
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, p.source, 'utf8')
      applied.push({ path: p.path, action: 'overwrite', exportName: p.exportName, previousText })
    }
  }

  return applied
}

// ---------------------------------------------------------------------------
// undoFiles
// ---------------------------------------------------------------------------

/**
 * Reverses exactly what `applyFiles` did.
 *
 * - `create`: removes the file and removes exactly the barrel line that was appended.
 * - `overwrite`: restores the previous file content byte for byte.
 * - `edit`: overwrites the file with the previous text.
 * - `exists`: nothing.
 */
export const undoFiles = (pkgPath: string, applied: ReadonlyArray<AppliedEntry>): void => {
  // Process in reverse so the barrel lines are removed in LIFO order.
  const reversed = [...applied].reverse()

  for (const entry of reversed) {
    if (entry.action === 'exists') continue

    if (entry.action === 'edit') {
      const absPath = join(pkgPath, entry.path)
      writeFileSync(absPath, entry.previousText, 'utf8')
      continue
    }

    if (entry.action === 'overwrite') {
      const absPath = join(pkgPath, entry.path)
      writeFileSync(absPath, entry.previousText, 'utf8')
      continue
    }

    // action === 'create'
    if (entry.action === 'create') {
      const absPath = join(pkgPath, entry.path)
      try {
        unlinkSync(absPath)
      } catch {
        // If the file is already gone, that's fine.
      }

      // Remove the barrel line exactly.
      const barrel = readBarrel(pkgPath)
      const lineToRemove = entry.barrelLine
      // Remove the line (with its trailing newline).
      const updated = barrel.replace(lineToRemove + '\n', '')
      writeBarrel(pkgPath, updated)
    }
  }
}
