import { createHash } from 'node:crypto'
import type { Source } from './codefacts.js'
import { isTestFile } from './rulelint.js'
import {
  agentLspAdapter,
  codebaseMemoryAdapter,
  type Answer,
  type Located,
  type SourceAdapter,
  type StaleFile
} from './sourceadapters.js'
import { canonical } from './gitrev.js'
import {
  type ConfiguredSource,
  languagesServed,
  openSource,
  pointAt,
  sourceFor,
  sourceNames,
  type SourcedLink,
  type SourceLink,
  type SourceName
} from './sources.js'
import { type Language, languageOf, languages, sourceFiles } from './syntax.js'

// ---------------------------------------------------------------------------
// The question every gate and verb asks the sources (F1, F2, F3, F10, F12, F13)
// ---------------------------------------------------------------------------

/** The questions a source can answer. */
export type Question = 'callers' | 'implementations' | 'search'

/** A check that could not run: why, and what would have verified it (F12). */
export interface UnverifiedEvidence {
  readonly reason: string
  readonly verifiedBy: string
}

/** What could be asked, per language of the tree: its files, and the sources that serve it (decision 36). */
export interface SourceCoverage {
  readonly language: Language
  readonly files: number
  readonly sources: ReadonlyArray<SourceName>
}

/** A source that did not decide: it failed, was out of date, or found nothing. */
export interface FailedSource {
  readonly source: SourceName
  readonly reason: string
}

/** A source that answered without proving its answer is current: which one, and why (issue 25). */
export interface StaleSource {
  readonly source: SourceName
  readonly stale: boolean
  readonly reason?: string
}

/** Two sources answering differently: what each said beyond the other (F3). */
export interface Disagreement {
  /** The source whose rows are the answer. */
  readonly here: SourceName
  /** The source it disagreed with. */
  readonly other: SourceName
  readonly onlyHere: ReadonlyArray<string>
  readonly onlyThere: ReadonlyArray<string>
}

/** Any row a source gives: a place and a name, which is what makes two rows the same fact. */
export interface Row {
  readonly path: string
  readonly name: string
}

/** A row as the evidence verbs give it: the source's row, marked with its source; a caller also says whether a test makes it. */
export type EvidenceRow = Row & Record<string, unknown> & { readonly source: SourceName }

/** What asking the sources gave, before a verb shapes it. */
export interface Evidence<T> {
  readonly rows: ReadonlyArray<T>
  /** Whether a source knows the symbol the question named; for a search, whether anything was found. */
  readonly found: boolean
  /** Where the symbol is. */
  readonly target: Located | undefined
  readonly unverified: ReadonlyArray<UnverifiedEvidence>
  readonly disagreements: ReadonlyArray<Disagreement>
  readonly failed: ReadonlyArray<FailedSource>
  readonly coverage: ReadonlyArray<SourceCoverage>
  /** Every source that answered: what, asked what, for which revision, from which digest (F1). */
  readonly sources: ReadonlyArray<Source>
  /**
   * Every source that could not confirm its answer is current, and why; present only when there is
   * one (issue 25). A source that confirmed freshness — or was opened for this question — leaves it out.
   */
  readonly staleness?: ReadonlyArray<StaleSource>
}

/** A source as it is asked: its adapter, the languages it serves, and how to stop it. */
export interface Opened {
  readonly name: SourceName
  readonly adapter: SourceAdapter
  /** The languages it serves; undefined when it could not say, and then every language of the tree. */
  readonly serves: ReadonlyArray<Language> | undefined
  /**
   * Why the source could not confirm what it read is current (issue 25). Undefined when it could:
   * the source was opened for this question, or it confirmed freshness itself.
   */
  readonly freshness?: { readonly stale: boolean; readonly reason?: string }
  readonly close: () => Promise<void>
}

/** Opens a configured source for a question. Rejects when the source cannot be reached. */
export type Opener = (configured: ConfiguredSource, root: string) => Promise<Opened>

/** The session id when krudo serves a session's verbs, else undefined: what `sourceFor` keys a connection on. Unset falls back to the canonical root, so two sessions in one process never share a cache. */
const sessionIdOf = (root: string): string | undefined =>
  process.env['KRUDO_SESSION'] === '1' ? process.env['KRUDO_SESSION_ID'] || canonical(root) : undefined

/** The adapter of one link, as the configured kind reads its answers. */
const adapterOf = (configured: ConfiguredSource, root: string, link: SourceLink): SourceAdapter =>
  configured.kind === 'agentLsp'
    ? agentLspAdapter(link, root, configured.source.url === undefined)
    : codebaseMemoryAdapter(link, root)

/**
 * What the source could confirm about freshness (issue 25): undefined when it confirmed it.
 * agent-lsp has no revision or index protocol, so an answer through a connection an earlier
 * question opened cannot prove it is current; a fresh open was pointed at the root just now, and
 * the graph indexes again when its checkout moved.
 */
const freshnessOf = (
  configured: ConfiguredSource,
  sourced: SourcedLink
): { readonly stale: boolean; readonly reason?: string } | undefined =>
  sourced.reused && configured.kind === 'agentLsp'
    ? {
        stale: true,
        reason:
          'the answer came through a connection an earlier question opened, and agent-lsp has no revision protocol to confirm it is current'
      }
    : undefined

/** The Opened one SourcedLink stands for: the seam `sourceFor` slots into. */
const openedOf = (configured: ConfiguredSource, root: string, sourced: SourcedLink): Opened => {
  const freshness = freshnessOf(configured, sourced)
  return {
    name: sourced.link.name,
    adapter: adapterOf(configured, root, sourced.link),
    serves: sourced.serves,
    ...(freshness !== undefined ? { freshness } : {}),
    // sourceFor owns the real lifecycle now, so a session-owned connection is never closed by the
    // ask loop; the injected-opener path still closes through the ask finally.
    close: () => Promise.resolve()
  }
}

/**
 * The real opener (decision 32). Inside a session the question's connection comes from
 * `sourceFor`, which keeps it for the life of the session and retries a question the source died
 * under — so the Opened hands back a close that does nothing, and the session host stops the
 * source. Outside one, the source is started or reached, pointed at the krudo root, and asked what
 * languages it serves; what it started is stopped by `close`.
 */
export const openConfigured: Opener = async (configured, root) => {
  const sessionId = sessionIdOf(root)
  if (sessionId === undefined) {
    const link = await openSource(configured, root)
    try {
      await pointAt(configured, link, root)
      const serves = await languagesServed(configured, link, root)
      return {
        name: link.name,
        adapter: adapterOf(configured, root, link),
        serves,
        close: link.close
      }
    } catch (error) {
      await link.close()
      throw error
    }
  }
  return sourceFor(sessionId, configured, root, async (sourced) => openedOf(configured, root, sourced))
}

/** The staleness of one Opened that could not confirm its answer is current; empty when it could (issue 25). */
const staleOf = (opened: Opened): ReadonlyArray<StaleSource> =>
  opened.freshness !== undefined && opened.freshness.stale
    ? [
        {
          source: opened.name,
          stale: true,
          ...(opened.freshness.reason !== undefined ? { reason: opened.freshness.reason } : {})
        }
      ]
    : []

/** What a question is asked against. */
export interface AskOptions {
  /** The krudo root, absolute. */
  readonly root: string
  /** Every file of the tree, for the coverage. */
  readonly files: ReadonlyArray<string>
  /** The revision the sources answer for: HEAD, or `none`. */
  readonly revision: string
  /** The revision the question is about; another one is stale for every source (decision 31). */
  readonly wanted: string
  readonly configured: ReadonlyArray<ConfiguredSource>
  /** `designs.languages`; undefined: every language. */
  readonly languages: ReadonlyArray<Language> | undefined
  readonly question: Question
  /** The symbol, or the query of a search. */
  readonly target: string
  /** Default: `sourceFor` — the session's connection where there is one, else a source opened per question. */
  readonly open?: Opener | undefined
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

const short = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

/** Why nothing could be asked: no source is named in the config. The verbs match on it, so it is one constant. */
export const NO_SOURCE_REASON = 'no source is configured'

const NO_SOURCE: UnverifiedEvidence = {
  reason: NO_SOURCE_REASON,
  verifiedBy:
    'add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.'
}

/** `path:name`: what makes two rows the same fact, whatever line each source gave it. */
const keyOf = (row: Row): string => `${row.path}:${row.name}`

/** A source's rows without krudo's own marks, so two sources that said the same thing have the same digest. */
const bare = (rows: ReadonlyArray<Row & Partial<{ source: SourceName; test: boolean }>>): ReadonlyArray<Row> =>
  [...rows]
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
    .map(({ source: _source, test: _test, ...row }) => row as Row)

/** The record of a source: what it answered, asked what, for which revision, and the digest of its rows (F1). */
const recordOf = (
  name: SourceName,
  question: Question,
  target: string,
  revision: string,
  rows: ReadonlyArray<Row>
): Source => ({
  source: name,
  query: `${question} ${target}`,
  revision,
  digest: sha256(JSON.stringify(bare(rows)))
})

/** What one source came to for one question. */
type Outcome<T extends Row = Row> =
  | {
      readonly kind: 'decided'
      readonly name: SourceName
      readonly rows: ReadonlyArray<T>
      readonly target: Located | undefined
    }
  | { readonly kind: 'failed'; readonly name: SourceName; readonly reason: string }
  | { readonly kind: 'stale'; readonly name: SourceName; readonly files: ReadonlyArray<StaleFile> }
  | { readonly kind: 'not found'; readonly name: SourceName }

/**
 * Asks every configured source one question (F13): the one code path the
 * gates and the `evidence` verbs share.
 *
 * Nothing is opened when no source is configured or when the question is
 * about another revision than the head: both are `unverified` before any
 * process is started. Every source that opens is closed before this returns
 * — outside a session by the question itself, inside one by the session host
 * when the session ends.
 *
 * For `callers` and `implementations` the language server's rows are the
 * answer when two sources disagree, and the disagreement is recorded (F3). A
 * source that failed, is out of date or found nothing does not decide. For
 * `search` every answering source's symbols are kept, each with its source.
 * An answer through a source that could not confirm it is current marks the
 * evidence's `staleness` (issue 25).
 */
export const ask = async <T extends Row>(options: AskOptions): Promise<Evidence<T>> => {
  const { root, revision, wanted, configured, question, target } = options
  if (target === '') throw new Error('a question names a symbol or a query')

  // Per language, in the order every coverage line lists them.
  const counts = languages.map((language) => ({
    language,
    files: sourceFiles(options.files).filter(
      (file) =>
        languageOf(file) === language && (options.languages === undefined || options.languages.includes(language))
    ).length
  }))
  const coverageOf = (opened: ReadonlyArray<Opened>): ReadonlyArray<SourceCoverage> =>
    counts
      .filter((c) => c.files > 0)
      .map(({ language, files }) => ({
        language,
        files,
        // Once each: a question retried on a re-opened connection opened its source twice.
        sources: [
          ...new Set(opened.filter((o) => o.serves === undefined || o.serves.includes(language)).map((o) => o.name))
        ]
      }))
  const answerOf = (
    rows: ReadonlyArray<T>,
    found: boolean,
    target: Located | undefined,
    rest: Partial<Evidence<T>>
  ): Evidence<T> => ({
    rows,
    found,
    target,
    unverified: [],
    disagreements: [],
    failed: [],
    coverage: coverageOf([]),
    sources: [],
    ...rest
  })

  // The earliest rejections: nothing is started for them.
  if (configured.length === 0)
    return answerOf([], false, undefined, { unverified: [NO_SOURCE], coverage: coverageOf([]) })
  if (wanted !== revision) {
    return answerOf([], false, undefined, {
      unverified: [
        {
          reason: `stale: the sources answer for the working tree at ${short(revision)}, not for ${short(wanted)}`,
          verifiedBy: `krudo evidence callers <symbol> at ${short(revision)}, the head, or a worktree checked out at ${short(wanted)}`
        }
      ],
      coverage: coverageOf([])
    })
  }

  const opened: Array<Opened> = []
  const outcomes: Array<Outcome<T>> = []
  /** Every source that answered without proving its answer is current (issue 25). */
  const staleness: Array<StaleSource> = []

  /** A source's rows, marked with their source; a caller also says whether a test makes it. */
  const mark = (name: SourceName, row: T): T => {
    const marked = { ...row, source: name }
    return (question === 'callers' ? { ...marked, test: isTestFile(row.path) } : marked) as T
  }

  /** Records one source's answer as an outcome. */
  const pushOutcome = (source: Opened, answer: Answer<T>): void => {
    if (!answer.ok) outcomes.push({ kind: 'failed', name: source.name, reason: answer.reason })
    else if (answer.stale.length > 0) outcomes.push({ kind: 'stale', name: source.name, files: answer.stale })
    else if (!answer.found) outcomes.push({ kind: 'not found', name: source.name })
    else {
      outcomes.push({
        kind: 'decided',
        name: source.name,
        rows: answer.rows.map((row) => mark(source.name, row)),
        target: answer.target
      })
    }
  }

  if (options.open === undefined) {
    // The default path, per configured source, through `sourceFor`: it opens the source — or reuses
    // the session's connection — and retries the question once on a fresh connection when the source
    // died under it. The Opened's close is a no-op: `sourceFor` owns the lifecycle here.
    const sessionId = sessionIdOf(root)
    for (const source of configured) {
      try {
        await sourceFor(sessionId, source, root, async (sourced) => {
          const one = openedOf(source, root, sourced)
          opened.push(one)
          // A rejection comes through: `sourceFor` re-opens once and retries the question.
          pushOutcome(one, (await one.adapter[question](target)) as Answer<T>)
          staleness.push(...staleOf(one))
        })
      } catch (error) {
        outcomes.push({
          kind: 'failed',
          name: sourceNames[source.kind],
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
  } else {
    for (const source of configured) {
      try {
        opened.push(await options.open(source, root))
      } catch (error) {
        outcomes.push({
          kind: 'failed',
          name: sourceNames[source.kind],
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
    try {
      for (const source of opened) {
        // The adapter's three questions answer with three row types; the one asked here answers with T.
        const answer = (await source.adapter[question](target).catch((error: unknown) => ({
          ok: false as const,
          reason: error instanceof Error ? error.message : String(error)
        }))) as Answer<T>
        pushOutcome(source, answer)
        staleness.push(...staleOf(source))
      }
    } finally {
      for (const source of opened) await source.close()
    }
  }

  const failed: ReadonlyArray<FailedSource> = outcomes.flatMap((outcome): ReadonlyArray<FailedSource> => {
    switch (outcome.kind) {
      case 'failed':
        return [{ source: outcome.name, reason: outcome.reason }]
      case 'stale':
        return outcome.files.map((file) => ({
          source: outcome.name,
          reason: `stale: ${file.path} is ${file.freshness} in its index`
        }))
      case 'not found':
        return [{ source: outcome.name, reason: `found no symbol named ${target}` }]
      default:
        return []
    }
  })
  const decided = outcomes.filter(
    (outcome): outcome is Extract<Outcome<T>, { kind: 'decided' }> => outcome.kind === 'decided'
  )
  // A source that answered "none here" is on the record too: a gate may rest on that.
  const sources = outcomes
    .filter((outcome) => outcome.kind === 'decided' || outcome.kind === 'not found')
    .map((outcome) =>
      recordOf(outcome.name, question, target, revision, outcome.kind === 'decided' ? outcome.rows : [])
    )

  let rows: ReadonlyArray<T> = []
  let found = false
  let target_: Located | undefined
  const disagreements: Array<Disagreement> = []
  if (question === 'search') {
    // A search keeps every source's symbols; the first source to have one is the one it is marked with.
    const seen = new Map<string, T>()
    for (const d of decided) for (const row of d.rows) if (!seen.has(keyOf(row))) seen.set(keyOf(row), row)
    rows = [...seen.values()]
    found = rows.length > 0
  } else if (decided.length > 0) {
    // The table's order is the precedence: the first that decided answers, and the others are compared with it.
    const winner = decided[0]!
    const others = decided.slice(1)
    rows = winner.rows
    found = true
    target_ = winner.target
    for (const other of others) {
      const here = new Set(winner.rows.map(keyOf))
      const there = new Set(other.rows.map(keyOf))
      // Each fact once: a caller with several call sites is one thing the other source lacks.
      const onlyHere = [...new Set(winner.rows.filter((row) => !there.has(keyOf(row))).map(keyOf))]
      const onlyThere = [...new Set(other.rows.filter((row) => !here.has(keyOf(row))).map(keyOf))]
      if (onlyHere.length > 0 || onlyThere.length > 0)
        disagreements.push({ here: winner.name, other: other.name, onlyHere, onlyThere })
    }
  }

  const unverified: Array<UnverifiedEvidence> = []
  if (decided.length === 0) {
    const unserved = coverageOf(opened)
      .filter((c) => c.sources.length === 0)
      .map((c) => c.language)
    const stale = outcomes.filter(
      (outcome): outcome is Extract<Outcome<T>, { kind: 'stale' }> => outcome.kind === 'stale'
    )
    if (outcomes.every((outcome) => outcome.kind === 'not found')) {
      // Every source looked and found nothing. Nobody looked where a language no source serves: absent would be too strong a word.
      if (unserved.length > 0) {
        unverified.push({
          reason: `no source serves ${unserved.join(', ')}: a symbol there would not be found`,
          verifiedBy: `a source for ${unserved.join(', ')} in designs.sources in krudo.config.ts`
        })
      }
    } else if (stale.length > 0) {
      unverified.push({
        reason: stale
          .flatMap((s) => s.files.map((file) => `stale: ${s.name} may answer for another revision of ${file.path}`))
          .join('; '),
        verifiedBy: `the same question once ${stale.map((s) => s.name).join(' and ')} ${stale.length === 1 ? 'has' : 'have'} indexed the working tree`
      })
    } else {
      const failedNames = [...new Set(failed.map((f) => f.source))]
      unverified.push({
        reason: `no source answered: ${failed.map((f) => `${f.source} did not answer (${f.reason})`).join('; ')}`,
        verifiedBy: `an answer from ${failedNames.join(' or ')}`
      })
    }
  }

  return {
    rows,
    found,
    target: target_,
    unverified,
    disagreements,
    failed,
    coverage: coverageOf(opened),
    sources,
    // Present only when a source could not confirm freshness; absent otherwise (issue 25).
    ...(staleness.length > 0 ? { staleness } : {})
  }
}
