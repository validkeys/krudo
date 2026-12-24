/**
 * The `krudo add` commands: generate one complete claim file per invocation.
 * Never mutate existing TypeScript files (triage decision D1).
 */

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
const words = (name: string): ReadonlyArray<string> =>
  name.split(/[^a-zA-Z0-9]+/).filter((word) => word.length > 0)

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
