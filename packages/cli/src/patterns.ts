import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join } from 'node:path'
import { listExamples } from './examplestore.js'
import { readJsonc } from './resolvers.js'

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
  /**
   * The rendered compiler-strictness block: one line per curated strictness
   * flag the package's tsconfig chain turns on, with the house rule spelled
   * out for the ones that most often bite generated claims. Undefined when
   * no curated flag is true, so prompts stay byte-identical.
   */
  readonly compilerOptions: string | undefined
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
// Compiler strictness — the package's tsconfig extends chain
// ---------------------------------------------------------------------------

/** The strictness flags krudo curates: the ones that most often bite generated claims. */
const CURATED_FLAGS: ReadonlyArray<string> = [
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'noImplicitReturns',
  'noPropertyAccessFromIndexSignature',
  'noUnusedLocals',
  'noUnusedParameters',
  'noFallthroughCasesInSwitch'
]

/** Reads one tsconfig-looking file as JSONC. Undefined when it is missing, unreadable or not JSON. */
const readConfig = (file: string): Record<string, unknown> | undefined => {
  try {
    const parsed = readJsonc(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolves one `extends` specifier against the config that wrote it.
 * Relative specifiers sit beside their config, `.json` appended when the
 * specifier names no extension. Bare specifiers resolve through node_modules
 * walking upward with the candidate list of `defaultPackageConfig`
 * (resolvers.ts): the specifier, with `.json`, then as a `tsconfig.json`
 * inside the named package. Undefined when nothing is found.
 */
const resolveExtends = (specifier: string, configDir: string): string | undefined => {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return extname(specifier) === '' ? join(configDir, `${specifier}.json`) : join(configDir, specifier)
  }
  const candidates = specifier.endsWith('.json')
    ? [specifier]
    : [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`]
  for (const candidate of candidates) {
    try {
      return createRequire(join(configDir, 'index.js')).resolve(candidate)
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Records the curated flags one config's `compilerOptions` decides. Callers
 * decide configs in precedence order, lowest first, so the last decision for
 * a flag is the nearest config's and the earliest `extends` entry's — the
 * order TypeScript merges them. A flag counts only when some config sets it
 * exactly `true`.
 */
const decideFlags = (compilerOptions: unknown, decided: Set<string>, trueFlags: Set<string>): void => {
  if (compilerOptions === null || typeof compilerOptions !== 'object') return
  const options = compilerOptions as Record<string, unknown>
  for (const flag of CURATED_FLAGS) {
    const value = options[flag]
    if (value === undefined) continue
    decided.add(flag)
    if (value === true) trueFlags.add(flag)
    else trueFlags.delete(flag)
  }
}

/** The `extends` specifiers one config names: the string as written, or only the array's string entries, in order. */
const extendsSpecifiers = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string')
  return []
}

/**
 * The curated compiler strictness flags a package turns on, read from its
 * tsconfig inheritance: the package's own `tsconfig.json` and every config
 * it `extends` — each entry of an array `extends` too, since TypeScript
 * merges them all. Precedence is TypeScript's: the nearest config wins, and
 * among an `extends` array the earliest entry beats the later ones. A flag
 * counts only when a config sets it exactly `true` under `compilerOptions`.
 * A visited set stops an `extends` cycle, and missing or unreadable configs
 * degrade silently — that config simply contributes nothing, never an error.
 * Returns the names of the true flags, sorted, or undefined when none is
 * true, so prompts stay byte-identical for packages without extra
 * strictness.
 */
export const strictnessOf = (pkgPath: string): ReadonlyArray<string> | undefined => {
  const decided = new Set<string>()
  const trueFlags = new Set<string>()
  const visited = new Set<string>()

  // Depth-first from the package's own config, every parent decided before
  // the config that extends it and an extends array last-to-first, so the
  // last decision recorded is the highest-precedence one.
  const visit = (file: string): void => {
    if (visited.has(file)) return
    visited.add(file)
    const config = readConfig(file)
    if (config === undefined) return
    const configDir = dirname(file)
    const specifiers = extendsSpecifiers(config['extends'])
    for (let i = specifiers.length - 1; i >= 0; i--) {
      const resolved = resolveExtends(specifiers[i]!, configDir)
      if (resolved !== undefined) visit(resolved)
    }
    decideFlags(config['compilerOptions'], decided, trueFlags)
  }
  visit(join(pkgPath, 'tsconfig.json'))
  return trueFlags.size > 0 ? [...trueFlags].sort() : undefined
}

/**
 * The house rule spelled out for the strictness flags that most often bite
 * generated claims. Flags absent here get no extra line.
 */
const HOUSE_RULES: Readonly<Record<string, string>> = {
  noUncheckedIndexedAccess:
    'under noUncheckedIndexedAccess an index access is `T | undefined`: assert length or use a non-null assertion exactly as the example claim does (`parsed.errors[0]!`)',
  exactOptionalPropertyTypes:
    'under exactOptionalPropertyTypes optional properties do not accept an explicit `undefined`'
}

/**
 * Renders the compiler-strictness block: one line per true flag naming it,
 * and the house rule spelled out under the flags that bite. Kept short —
 * a handful of lines — so it rides inside the prompt window unchanged.
 */
const renderCompilerOptions = (flags: ReadonlyArray<string>): string => {
  const lines: Array<string> = ['Compiler strictness this package turns on — claims must typecheck under it:']
  for (const flag of flags) {
    lines.push(`- ${flag}`)
    const rule = HOUSE_RULES[flag]
    if (rule !== undefined) lines.push(`  ${rule}.`)
  }
  return lines.join('\n')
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
 * - `compilerOptions`: the rendered compiler-strictness block, one line per
 *   curated strictness flag the package's tsconfig chain turns on, undefined
 *   when none is true so prompts stay byte-identical.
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

  // Compiler strictness: the curated flags the package's tsconfig chain turns on,
  // rendered only when there is at least one so prompts stay byte-identical otherwise.
  const strictness = strictnessOf(pkgPath)
  const compilerOptions = strictness === undefined ? undefined : renderCompilerOptions(strictness)

  return { handles, factories, exampleClaim, config, compilerOptions }
}
