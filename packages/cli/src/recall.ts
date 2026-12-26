import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { type Command, err, messageOf, runEffect, UsageError } from './command.js'
import type { Source } from './codefacts.js'
import type { UnverifiedEvidence } from './evidencefacts.js'
import { headSha } from './gitrev.js'
import {
  type RecallDocument,
  type RecallKind,
  artifactDocuments,
  changeDocuments,
  designDocuments,
  memoryDocuments,
  recallKinds,
  searchDocuments,
  type Scored
} from './recallindex.js'
import { memoryFilePath } from './repoid.js'
import { head, quiet } from './style.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { relativeTo, resolveWorkspace, type Workspace } from './workspace.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One thing found, and how well it matched. */
export interface RecallHit {
  readonly kind: RecallKind
  readonly title: string
  readonly text: string
  /** Where it is: relative to the krudo root, or the path of the memory file. */
  readonly path: string
  /** When, as the artifact records it. */
  readonly at: string | undefined
  /** The features of the brief it belongs to. */
  readonly tags: ReadonlyArray<string>
  /** How well it matched; higher is better. */
  readonly score: number
}

/** How many documents of each kind were searched. */
export interface RecallCoverage {
  readonly kind: RecallKind
  readonly documents: number
}

/** The result of `krudo recall search "<query>"`, identical on every door (P1). */
export interface RecallResult {
  readonly query: string
  /** The feature the search was kept to; undefined when it was not. */
  readonly tag: string | undefined
  readonly hits: ReadonlyArray<RecallHit>
  readonly coverage: ReadonlyArray<RecallCoverage>
  readonly unverified: ReadonlyArray<UnverifiedEvidence>
  /** What was searched: the artifacts, and the memory file when there is one (F12). */
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  /** The verb writes nothing, so there is no report. */
  readonly report: ''
}

const FOUND = 'Read what a hit names, or narrow the query: krudo recall search "<query>" --tag <feature>.'
const NOTHING = 'Give words to search for: krudo recall search "<query>".'

/**
 * What to do when nothing was found. Every word of a query must be in a
 * document, so a query of several words finds less than one of them: the next
 * step names the first of its words that finds something alone, when one does.
 */
const nothingFor = (query: string, wordsThatFindAlone: ReadonlyArray<string>): string => {
  const words = query.split(/\s+/).filter((word) => word !== '')
  const word = wordsThatFindAlone[0]
  if (words.length === 1)
    return 'No document holds that word. Try another word a decision would use, a feature name with --tag, or the id of a design or a change.'
  return word === undefined
    ? 'No document holds every word of the query, and no word of it finds anything alone. Try another word a decision would use, or the id of a design or change.'
    : `No document holds every word of the query. Search fewer words, or one: krudo recall search "${word}". For the decisions of one design or change, search its id.`
}

const empty: RecallResult = {
  query: '',
  tag: undefined,
  hits: [],
  coverage: [],
  unverified: [],
  sources: [],
  next: NOTHING,
  report: ''
}

// ---------------------------------------------------------------------------
// The memory of every package
// ---------------------------------------------------------------------------

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The record of what was searched: what, asked what, at which revision, from which digest (F1). */
const recordOf = (
  source: 'artifacts' | 'memory',
  query: string,
  revision: string,
  documents: ReadonlyArray<RecallDocument>
): Source => ({
  source,
  query,
  revision,
  digest: sha256(
    documents
      .map((d) => `${d.kind}\n${d.title}\n${d.text}\n${d.path}\n${d.at ?? ''}`)
      .sort()
      .join('\n\n')
  )
})

/** The krudo root of a call: `--root`, else found upward. A usage error when there is none. */
const workspaceOf = async (cwd: string, root: string | undefined): Promise<Workspace | UsageError> => {
  try {
    return await runEffect(resolveWorkspace({ start: cwd, root }))
  } catch (error) {
    return new UsageError({ message: messageOf(error) })
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const short = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

/** The text of `krudo recall search`: each hit with its kind, its title, a line of it and where it is; then coverage, the sources and next. */
export const textOf = (result: RecallResult): string => {
  const lines: Array<string> = [
    head(
      result.hits.length === 0
        ? `recall "${result.query}": nothing found`
        : `recall "${result.query}": ${result.hits.length} hit${result.hits.length === 1 ? '' : 's'}`
    ),
    ''
  ]
  const width = Math.max(...recallKinds.map((kind) => kind.length))
  for (const hit of result.hits) {
    const text = hit.text.length > 160 ? `${hit.text.slice(0, 157)}…` : hit.text
    lines.push(`  ${hit.kind.padEnd(width)}  ${hit.title}`, `    ${text}`)
    lines.push(quiet(`    ${hit.path}${hit.at === undefined ? '' : ` · ${hit.at}`}`))
    lines.push('')
  }
  const unverified = result.unverified[0]
  if (unverified !== undefined)
    lines.push(`unverified: ${unverified.reason} — verified by ${unverified.verifiedBy}`, '')
  lines.push(
    `${quiet('coverage:')} ${result.coverage.map((c) => `${c.kind} ${c.documents} document${c.documents === 1 ? '' : 's'}`).join(' · ') || 'nothing to search'}`
  )
  lines.push(
    quiet(`sources: ${result.sources.map((s) => `${s.source} at ${short(s.revision)}`).join(' · ') || 'none'}`)
  )
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Arguments and help
// ---------------------------------------------------------------------------

/** What the arguments of `krudo recall search` say. */
interface Parsed {
  readonly root: string | undefined
  readonly tag: string | undefined
  readonly positionals: ReadonlyArray<string>
  readonly help: boolean
}

/** Parses the arguments of `krudo recall search`. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        tag: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    })
    return { root: values.root, tag: values.tag, positionals, help: values.help ?? false }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

const recallHelp = `krudo recall search: what was decided before, and why

Searches the memory of record (F8): every brief's decisions (a gap the user
passed over, with the reason; a gap agreed; a rule narrowed) and findings,
every design's decisions and open gate findings under krudo/designs/, every
change's decisions, open items and review findings under krudo/changes/, the

report cards beside the briefs, and the lessons, findings and report cards
the memory server wrote to this repository's memory.jsonl. A decision is
found by its reason and by what it was about: the item, the target or the goal
it names. Every word of the query must be in a document, as a whole word, the
start of one, or a near miss, so search for a few of the words a decision would
use. A design's or a change's id is itself a query: it lists that record's
decisions and open findings. --tag keeps the search to one feature's briefs.
Each hit names its kind, where it is and when. No model is called, and nothing
is written: the memory file is read as a file, not through its server.

The krudo root is --root, else the nearest directory upward that uses krudo,
else the one package of the workspace that uses krudo, else the repository
root; every package's krudo/briefs is read.

Usage:
  krudo recall search "<query>" [--tag <feature>] [--root <dir>] [--json]
  krudo recall search --help

Arguments:
  query     Words every hit must contain.

Options:
  --tag <feature>   Keep the search to the briefs of one feature, as a
                    requirement's placement names it.
  --root <dir>      The krudo root, as a path relative to the current directory.
                    Default: found upward from the current directory
  --json            Print JSON instead of text
  -h, --help        Show what this command does

Exit codes:
  0  Searched, whether or not anything was found
  1  The memory file could not be read; the briefs were still searched
  2  Usage error

Example:
  $ krudo recall search "stock limit"
  recall "stock limit": 1 hit

    decision      brief b_a1b2c3d4e5f6: gap 1 passed over
      "A shopper cannot add more than the stock allows" (limit-reached) in feature "Shopping cart" was passed over: the limit belongs to inventory
      krudo/briefs/b_a1b2c3d4e5f6.json

  coverage: decision 12 documents · finding 4 documents · report-card 3 documents · lesson 2 documents
  sources: artifacts at 1a2b3c4 · memory at none

  next: Read what a hit names, or narrow the query: krudo recall search "stock limit" --tag <feature>.`

const usage = (message: string): VerbResult<RecallResult> => ({
  exit: 2,
  result: empty,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

// ---------------------------------------------------------------------------
// The verb and the command
// ---------------------------------------------------------------------------

/**
 * `krudo recall search "<query>"` (F8): the artifacts are the memory. It
 * prints nothing (P4), writes nothing, and calls no model.
 */
export const recallSearchVerb: Verb<RecallResult> = {
  name: 'recall_search',
  run: async (args, cwd) => {
    let parsed: Parsed
    try {
      parsed = parse(args)
    } catch (e) {
      return usage(messageOf(e))
    }
    if (parsed.help) return { exit: 0, result: empty, text: recallHelp, diagnostics: [] }
    if (parsed.positionals.length !== 1) return usage('recall search takes one query')
    const query = parsed.positionals[0]!
    if (query.trim() === '') return usage('recall search takes words to search for')
    if (parsed.tag !== undefined && parsed.tag.trim() === '') return usage('--tag takes a feature')

    const workspace = await workspaceOf(cwd, parsed.root)
    if (workspace instanceof UsageError) return usage(workspace.message)
    const { root } = workspace
    const ofRoot = (path: string): string => relativeTo(root, path)
    // Every package's briefs, and the root's own when it is not a package.
    const packages = [...new Set([...workspace.packages.map((pkg) => pkg.path), root])]
    const artifacts = [
      ...packages.flatMap((pkg) => artifactDocuments(pkg, ofRoot)),
      ...designDocuments(root, ofRoot),
      ...changeDocuments(root, ofRoot)
    ]

    // The memory file is read as a file: no server is started (decision 38).
    const memoryFile = await runEffect(memoryFilePath(root))
    let memory: ReadonlyArray<RecallDocument> = []
    const unverified: Array<UnverifiedEvidence> = []
    try {
      memory = memoryDocuments(memoryFile)?.documents ?? []
    } catch {
      unverified.push({
        reason: `the memory file ${memoryFile} could not be read`,
        verifiedBy: `a readable ${memoryFile}`
      })
    }

    const documents = [...artifacts, ...memory]
    const hits = searchDocuments(documents, query, parsed.tag).map((found: Scored): RecallHit => {
      const { kind, title, text, path, at, tags } = found.document
      return { kind, title, text, path, at, tags, score: found.score }
    })
    const result: RecallResult = {
      query,
      tag: parsed.tag,
      hits,
      coverage: recallKinds
        .map((kind) => ({ kind, documents: documents.filter((d) => d.kind === kind).length }))
        // A kind with nothing to search is left out, as four zeros would say nothing.
        .filter((c) => c.documents > 0),
      unverified,
      // Nothing to search says so with nothing, not with a record of no documents.
      sources:
        documents.length === 0
          ? []
          : [
              recordOf('artifacts', query, headSha(root) ?? 'none', artifacts),
              ...(memory.length > 0 ? [recordOf('memory', query, 'none', memory)] : [])
            ],
      next:
        hits.length > 0
          ? FOUND.replace('<query>', query)
          : nothingFor(
              query,
              query
                .split(/\s+/)
                .filter((word) => word !== '' && searchDocuments(documents, word, parsed.tag).length > 0)
            ),
      report: ''
    }
    return { exit: unverified.length > 0 ? 1 : 0, result, text: textOf(result), diagnostics: [] }
  }
}

/** The `krudo recall search` command. */
export const recallSearch: Command = {
  name: 'recall search',
  summary: 'What was decided before, and why: decisions, findings, report cards and lessons; no model',
  help: recallHelp,
  main: async (args, cwd) => {
    try {
      return emit(await recallSearchVerb.run(args, cwd), args.includes('--json'))
    } catch (error) {
      if (error instanceof UsageError) {
        err(`krudo: ${error.message}\n\n${recallHelp}`)
        return 2
      }
      err(`krudo: ${messageOf(error)}`)
      return 1
    }
  }
}
