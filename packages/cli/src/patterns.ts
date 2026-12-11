import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// Patterns — the project's own patterns
// ---------------------------------------------------------------------------

/**
 * The patterns from this project's krudo folder.
 *
 * The Author is shown these so it can follow the project's own conventions:
 * its handles (executor interfaces and classes), its factories (env.ts),
 * one example claim, and the config that binds executors to runners.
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
  /** The text of one claim file (the first by path). */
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
 * - `exampleClaim`: the text of the first claim file (not index.ts, not env.ts)
 *   under krudo/, capped at TEXT_CAP.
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

  // Example claim: first .ts file (not index.ts, not env.ts) under krudo/.
  let exampleClaim: string | undefined
  const claimFiles = krudoClaimFiles(krudoDir)
  if (claimFiles.length > 0) {
    exampleClaim = safeRead(claimFiles[0]!)
  }

  // Config: krudo.config.ts at the package root.
  const configFile = join(pkgPath, 'krudo.config.ts')
  const config = safeRead(configFile)

  return { handles, factories, exampleClaim, config }
}

// ---------------------------------------------------------------------------
// renderPatterns
// ---------------------------------------------------------------------------

/**
 * Renders the patterns as a labelled block of text for a model's context.
 *
 * Each non-undefined part is wrapped in a named section that says the code
 * is the project's own and is to be followed, not changed.
 */
export const renderPatterns = (patterns: Patterns): string => {
  const sections: Array<string> = []

  const addSection = (label: string, text: string | undefined): void => {
    if (text === undefined) return
    sections.push(
      `## ${label} (this is the project's own code — follow it, do not change it)\n\n${text}`
    )
  }

  addSection('handles', patterns.handles)
  addSection('factories', patterns.factories)
  addSection('exampleClaim', patterns.exampleClaim)
  addSection('config', patterns.config)

  return sections.join('\n\n')
}
