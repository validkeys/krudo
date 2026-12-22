import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { type Rules } from './archrules.js'
import { count, coverageLine, type Coverage, type Source, shortListReasons, type UnverifiedFile } from './codefacts.js'
import { type Command, err, messageOf, UsageError } from './command.js'
import { codeRoot } from './gitrev.js'
import { type Edge, type Resolution, resolveContext } from './resolvers.js'
import { allowedLanguages, evaluate, fileFacts, krudoConfigFile, workingTree } from './rulelint.js'
import { type Language, languageOf } from './syntax.js'
import { caution, head, quiet } from './style.js'
import { emit, type Verb, type VerbResult } from './verb.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The result of `krudo evidence imports`, identical on every door (P1, F12). */
export interface EvidenceImportsResult {
  /** The file, relative to the krudo root. */
  readonly path: string
  readonly language: Language
  /** Every import of the file, in the order of the file, each with where it resolves. */
  readonly imports: ReadonlyArray<Edge>
  /** The file itself, when krudo could not evaluate it. Empty when it could (F9). */
  readonly unverified: ReadonlyArray<UnverifiedFile>
  readonly coverage: ReadonlyArray<Coverage>
  /** What answered, at which revision, from which digest (F1). */
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  /** The verb writes nothing, so there is no report. */
  readonly report: ''
}

const CLEAN = 'krudo rule lint evaluates every file against the architecture rules.'
const UNPLACED =
  'Some imports could not be placed; krudo rule lint names every file of the krudo root that could not be evaluated.'

const empty: EvidenceImportsResult = {
  path: '',
  language: 'ts',
  imports: [],
  unverified: [],
  coverage: [],
  sources: [],
  next: CLEAN,
  report: ''
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** `rule lint` evaluates the rules; here there are none, and the coverage and the unverified files are the same work (F13). */
const NO_LAYERS: Rules = { version: 'v1alpha1', layers: [] }

/** A folder as the system names it: macOS hands out `/var/…` where it reports `/private/var/…` for one folder. A folder that is not there is kept as given. */
const canonical = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** A path under the krudo root, in posix form; undefined when it is the root itself or lies outside it. */
const underRoot = (root: string, absolute: string): string | undefined => {
  const rel = relative(root, absolute).split(sep).join('/')
  return rel === '' || rel.startsWith('../') || rel === '..' || isAbsolute(rel) ? undefined : rel
}

/** The revision as a person reads it: seven characters, or `none`. */
const shortRevision = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const where = (resolution: Resolution): string =>
  resolution.kind === 'path'
    ? `→ ${resolution.path}`
    : resolution.kind === 'external'
      ? 'package'
      : `unverified: ${resolution.reason} — verified by ${resolution.verifiedBy}`

/** The text of `krudo evidence imports`: the file, each import by line and where it resolves, the coverage line, the source, then next. */
export const textOf = (result: EvidenceImportsResult): string => {
  const placed = result.imports.filter((imported) => imported.resolution.kind !== 'unverified').length
  const lines: Array<string> = [
    head(
      `${result.path} (${result.language}): ${count(result.imports.length, 'import')}, ${placed} placed, ${result.unverified.length} unverified`
    ),
    ''
  ]
  // The specifier column fits the longest one, with room for a space before where it resolves.
  const column = Math.max(28, ...result.imports.map((imported) => imported.specifier.length + 2))
  for (const imported of result.imports) {
    const target = where(imported.resolution)
    lines.push(
      `  ${String(imported.line).padStart(3)}  ${imported.specifier.padEnd(column)}${imported.resolution.kind === 'unverified' ? caution(target) : target}`
    )
  }
  if (result.imports.length > 0) lines.push('')
  // A file whose parse error holds an import may have more of them than are listed.
  const notWhole = result.unverified.find((file) => shortListReasons.includes(file.reason))
  if (notWhole !== undefined) {
    lines.push(caution(`  The import list may be short: ${notWhole.reason} — verified by ${notWhole.verifiedBy}`), '')
  }
  lines.push(`${quiet('coverage:')} ${coverageLine(result.coverage, result.unverified)}`)
  lines.push(
    quiet(
      `source: ${result.sources[0]?.source ?? 'tree-sitter'} at ${shortRevision(result.sources[0]?.revision ?? 'none')}`
    )
  )
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Arguments and help
// ---------------------------------------------------------------------------

/** What the arguments of `krudo evidence imports` say. */
interface Parsed {
  readonly root: string | undefined
  readonly paths: ReadonlyArray<string>
  readonly help: boolean
}

/** Parses the arguments of `krudo evidence imports`. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { root: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    })
    return { root: values.root, paths: positionals, help: values.help ?? false }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

export const evidenceImportsHelp = `krudo evidence imports: the imports of one file, and where each resolves

Reads one file in process and gives every import with the line it is on and
where it resolves. krudo reads Go, TypeScript, JavaScript, Python, Java and
Kotlin. An import of this repository is placed under the krudo root; a
package or a library stays as written; an import krudo could not place is
unverified, and the answer says what would verify it. No model is called.

This is what krudo rule lint itself reads: the same facts, for one file. A
file's language can be outside designs.languages in krudo.config.ts; then it
is out of scope here too.

The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top; the path is relative to the current directory.

Usage:
  krudo evidence imports <path> [--root <dir>] [--json]
  krudo evidence imports --help

Arguments:
  path   The file to read, relative to the current directory.

Options:
  --root <dir>   The krudo root. Default: found as described above
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Every import was placed
  1  An import could not be placed, or the file could not be read whole
  2  Usage error

Example:
  $ krudo evidence imports src/app/order.ts
  src/app/order.ts (ts): 3 imports, 2 placed, 1 unverified

    1  react                       package
    2  ./storage.js                → src/app/storage.ts
    3  @/config                    unverified: a tsconfig path alias — verified by a tsconfig paths resolver

  coverage: ts 2 imports resolved, 1 import unresolved, 1 file unverified (a tsconfig path alias)
  source: tree-sitter at 1a2b3c4

  next: Some imports could not be placed; krudo rule lint names every file of
  the krudo root that could not be evaluated.`

const usage = (message: string): VerbResult<EvidenceImportsResult> => ({
  exit: 2,
  result: empty,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

// ---------------------------------------------------------------------------
// The verb and the command
// ---------------------------------------------------------------------------

/**
 * `krudo evidence imports <path>` (F12, F13): the facts of one file, read the
 * way the gate reads them. It prints nothing (P4) and writes nothing.
 */
export const evidenceImportsVerb: Verb<EvidenceImportsResult> = {
  name: 'evidence_imports',
  run: async (args, cwd) => {
    let parsed: Parsed
    try {
      parsed = parse(args)
    } catch (e) {
      return usage(messageOf(e))
    }
    if (parsed.help) return { exit: 0, result: empty, text: evidenceImportsHelp, diagnostics: [] }
    if (parsed.paths.length !== 1) return usage('evidence imports takes one path')
    const named = parsed.paths[0]!
    // Both are read as the system names them: macOS hands out `/var/…` where it reports `/private/var/…` for one folder.
    const here = canonical(cwd)
    const root = canonical(codeRoot(here, parsed.root))
    // The allowlist is read first: a config that cannot be read stops the verb before any file is.
    const allowed = await allowedLanguages(root)
    if (!allowed.ok) return usage(allowed.message)

    const path = underRoot(root, resolve(here, isAbsolute(named) ? canonical(named) : named))
    if (path === undefined) return usage(`"${named}" is outside the krudo root ${root}`)
    const tree = workingTree(root)
    if (tree.read(path) === undefined) return usage(`no file at ${path} under the krudo root`)
    const language = languageOf(path)
    if (language === undefined) return usage(`krudo does not read ${path}: no language is named by its extension`)
    if (allowed.languages !== undefined && !allowed.languages.includes(language)) {
      return usage(`${language} is outside designs.languages in ${krudoConfigFile} (${allowed.languages.join(', ')})`)
    }

    const context = resolveContext(tree.files, tree.read)
    const facts = fileFacts(tree, path, context)
    if (facts === undefined) return usage(`krudo could not read ${path}`)
    const { unverified, coverage } = evaluate(NO_LAYERS, [facts], { go: context.go, revision: tree.revision })
    const result: EvidenceImportsResult = {
      path,
      language,
      imports: facts.imports,
      unverified,
      coverage,
      sources: [{ source: 'tree-sitter', query: 'imports', revision: tree.revision, digest: facts.digest }],
      next: unverified.length > 0 ? UNPLACED : CLEAN,
      report: ''
    }
    return { exit: unverified.length > 0 ? 1 : 0, result, text: textOf(result), diagnostics: [] }
  }
}

/** The `krudo evidence imports` command. */
export const evidenceImports: Command = {
  name: 'evidence imports',
  summary: 'The imports of one file, and where each resolves; read in process, no model',
  help: evidenceImportsHelp,
  main: async (args, cwd) => {
    try {
      return emit(await evidenceImportsVerb.run(args, cwd), args.includes('--json'))
    } catch (error) {
      if (error instanceof UsageError) {
        err(`krudo: ${error.message}\n\n${evidenceImportsHelp}`)
        return 2
      }
      err(`krudo: ${messageOf(error)}`)
      return 1
    }
  }
}
