/**
 * The `krudo add` commands: generate one complete claim file per invocation.
 * Never mutate existing TypeScript files (triage decision D1).
 */
import { readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { UsageError } from './command.js'
import { parseCode } from './codes.js'

/** The stable JSON result every `add` command prints under `--json`. Agents parse these five keys. */
export interface AddResult {
  /** `created` when the file was written, `skipped` when it already existed, `dry-run` when nothing was written. */
  readonly action: 'created' | 'skipped' | 'dry-run'
  /** What kind of claim file was generated. */
  readonly kind: 'domain' | 'feature' | 'requirement'
  /** The human name as given on the command line. */
  readonly name: string
  /** The generated file, relative to the krudo root. */
  readonly file: string
  /** The TypeScript export name in the generated file. */
  readonly export: string
}

/** Splits a name into words on any run of non-alphanumeric characters. */
const words = (name: string): ReadonlyArray<string> => name.split(/[^a-zA-Z0-9]+/).filter((word) => word.length > 0)

/**
 * The PascalCase export name for a domain or feature.
 *
 * @example
 * toPascalCase('Shopping cart') // 'ShoppingCart'
 */
export const toPascalCase = (name: string): string =>
  words(name)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')

/**
 * The camelCase export name for a requirement.
 *
 * @example
 * toCamelCase('I can pay with a credit card') // 'iCanPayWithACreditCard'
 */
export const toCamelCase = (name: string): string =>
  words(name)
    .map((word, index) => (index === 0 ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join('')

/** The alphabet parseCode accepts for a namespace: uppercase, then letters, digits or underscores. */
const NAMESPACE_PATTERN = /^[A-Z][A-Z0-9_]*$/

/**
 * The namespace shared by the claim files in a krudo folder, or undefined when
 * it cannot be determined. Reads the folder's `.ts` filenames, strips the
 * `.feature.ts` or `.ts` suffix, and runs parseCode() over the remainder; a
 * non-claim file such as `env.ts` contributes nothing. One unique namespace is
 * returned; zero or several give undefined.
 */
export const inferNamespace = (krudoDir: string): string | undefined => {
  let entries: ReadonlyArray<string>
  try {
    entries = readdirSync(krudoDir)
  } catch {
    return undefined
  }
  const namespaces: Array<string> = []
  for (const entry of entries) {
    if (!entry.endsWith('.ts')) continue
    const code = entry.endsWith('.feature.ts') ? entry.slice(0, -'.feature.ts'.length) : entry.slice(0, -'.ts'.length)
    const parsed = parseCode(code)
    if (parsed !== undefined && !namespaces.includes(parsed.namespace)) namespaces.push(parsed.namespace)
  }
  return namespaces.length === 1 ? namespaces[0] : undefined
}

/**
 * The namespace for a generated file: an explicit `--namespace` wins (D2);
 * otherwise it is inferred from the krudo folder's filenames. A malformed
 * explicit namespace, or one that cannot be inferred, is a usage error.
 */
export const resolveNamespace = (explicit: string | undefined, krudoDir: string): string => {
  if (explicit !== undefined) {
    if (!NAMESPACE_PATTERN.test(explicit)) {
      throw new UsageError({
        message: `invalid namespace '${explicit}' — expected UPPERCASE letters, digits or underscores starting with a letter, e.g. --namespace CART`
      })
    }
    return explicit
  }
  const inferred = inferNamespace(krudoDir)
  if (inferred === undefined) {
    throw new UsageError({
      message: 'could not infer the namespace from the krudo folder — pass --namespace <NS> (e.g. --namespace CART)'
    })
  }
  return inferred
}

/** Collapses a barrel line to its comparison form: trimmed, internal whitespace runs to one space. */
const normalizeLine = (line: string): string => line.trim().replace(/\s+/g, ' ')

/**
 * The barrel re-export line for one generated file. `fileBasename` is the file
 * name without the `.ts` extension — the `.js` extension is added here.
 */
export const barrelLine = (exportName: string, fileBasename: string): string =>
  `export { ${exportName} } from './${fileBasename}.js'`

/**
 * Appends one export line to the krudo barrel (triage decision D3). A missing
 * barrel is created with exactly the one line. An existing barrel is never
 * rewritten or reordered: each line is compared in normalized form and the
 * wanted line is appended only when absent.
 *
 * Limitation: the match is exact-string after whitespace normalization, not an
 * AST parse. An unusually formatted barrel — a multi-line re-export, or an
 * aliased one — may not match and will get a duplicated-looking extra line;
 * removing it by hand is acceptable.
 */
export const appendToBarrel = (barrelPath: string, line: string): 'appended' | 'present' | 'created' => {
  const wanted = normalizeLine(line)
  if (!existsSync(barrelPath)) {
    mkdirSync(dirname(barrelPath), { recursive: true })
    writeFileSync(barrelPath, line + '\n', 'utf8')
    return 'created'
  }
  const content = readFileSync(barrelPath, 'utf8')
  const present = content.split('\n').some((existing) => normalizeLine(existing) === wanted)
  if (present) return 'present'
  // Keep the existing bytes intact; only ensure one newline before the new line.
  const separator = content === '' || content.endsWith('\n') ? '' : '\n'
  writeFileSync(barrelPath, content + separator + line + '\n', 'utf8')
  return 'appended'
}
