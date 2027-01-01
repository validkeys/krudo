import MiniSearch from 'minisearch'
import { realpathSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { type Source } from './codefacts.js'
import { type Command, err, messageOf, UsageError } from './command.js'
import {
  ask,
  type Disagreement,
  type Evidence,
  type FailedSource,
  type StaleSource,
  type UnverifiedEvidence,
  type SourceCoverage,
  NO_SOURCE_REASON
} from './evidencefacts.js'
import { codeRoot, revParse, throwIfNotRevision } from './gitrev.js'
import { designConfig, krudoConfigFile, languagesOf, workingTree } from './rulelint.js'
import type { Caller, Implementation, Located, SymbolHit } from './sourceadapters.js'
import { type ConfiguredSource, resolveAutoSources, sourcesOf, type SourceName } from './sources.js'
import { type Language, languageOf, sourceFiles, unsupportedNoteOf } from './syntax.js'
import { buildSymbolTable, SYMBOLS_SHOWN } from './symbols.js'
import { caution, head, quiet } from './style.js'
import { emit, type Verb, type VerbResult } from './verb.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type WithSource<T> = T & { readonly source: SourceName }

/** One caller as `evidence callers` gives it: the source's row, its source, and whether a test makes it. */
export type CallerRow = WithSource<Caller> & { readonly test: boolean }

/** The basis every source-backed answer carries (F1, F12). */
interface Basis {
  readonly found: boolean
  readonly target: Located | undefined
  readonly disagreements: ReadonlyArray<Disagreement>
  readonly failed: ReadonlyArray<FailedSource>
  readonly unverified: ReadonlyArray<UnverifiedEvidence>
  readonly coverage: ReadonlyArray<SourceCoverage>
  readonly sources: ReadonlyArray<Source>
  /** Every source that could not confirm its answer is current; absent when every source did (issue 25). */
  readonly staleness?: ReadonlyArray<StaleSource>
  readonly next: string
  /** The verbs write nothing, so there is no report. */
  readonly report: ''
}

/** The result of `krudo evidence callers <symbol>`, identical on every door (P1). */
export interface CallersResult extends Basis {
  readonly symbol: string
  readonly callers: ReadonlyArray<CallerRow>
}

/** The result of `krudo evidence implementations <interface>`, identical on every door (P1). */
export interface ImplementationsResult extends Basis {
  readonly interface: string
  readonly implementations: ReadonlyArray<WithSource<Implementation>>
}

/** A file of the krudo root whose path matches a query, read in process. */
export interface FileHit {
  readonly path: string
  /** How well the path matched; higher is better. */
  readonly score: number
}

/** One symbol row of a search: a source's hit, or one the table read in process. */
export type SearchRow = SymbolHit & { readonly source: string }

/** The result of `krudo evidence search "<query>"`, identical on every door (P1). A search keeps every source's symbols, so it never disagrees. */
export interface SearchResult extends Basis {
  readonly query: string
  readonly symbols: ReadonlyArray<SearchRow>
  readonly files: ReadonlyArray<FileHit>
}

// Both kinds of source, as the help states them (F10): a hint that showed only agent-lsp read as if the graph were not krudo's.
const SOURCE_CONFIG =
  "Configure a source in krudo.config.ts: designs.sources = { agentLsp: { command: 'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] } } for language " +
  "servers, or { codebaseMemory: { command: 'codebase-memory-mcp' } } for a graph"
// The zero-config option leads (issue 113): a user need not know the adapter, command or args to have a source.
const SOURCE_HINT = `Set designs.sources: 'auto' in krudo.config.ts to detect a source from the project; or configure one explicitly: ${SOURCE_CONFIG}; with both, the language server wins a disagreement. A workspace on TypeScript 7 has no tsserver.js, so typescript-language-server needs a TS 6 tsserver-path — see CONTRIBUTING.md.`

const basis = (): Basis => ({
  found: false,
  target: undefined,
  disagreements: [],
  failed: [],
  unverified: [],
  coverage: [],
  sources: [],
  next: SOURCE_HINT,
  report: ''
})

const emptyCallers: CallersResult = { symbol: '', callers: [], ...basis() }
const emptyImplementations: ImplementationsResult = { interface: '', implementations: [], ...basis() }
const emptySearch: SearchResult = { query: '', symbols: [], files: [], ...basis() }

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

/** What the arguments of an evidence verb say. */
interface Parsed {
  readonly root: string | undefined
  readonly rev: string | undefined
  readonly positionals: ReadonlyArray<string>
  readonly help: boolean
}

/** Parses the arguments of an evidence verb. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>, takesRev: boolean): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        ...(takesRev ? { rev: { type: 'string' } } : {}),
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    })
    return {
      root: values.root,
      rev: typeof values.rev === 'string' ? values.rev : undefined,
      positionals,
      help: values.help ?? false
    }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

/** A folder as the system names it: macOS hands out `/var/…` where it reports `/private/var/…` for one folder. A folder that is not there is kept as given. */
const canonical = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const short = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** `path:line`, or `path:line:column` when the source gave one. */
const at = (row: Located): string => `${row.path}:${row.line}${row.column === undefined ? '' : `:${row.column}`}`

/** The lines every source-backed answer ends with: who did not answer, the disagreements, the unverified, the sources, the coverage, then next (F1, F9, F12). */
/** The unverified lines: why nothing could be verified, and what would. */
const unverifiedLines = (result: Basis): ReadonlyArray<string> =>
  result.unverified.map((u) => caution(`unverified: ${u.reason}. To verify: ${u.verifiedBy}`))

/** The lines every source-backed answer ends with (F1, F9, F12). */
const basisLines = (result: Basis, options: { readonly unverifiedFirst?: boolean } = {}): ReadonlyArray<string> => {
  const lines: Array<string> = []
  for (const failure of result.failed) lines.push(caution(`  ${failure.source} did not answer: ${failure.reason}`))
  for (const d of result.disagreements) {
    // A side that said nothing beyond the other is not named.
    const sides = [
      ...(d.onlyHere.length > 0 ? [`only ${d.here} has ${d.onlyHere.join(', ')}`] : []),
      ...(d.onlyThere.length > 0 ? [`only ${d.other} has ${d.onlyThere.join(', ')}`] : [])
    ]
    lines.push(caution(`  disagreement with ${d.other}: ${sides.join('; ')}`))
  }
  // A search with nothing found of the tree says why before it lists what it read itself.
  if (!options.unverifiedFirst) lines.push(...unverifiedLines(result))
  // A source that could not confirm its answer is current says so before the record names the sources (issue 25).
  for (const s of result.staleness ?? []) lines.push(caution(`  ${s.source} could not confirm freshness: ${s.reason}`))
  const sources = result.sources.map((s) => `${s.source} at ${short(s.revision)} (${s.query})`)
  lines.push(quiet(`sources: ${sources.length > 0 ? sources.join(' · ') : 'none'}`))
  const coverage = result.coverage.map((c) => `${c.language} ${c.files} files (${c.sources.join(', ') || 'no source'})`)
  lines.push(`${quiet('coverage:')} ${coverage.length > 0 ? coverage.join(' · ') : 'nothing in scope'}`)
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines
}

/** What to do next, from what the answer says. */
const nextOf = (result: Pick<Basis, 'unverified' | 'found'>, verb: string, name: string): string => {
  const unverified = result.unverified[0]
  if (unverified === undefined) {
    return result.found
      ? `The callers are the blast radius of ${name}: change what it promises with them in mind.`
      : `No source knows a symbol named ${name}. krudo evidence search "${name.split('.').pop() ?? name}" finds the symbols the sources do know.`
  }
  if (unverified.reason === NO_SOURCE_REASON) return SOURCE_HINT
  if (unverified.reason.startsWith('stale: the sources answer')) return `Ask at the head: krudo ${verb} ${name}`
  return `Start the source, or set designs.sources in krudo.config.ts, then run krudo ${verb} ${name} again.`
}

/** How a row list reads in a headline: a language server names call sites, the graph names callers, a server without a call hierarchy names references. */
const rowCount = (
  rows: ReadonlyArray<{ readonly kind: 'call' | 'reference'; readonly source?: SourceName }>
): string => {
  const noun = !rows.every((row) => row.kind === 'call')
    ? rows.every((row) => row.kind === 'reference')
      ? 'reference'
      : 'site'
    : rows.every((row) => row.source === 'codebase-memory')
      ? 'caller'
      : 'call site'
  return `${rows.length} ${noun}${rows.length === 1 ? '' : 's'}`
}

/** The width of the place column: the longest `path:line:column`, or `target`, with room for a space before what follows. */
const placeWidth = (places: ReadonlyArray<string>): number =>
  Math.max('target'.length, ...places.map((place) => place.length)) + 2

/** The source whose rows are the answer: the first row's, else the first source that answered. */
const answeredBy = (rows: ReadonlyArray<{ readonly source: SourceName }>, sources: ReadonlyArray<Source>): string =>
  rows[0]?.source ?? sources[0]?.source ?? 'no source'

/** The text of `krudo evidence callers`: the symbol, the target, each caller, then the basis. */
export const callersText = (result: CallersResult): string => {
  const lines: Array<string> = []
  // Nothing could verify it is not "no source knows": the question was never answered.
  if (result.unverified.length > 0) {
    lines.push(head(`callers of ${result.symbol}: nothing could verify it`), '')
  } else if (!result.found) {
    lines.push(head(`callers of ${result.symbol}: no source knows a symbol named ${result.symbol}`), '')
  } else {
    lines.push(
      head(
        `callers of ${result.symbol}: ${rowCount(result.callers)} per ${answeredBy(result.callers, result.sources)}`
      ),
      ''
    )
    const width = placeWidth(result.callers.map(at))
    if (result.target !== undefined) lines.push(`  ${'target'.padEnd(width)}${at(result.target)}`, '')
    for (const row of result.callers) lines.push(`  ${at(row).padEnd(width)}${row.name}${row.test ? '  (test)' : ''}`)
    lines.push('')
  }
  lines.push(...basisLines(result))
  return lines.join('\n')
}

/** The text of `krudo evidence implementations`: the interface, the target, each implementation, then the basis. */
export const implementationsText = (result: ImplementationsResult): string => {
  const lines: Array<string> = []
  if (result.unverified.length > 0) {
    lines.push(head(`implementations of ${result.interface}: nothing could verify it`), '')
  } else if (!result.found) {
    lines.push(head(`implementations of ${result.interface}: no source knows a symbol named ${result.interface}`), '')
  } else {
    const n = result.implementations.length
    lines.push(
      head(
        `implementations of ${result.interface}: ${n} type${n === 1 ? '' : 's'} per ${answeredBy(result.implementations, result.sources)}`
      ),
      ''
    )
    const width = placeWidth(result.implementations.map(at))
    if (result.target !== undefined) lines.push(`  ${'target'.padEnd(width)}${at(result.target)}`, '')
    for (const row of result.implementations) lines.push(`  ${at(row).padEnd(width)}${row.name}`)
    lines.push('')
  }
  lines.push(...basisLines(result))
  return lines.join('\n')
}

/**
 * The text of `krudo evidence search`: the symbols, then the files, then the basis. The file types
 * the tree holds that no grammar reads are the verb's finding about the tree, not part of the
 * result the doors share — the MCP schema pins the result's properties — so they ride the text.
 */
export const searchByText = (result: SearchResult, unsupported: ReadonlyArray<string> = []): string => {
  const lines: Array<string> = []
  const nothing = result.symbols.length === 0 && result.files.length === 0
  const symbols = `${result.symbols.length} symbol${result.symbols.length === 1 ? '' : 's'}${
    result.sources.length > 0 ? ` per ${result.sources.map((s) => s.source).join(', ')}` : ''
  }`
  lines.push(
    head(
      nothing
        ? `search "${result.query}": nothing found`
        : `search "${result.query}": ${symbols} · ${result.files.length} file${result.files.length === 1 ? '' : 's'} in process`
    ),
    ''
  )
  // Nothing could be asked of a source: said first, before what krudo read itself.
  const unverifiedFirst = result.symbols.length === 0 && result.unverified.length > 0
  if (unverifiedFirst) lines.push(...unverifiedLines(result), '')
  if (result.symbols.length > 0) {
    // The hits of the table itself, told apart from a source's by their source: oxc and the tree-sitter grammars.
    const inProcess = result.symbols.some((s) => s.source === 'oxc' || s.source === 'tree-sitter')
    lines.push('  symbols:')
    const width = Math.max(...result.symbols.map((s) => s.name.length))
    for (const s of result.symbols)
      lines.push(`    ${s.name.padEnd(width)}  ${s.kind.padEnd(12)}${at(s)}  ${quiet(`(${s.source})`)}`)
    // What the tree holds that no grammar reads, said once, under what was read.
    if (inProcess && unsupported.length > 0) lines.push(quiet(`    ${unsupported.join('; ')}`))
    lines.push('')
  }
  if (result.files.length > 0) {
    lines.push('  files:')
    for (const f of result.files) lines.push(`    ${f.path}`)
    lines.push('')
  }
  lines.push(...basisLines(result, { unverifiedFirst }))
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const SOURCES = `A source is an MCP server krudo asks for what needs a type checker
(F10): designs.sources in krudo.config.ts names agentLsp (real language
servers; preferred) and codebaseMemory (an approximated graph), each with a
command krudo starts and stops, or a url krudo expects running:
  designs: { sources: { agentLsp: { command: 'agent-lsp', args: ['go:gopls'] },
                        codebaseMemory: { command: 'codebase-memory-mcp' } } }
With both, the language server wins a disagreement and the disagreement is
recorded. Without a source, callers and implementations are unverified,
never clean; a search still reads the tree's symbols itself.`

const ROOT = `The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top.`

const OPTIONS = `  --json         Print JSON instead of text
  -h, --help     Show what this command does`

const EXITS = `Exit codes:
  0  A source answered
  1  Unverified or stale, or no source knows the symbol
  2  Usage error`

// A search answers for the symbols itself when no source does, so its exits are not the other verbs'.
const SEARCH_EXITS = `Exit codes:
  0  A source answered, or the symbols were read in process
  1  Unverified: no source answered for the symbols
  2  Usage error`

const callersHelp = `krudo evidence callers: who calls a symbol, per the sources

Asks the configured sources who calls a symbol, given by name or by a dotted
path as agent-lsp takes it (Order.total). Each caller is one call site with
its file, line and column and the function that makes it; a caller in a test
file is marked. The answer carries coverage per language and the source,
revision and digest of what answered (F1, F12). No model is called.

${SOURCES}

${ROOT}

Usage:
  krudo evidence callers <symbol> [--rev <sha>] [--root <dir>] [--json]
  krudo evidence callers --help

Arguments:
  symbol   The symbol: a name, or a dotted path such as Order.total.

Options:
  --rev <sha>     The revision to ask about. Default: the head. Another
                  revision is stale for every source, which answers for the
                  working tree, and the answer is unverified.
  --root <dir>    The krudo root, as a path relative to the current directory.
                  Default: found upward from the current directory
${OPTIONS}

${EXITS}

Example:
  $ krudo evidence callers total
  callers of total: 2 call sites per agent-lsp

    target                       src/app/cart.ts:3:14

    src/app/checkout.ts:7:11   checkout
    src/app/order.ts:40:5      add

  sources: agent-lsp at 1a2b3c4 (callers total)
  coverage: ts 6 files (agent-lsp)

  next: The callers are the blast radius of total: change what it promises with them in mind.`

const implementationsHelp = `krudo evidence implementations: what implements an interface

Asks the configured sources which types implement an interface, given by name
or by a dotted path. Each is one type with its file, line and column and its
name. The answer carries coverage per language and the source, revision and
digest of what answered (F1, F12). No model is called.

${SOURCES}

${ROOT}

Usage:
  krudo evidence implementations <interface> [--root <dir>] [--json]
  krudo evidence implementations --help

Arguments:
  interface   The interface: a name, or a dotted path such as app.Store.

Options:
  --root <dir>    The krudo root, as a path relative to the current directory.
                  Default: found upward from the current directory
${OPTIONS}

${EXITS}`

const searchHelp = `krudo evidence search: symbols and files by name

Asks the configured sources for the symbols whose name matches a query, and
reads the krudo root in process for them too — the declarations oxc and the
tree-sitter grammars find — so a search finds symbols without a source. The
files whose path matches the query are read in process, by keyword and
fuzzily. A call site still needs a source. The answer carries coverage per
language and the source, revision and digest of what answered (F1, F12).
No model is called.

${SOURCES}

${ROOT}

Usage:
  krudo evidence search "<query>" [--root <dir>] [--json]
  krudo evidence search --help

Arguments:
  query   Words every path or symbol name must contain; a part of a word
          matches. At most 50 symbols and 20 files are listed.

Options:
  --root <dir>    The krudo root, as a path relative to the current directory.
                  Default: found upward from the current directory
${OPTIONS}

${SEARCH_EXITS}`

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

const usage = <R>(result: R, message: string): VerbResult<R> => ({
  exit: 2,
  result,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

/** A question with everything it needs, before any source is opened. */
interface Ready {
  readonly target: string
  readonly root: string
  /** Every file of the working tree, and the revision it is at. */
  readonly tree: ReturnType<typeof workingTree>
  /** The revision the question is about: the head, or the one `--rev` named. */
  readonly wanted: string
  readonly configured: ReadonlyArray<ConfiguredSource>
  readonly languages: ReadonlyArray<Language> | undefined
  /** Why no source can be asked, when `designs.languages` names no language of the tree; undefined when one can. */
  readonly nothingToAsk: string | undefined
}

/** Why a language allowlist leaves nothing a source could be asked about. */
const NOTHING_TO_ASK = (allowed: ReadonlyArray<Language>): string =>
  `designs.languages in ${krudoConfigFile} names ${allowed.join(', ')}, and no file under the krudo root is written in ${allowed.length > 1 ? 'any of them' : 'it'}: nothing could be asked`

/** What would verify an answer nothing could be asked for: an allowlist with a language of the tree in it. */
const ASKABLE_BY = `designs.languages in ${krudoConfigFile} naming a language a file under the krudo root is written in`

type Prepared =
  | { readonly ok: true; readonly ready: Ready }
  | { readonly ok: false; readonly message: string }
  | { readonly help: true }

/**
 * Reads the arguments of an evidence verb up to the point where a source
 * would be opened: the krudo root, the config (read once: the languages and
 * the sources), the tree and the revision. A bad argument, a config that
 * does not read, or an unknown revision is a usage error before that.
 */
const prepare = async (
  args: ReadonlyArray<string>,
  cwd: string,
  options: { readonly takesRev: boolean; readonly takesOne: string; readonly askingSources: boolean }
): Promise<Prepared> => {
  let parsed: Parsed
  try {
    parsed = parse(args, options.takesRev)
    // The one revision guard (issue 17): the same message rule lint refuses
    // with, and the same pattern evidence takes. Git is the only judge of
    // whether a revision the pattern accepts exists.
    if (parsed.rev !== undefined) throwIfNotRevision(parsed.rev)
  } catch (error) {
    return { ok: false, message: messageOf(error) }
  }
  if (parsed.help) return { help: true }
  if (parsed.positionals.length !== 1) return { ok: false, message: options.takesOne }
  const target = parsed.positionals[0]!

  const root = canonical(codeRoot(canonical(cwd), parsed.root))
  // The config is read first: one that cannot be read stops the verb before any source is started.
  const design = await designConfig(root)
  if (!design.ok) return { ok: false, message: design.message }
  const languages = languagesOf(design.config)
  if (!languages.ok) return { ok: false, message: languages.message }
  let sources = sourcesOf(design.config)
  // The 'auto' sentinel is not a source: resolve it here, so every evidence verb sees the real configured sources (issue 113).
  if (sources.ok === 'auto') sources = await resolveAutoSources(root)
  if (!sources.ok) return { ok: false, message: sources.message }

  const tree = workingTree(root)
  // A language allowlist that names no language of the tree leaves nothing a source could be asked about.
  // For callers and implementations that is the whole question: a usage error here, before any source is
  // started. A search also reads files, which have no language to scope, so it goes on and asks no source.
  const allowed = languages.languages
  const nothingToAsk =
    allowed !== undefined && !sourceFiles(tree.files).some((file) => allowed.includes(languageOf(file)!))
      ? NOTHING_TO_ASK(allowed)
      : undefined
  if (options.askingSources && nothingToAsk !== undefined) return { ok: false, message: nothingToAsk }
  const revision = parsed.rev === undefined ? tree.revision : revParse(root, parsed.rev)
  if (revision === undefined) return { ok: false, message: `unknown revision "${parsed.rev}"` }
  return {
    ok: true,
    ready: {
      target,
      root,
      tree,
      wanted: revision,
      configured: sources.sources,
      languages: languages.languages,
      nothingToAsk
    }
  }
}

/** The language of a target outside `designs.languages`, when it is one. */
const outsideAllowlist = (
  target: Located | undefined,
  languages: ReadonlyArray<Language> | undefined
): Language | undefined => {
  const language = target === undefined ? undefined : languageOf(target.path)
  return language !== undefined && languages !== undefined && !languages.includes(language) ? language : undefined
}

/** The result when a target is in a language outside `designs.languages`, as a usage answer. */
const outside = <R>(result: R, language: Language, languages: ReadonlyArray<Language>): VerbResult<R> =>
  usage(result, `${language} is outside designs.languages in ${krudoConfigFile} (${languages.join(', ')})`)

// ---------------------------------------------------------------------------
// The verbs and the commands
// ---------------------------------------------------------------------------

/** `krudo evidence callers <symbol>` (F1–F3, F10, F12, F13). It prints nothing (P4) and writes nothing. */
export const evidenceCallersVerb: Verb<CallersResult> = {
  name: 'evidence_callers',
  run: async (args, cwd) => {
    const prepared = await prepare(args, cwd, {
      takesRev: true,
      takesOne: 'evidence callers takes one symbol',
      askingSources: true
    })
    if ('help' in prepared) return { exit: 0, result: emptyCallers, text: callersHelp, diagnostics: [] }
    if (!prepared.ok) return usage(emptyCallers, prepared.message)
    const { target, root, tree, wanted, configured, languages } = prepared.ready
    const evidence = await ask<CallerRow>({
      root,
      files: tree.files,
      revision: tree.revision,
      wanted,
      configured,
      languages,
      question: 'callers',
      target
    })
    const language = outsideAllowlist(evidence.target, languages)
    if (language !== undefined) return outside(emptyCallers, language, languages!)
    const result: CallersResult = {
      symbol: target,
      found: evidence.found,
      target: evidence.target,
      callers: evidence.rows,
      disagreements: evidence.disagreements,
      failed: evidence.failed,
      unverified: evidence.unverified,
      coverage: evidence.coverage,
      sources: evidence.sources,
      ...(evidence.staleness !== undefined ? { staleness: evidence.staleness } : {}),
      next: nextOf(evidence, 'evidence callers', target),
      report: ''
    }
    const exit = evidence.unverified.length > 0 || !evidence.found ? 1 : 0
    return { exit, result, text: callersText(result), diagnostics: [] }
  }
}

/** `krudo evidence implementations <interface>` (F1, F10, F12, F13). It prints nothing (P4) and writes nothing. */
export const evidenceImplementationsVerb: Verb<ImplementationsResult> = {
  name: 'evidence_implementations',
  run: async (args, cwd) => {
    const prepared = await prepare(args, cwd, {
      takesRev: false,
      takesOne: 'evidence implementations takes one interface',
      askingSources: true
    })
    if ('help' in prepared) return { exit: 0, result: emptyImplementations, text: implementationsHelp, diagnostics: [] }
    if (!prepared.ok) return usage(emptyImplementations, prepared.message)
    const { target, root, tree, wanted, configured, languages } = prepared.ready
    const evidence = await ask<WithSource<Implementation>>({
      root,
      files: tree.files,
      revision: tree.revision,
      wanted,
      configured,
      languages,
      question: 'implementations',
      target
    })
    const language = outsideAllowlist(evidence.target, languages)
    if (language !== undefined) return outside(emptyImplementations, language, languages!)
    const result: ImplementationsResult = {
      interface: target,
      found: evidence.found,
      target: evidence.target,
      implementations: evidence.rows,
      disagreements: evidence.disagreements,
      failed: evidence.failed,
      unverified: evidence.unverified,
      coverage: evidence.coverage,
      sources: evidence.sources,
      ...(evidence.staleness !== undefined ? { staleness: evidence.staleness } : {}),
      next:
        evidence.unverified[0] === undefined && evidence.found
          ? `Change the interface with every implementation in mind, or krudo evidence search "${target}" finds where else it is named.`
          : nextOf(evidence, 'evidence implementations', target),
      report: ''
    }
    const exit = evidence.unverified.length > 0 || !evidence.found ? 1 : 0
    return { exit, result, text: implementationsText(result), diagnostics: [] }
  }
}

/** At most this many files a search lists; symbols share the cap in symbols.ts. */
const FILES_SHOWN = 20

/**
 * The files of the tree whose path matches a query, by keyword and fuzzily.
 * Several words must all be in a path; a part of a word matches.
 */
export const fileHits = (files: ReadonlyArray<string>, query: string): ReadonlyArray<FileHit> => {
  const index = new MiniSearch({ fields: ['path'], idField: 'path' })
  index.addAll(files.map((path) => ({ path })))
  return index
    .search(query, { prefix: true, fuzzy: 0.2, combineWith: 'AND' })
    .slice(0, FILES_SHOWN)
    .map((hit) => ({ path: hit.id, score: hit.score }))
}

/** Why files of the tree are read for no symbols, once per file type the tree holds. */
const unsupportedOf = (files: ReadonlyArray<string>): ReadonlyArray<string> => {
  const why = new Set<string>()
  for (const file of files) {
    // syntax.ts holds the one ends-with test, so the table and this note cannot disagree.
    const note = unsupportedNoteOf(file)
    if (note !== undefined) why.add(note)
  }
  return [...why]
}

/** `krudo evidence search "<query>"` (F1, F10, F12, F13). It prints nothing (P4) and writes nothing. */
export const evidenceSearchVerb: Verb<SearchResult> = {
  name: 'evidence_search',
  run: async (args, cwd) => {
    const prepared = await prepare(args, cwd, {
      takesRev: false,
      takesOne: 'evidence search takes one query',
      askingSources: false
    })
    if ('help' in prepared) return { exit: 0, result: emptySearch, text: searchHelp, diagnostics: [] }
    if (!prepared.ok) return usage(emptySearch, prepared.message)
    const { target, root, tree, wanted, configured, languages, nothingToAsk } = prepared.ready
    // The table is built once per invocation, whatever the sources answer: the tree is on disk,
    // and its declarations are readable even when no source is configured to ask about them.
    const table = await buildSymbolTable(root, tree.files)
    const inProcess = table.lookup(target)
    // No file of the tree is in a language designs.languages names: a source could not be asked about any of
    // it, so none is started and the symbols are unverified. The files are still read.
    const evidence: Evidence<WithSource<SymbolHit>> = nothingToAsk
      ? {
          rows: [],
          found: false,
          target: undefined,
          unverified: [{ reason: nothingToAsk, verifiedBy: ASKABLE_BY }],
          disagreements: [],
          failed: [],
          coverage: [],
          sources: []
        }
      : await ask<WithSource<SymbolHit>>({
          root,
          files: tree.files,
          revision: tree.revision,
          wanted,
          configured,
          languages,
          question: 'search',
          target
        })
    const files = fileHits(tree.files, target)
    // The sources' rows come first; the table adds only the (name, path, line) they do not already name.
    const covered = new Set(evidence.rows.map((row) => `${row.name} ${row.path} ${row.line}`))
    const extra = inProcess.filter((hit) => !covered.has(`${hit.name} ${hit.path} ${hit.line}`))
    const symbols = [...evidence.rows, ...extra].slice(0, SYMBOLS_SHOWN)
    // The sources gave nothing — no source is configured, or none could be asked — and the table did:
    // the search is answered in process, so the unverified marker is dropped for the symbols and next
    // says a call site still needs a source.
    const unverified = evidence.unverified[0]
    const answeredInProcess =
      evidence.unverified.length > 0 &&
      symbols.length > 0 &&
      evidence.unverified.every((u) => u.reason === NO_SOURCE_REASON || u.reason === nothingToAsk)
    const next = answeredInProcess
      ? `Symbols read in process: krudo read them itself. A call site still needs a source — ${SOURCE_CONFIG}.`
      : nothingToAsk !== undefined
        ? `Set designs.languages in ${krudoConfigFile} to a language of this repository, then run krudo evidence search ${target} again.`
        : unverified !== undefined
          ? nextOf({ ...evidence, unverified: [unverified] }, 'evidence search', target)
          : symbols.length > 0
            ? `krudo evidence callers ${symbols[0]!.name} gives who calls a symbol.`
            : files.length > 0
              ? `krudo evidence imports ${files[0]!.path} gives what a file imports.`
              : `Try a shorter word, or a part of a name: krudo evidence search "<query>".`
    const result: SearchResult = {
      query: target,
      found: evidence.found || symbols.length > 0 || files.length > 0,
      target: undefined,
      symbols,
      files,
      // A search keeps every source's symbols: there is nothing to disagree about.
      disagreements: [],
      failed: evidence.failed,
      unverified: answeredInProcess ? [] : evidence.unverified,
      coverage: evidence.coverage,
      sources: evidence.sources,
      ...(evidence.staleness !== undefined ? { staleness: evidence.staleness } : {}),
      next,
      report: ''
    }
    const exit = result.unverified.length > 0 ? 1 : 0
    return { exit, result, text: searchByText(result, unsupportedOf(tree.files)), diagnostics: [] }
  }
}

/** A command over an evidence verb: prints what the verb gives, and the help too on a usage error. */
const commandOf = <R>(name: string, summary: string, help: string, verb: Verb<R>): Command => ({
  name,
  summary,
  help,
  main: async (args, cwd) => {
    try {
      return emit(await verb.run(args, cwd), args.includes('--json'))
    } catch (error) {
      if (error instanceof UsageError) {
        err(`krudo: ${error.message}\n\n${help}`)
        return 2
      }
      err(`krudo: ${messageOf(error)}`)
      return 1
    }
  }
})

/** The `krudo evidence callers` command. */
export const evidenceCallers: Command = commandOf(
  'evidence callers',
  'Who calls a symbol, per the sources; unverified without one',
  callersHelp,
  evidenceCallersVerb
)

/** The `krudo evidence implementations` command. */
export const evidenceImplementations: Command = commandOf(
  'evidence implementations',
  'What implements an interface, per the sources; unverified without one',
  implementationsHelp,
  evidenceImplementationsVerb
)

/** The `krudo evidence search` command. */
export const evidenceSearch: Command = commandOf(
  'evidence search',
  'Symbols and files by name: the sources for symbols, the krudo root for files',
  searchHelp,
  evidenceSearchVerb
)
