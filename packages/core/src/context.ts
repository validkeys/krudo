import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(import.meta.url)

// V8 names an ES module's frame by its URL, and evaluated code by whatever word it was given: only a file can be a base.
const asPath = (file: string): string | undefined => {
  if (file.startsWith('file:')) {
    try {
      return fileURLToPath(file)
    } catch {
      return undefined
    }
  }
  return isAbsolute(file) ? file : undefined
}

/**
 * The file of the first caller outside this module, as the stack names it.
 * Undefined when the stack names none that is a file: evaluated code, say.
 */
const callerFile = (): string | undefined => {
  // The call sites are needed, not their text, so V8's formatter is set aside for one read.
  const prepare = Error.prepareStackTrace
  const error = new Error()
  Error.prepareStackTrace = (_, sites) => sites
  const sites = error.stack as unknown as ReadonlyArray<NodeJS.CallSite>
  Error.prepareStackTrace = prepare
  for (const site of sites) {
    const file = site.getFileName()
    if (file === null || file.startsWith('node:')) continue
    const path = asPath(file)
    if (path === here) continue
    return path
  }
  return undefined
}

// Read when `contextFromFile` is called: the caller is then the feature file, and the stack still names it.
const readContextFile = (file: string): string => {
  const caller = callerFile()
  const path = isAbsolute(file) ? file : resolve(caller === undefined ? process.cwd() : dirname(caller), file)
  return readFileSync(path, 'utf8').trim()
}

/**
 * Pipeable operator that attaches business context to any hierarchy node: the
 * background a reader, human or agent, needs to understand what the node is
 * for. The text is trimmed; a later call replaces an earlier one.
 *
 * @example
 * feature('Checkout').pipe(
 *   context('Users must be signed in. Payment is processed via Stripe.')
 * )
 */
export const context =
  <T extends { readonly context: string | undefined }>(text: string): ((node: T) => T) =>
  (node) => ({ ...node, context: text.trim() })

/**
 * Pipeable operator that attaches business context from a file, Markdown say,
 * to any hierarchy node. The node carries the file's text, trimmed, never its
 * path. The file is read when this is called, so a missing one fails the
 * module that calls it. A relative path is resolved against the file that
 * calls this, or the working directory when that cannot be known.
 *
 * @example
 * feature('Checkout').pipe(contextFromFile('./context/checkout.md'))
 */
export const contextFromFile = <T extends { readonly context: string | undefined }>(file: string): ((node: T) => T) => {
  const text = readContextFile(file)
  return (node) => ({ ...node, context: text })
}
