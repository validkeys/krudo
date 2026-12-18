import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listExamples } from './examplestore.js'

// ---------------------------------------------------------------------------
// Patterns — the project's own patterns
// ---------------------------------------------------------------------------

/**
 * The patterns from this project's krudo folder.
 *
 * The Author is shown these so it can follow the project's own conventions:
 * its handles (executor interfaces and classes), its factories (env.ts),
 * up to two example claims (one fulfilled, one constrained when both exist),
 * and the config that binds executors to runners.
 *
 * Each is optional because a project may not have any yet.
 */
export interface Patterns {
  /**
   * The combined text of the files under krudo/executors/, up to six files
   * and eight thousand characters. The Author follows them, never changes them.
   */
  readonly handles: string | undefined
  /** The text of krudo/env.ts (factories). */
  readonly factories: string | undefined
  /**
   * One or two example claim files (fulfilled and constrained), joined with a
   * separator. Showing both outcomes ensures the Author has a pattern for
   * error-path claims (`Effect.exit` + `Cause`/`Exit`/`Option`) in addition
   * to happy-path ones.
   */
  readonly exampleClaim: string | undefined
  /** The text of krudo.config.ts. */
  readonly config: string | undefined
}

// ---------------------------------------------------------------------------
// File read helpers
// ---------------------------------------------------------------------------

/** Cap for a single text. Eight thousand characters keeps it inside a model's window. */
const TEXT_CAP = 8000

/** Reads up to TEXT_CAP characters from a file. Returns undefined on error. */
const safeRead = (file: string): string | undefined => {
  try {
    const text = readFileSync(file, 'utf8')
    return text.length > TEXT_CAP ? text.slice(0, TEXT_CAP) : text
  } catch {
    return undefined
  }
}

/** Returns the sorted names of files in a directory. Returns [] when absent. */
const sortedFiles = (dir: string): ReadonlyArray<string> => {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

/** Returns the sorted paths of .ts files directly under a package's krudo/ folder (not in subdirs). */
const krudoClaimFiles = (krudoDir: string): ReadonlyArray<string> => {
  if (!existsSync(krudoDir)) return []
  try {
    return readdirSync(krudoDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.ts') && e.name !== 'index.ts' && e.name !== 'env.ts')
      .map((e) => join(krudoDir, e.name))
      .sort()
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// patternsOf
// ---------------------------------------------------------------------------

/**
 * Reads the patterns from a package's krudo folder.
 *
 * - `handles`: the text of up to six executor files in krudo/executors/,
 *   each capped at TEXT_CAP characters, joined together.
 * - `factories`: the text of krudo/env.ts, capped at TEXT_CAP.
 * - `exampleClaim`: one or two claim files joined together. When both a
 *   fulfilled and a constrained claim exist, both are included so the Author
 *   has a pattern for error-path claims (`Effect.exit`, `Cause`/`Exit`/`Option`)
 *   as well as happy-path ones. Each file is capped at TEXT_CAP characters.
 * - `config`: the text of krudo.config.ts, capped at TEXT_CAP.
 *
 * Nothing under src/ is ever read.
 */
export const patternsOf = async (pkgPath: string): Promise<Patterns> => {
  const krudoDir = join(pkgPath, 'krudo')
  const executorsDir = join(krudoDir, 'executors')

  // Handles: up to six .ts files in krudo/executors/, sorted by name.
  let handles: string | undefined
  const executorFiles = sortedFiles(executorsDir).filter((n) => n.endsWith('.ts'))
  const selectedExecutors = executorFiles.slice(0, 6)
  if (selectedExecutors.length > 0) {
    const parts: Array<string> = []
    for (const name of selectedExecutors) {
      const text = safeRead(join(executorsDir, name))
      if (text !== undefined) parts.push(text)
    }
    if (parts.length > 0) handles = parts.join('\n\n')
  }

  // Factories: krudo/env.ts.
  const envFile = join(krudoDir, 'env.ts')
  const factories = safeRead(envFile)

  // Example claims: drawn from the example library (built-ins + project-local).
  //
  // The library ships a fulfilled example and a constrained example covering
  // the patterns that go wrong without an anchor: { reason } error shape,
  // factory calls in givens, browser acts without per-action timeouts.
  //
  // If the library has no examples, fall back to the old behaviour: pick the
  // first fulfilled and constrained claim files alphabetically.
  let exampleClaim: string | undefined

  const examples = listExamples(pkgPath)

  if (examples.length > 0) {
    // Extract TypeScript code blocks from each example body and join them.
    // The full body (prose + code) is shown so the Author sees the rationale.
    const parts: Array<string> = []
    for (const ex of examples.slice(0, 3)) {
      // Cap each example at TEXT_CAP characters so the prompt stays bounded.
      const text = ex.body.length > TEXT_CAP ? ex.body.slice(0, TEXT_CAP) : ex.body
      parts.push(`// --- example: ${ex.title} ---\n\n${text}`)
    }
    if (parts.length > 0) exampleClaim = parts.join('\n\n')
  } else {
    // Fallback: pick from real claim files alphabetically (original behaviour).
    const claimFiles = krudoClaimFiles(krudoDir)
    const requirementFiles = claimFiles.filter((f) => f.includes('-R.'))

    const readText = (f: string): string | undefined => {
      try {
        return readFileSync(f, 'utf8')
      } catch {
        return undefined
      }
    }

    let fulfilledFile: string | undefined
    let constrainedFile: string | undefined
    for (const f of requirementFiles) {
      const text = readText(f)
      if (text === undefined) continue
      if (constrainedFile === undefined && text.includes("'constrained'")) {
        constrainedFile = f
      } else if (fulfilledFile === undefined && !text.includes("'constrained'")) {
        fulfilledFile = f
      }
      if (fulfilledFile !== undefined && constrainedFile !== undefined) break
    }

    // Fall back to any claim file when no -R. files exist.
    const primaryFile = fulfilledFile ?? constrainedFile ?? claimFiles[0]

    if (primaryFile !== undefined) {
      const primaryText = safeRead(primaryFile)
      if (primaryText !== undefined) {
        if (constrainedFile !== undefined && constrainedFile !== primaryFile) {
          const constrainedText = safeRead(constrainedFile)
          exampleClaim =
            constrainedText !== undefined
              ? `${primaryText}\n\n// --- constrained (error-path) example ---\n\n${constrainedText}`
              : primaryText
        } else {
          exampleClaim = primaryText
        }
      }
    }
  }

  // Config: krudo.config.ts at the package root.
  const configFile = join(pkgPath, 'krudo.config.ts')
  const config = safeRead(configFile)

  return { handles, factories, exampleClaim, config }
}
