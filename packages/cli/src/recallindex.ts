import MiniSearch, { type SearchResult } from 'minisearch'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { briefsDir, list, type Brief } from './briefstore.js'
import { decodeEntity, savedAtFromName } from './memory.js'
import { formatReportCard, type ReportCard } from './reportcard.js'
import { CHANGE_ID } from './changestore.js'
import { DESIGN_ID } from './designstore.js'

// ---------------------------------------------------------------------------
// The memory of record (F8): artifacts, read as files and searched
// ---------------------------------------------------------------------------

/** What a memory document is: a decision, a finding, a report card or a lesson. */
export type RecallKind = 'decision' | 'finding' | 'report-card' | 'lesson'

/** Every kind, in the order a coverage line lists them. */
export const recallKinds: ReadonlyArray<RecallKind> = ['decision', 'finding', 'report-card', 'lesson']

/** One thing krudo remembers, as `recall search` gives it. */
export interface RecallDocument {
  readonly kind: RecallKind
  /** One line saying what it is. */
  readonly title: string
  /** What it says. */
  readonly text: string
  /** Where it is: relative to the krudo root, or the path of the memory file. */
  readonly path: string
  /** When, as the artifact records it; undefined when it does not. */
  readonly at: string | undefined
  /** The features of the brief it belongs to. */
  readonly tags: ReadonlyArray<string>
}

/** A gap proposal as a brief stores it. */
interface Proposal {
  readonly n: number
  readonly sentence: string
  readonly kind: string
  readonly feature?: string | undefined
  readonly status: string
  readonly passedOverReason?: string | undefined
}

/** An agreement on a brief, as guard and the report card read it. */
interface Agreement {
  readonly type: string
  readonly by: string
  readonly at: string
  readonly through: string
}

/** The features of a brief: those of its requirements and of the gaps it settled. */
const tagsOf = (brief: Brief): ReadonlyArray<string> =>
  [
    ...new Set([
      ...brief.requirements.map((r) => r.placement.feature),
      ...(brief.proposals as ReadonlyArray<Proposal>).map((p) => p.feature ?? '').filter((f) => f !== '')
    ])
  ].sort()

/** The decisions a brief records: every gap the user settled, every rule they narrowed, every agreement on the record. */
const decisionsOf = (brief: Brief, path: string): ReadonlyArray<RecallDocument> => {
  const tags = tagsOf(brief)
  const id = `brief ${brief.id}`
  const documents: Array<RecallDocument> = []
  for (const proposal of brief.proposals as ReadonlyArray<Proposal>) {
    const inFeature = `"${proposal.sentence}" (${proposal.kind}) in feature "${proposal.feature ?? ''}"`
    if (proposal.status === 'passed-over') {
      documents.push({
        kind: 'decision',
        title: `${id}: gap ${proposal.n} passed over`,
        text: `${inFeature} was passed over: ${proposal.passedOverReason ?? 'no reason was given'}`,
        path,
        at: undefined,
        tags
      })
    } else if (proposal.status === 'agreed') {
      documents.push({
        kind: 'decision',
        title: `${id}: gap ${proposal.n} agreed`,
        text: `${inFeature} was agreed as a requirement`,
        path,
        at: undefined,
        tags
      })
    }
  }
  for (const override of brief.ruleOverrides) {
    documents.push({
      kind: 'decision',
      title: `${id}: rule narrowed`,
      text: `"${override.rule}" was narrowed for this brief: ${override.reason} (agreed by ${override.agreed.by} through ${override.agreed.through})`,
      path,
      at: override.agreed.at,
      tags
    })
  }
  for (const agreement of (brief as { agreements?: ReadonlyArray<Agreement> }).agreements ?? []) {
    documents.push({
      kind: 'decision',
      title: `${id}: ${agreement.type} agreed`,
      text: `The ${agreement.type} of ${id} were agreed by ${agreement.by} through ${agreement.through}.`,
      path,
      at: agreement.at,
      tags
    })
  }
  return documents
}

/** The findings a brief records: its last refusal, and every change the Healer asked for. */
const findingsOf = (brief: Brief, path: string): ReadonlyArray<RecallDocument> => {
  const documents: Array<RecallDocument> = []
  const tags = tagsOf(brief)
  const refusal = brief.lastRefusal
  if (refusal !== undefined) {
    documents.push({
      kind: 'finding',
      title: `brief ${brief.id}: refused at ${refusal.stage}`,
      text: refusal.reasons.join('; '),
      path,
      at: refusal.at,
      tags
    })
  }
  for (const request of brief.changeRequests as ReadonlyArray<{ reason: string; claim?: string }>) {
    documents.push({
      kind: 'finding',
      title: `brief ${brief.id}: a change was requested`,
      text: `${request.claim === undefined ? '' : `${request.claim}: `}${request.reason}`,
      path,
      at: undefined,
      tags
    })
  }
  return documents
}

/**
 * Every brief and report card under one package's `krudo/briefs/`, as
 * documents. An archived brief is left out, as krudo leaves it out
 * everywhere: kept for the record, never referenced. A card that is not JSON
 * is not a document; the brief beside it still is.
 */
export const artifactDocuments = (
  pkgPath: string,
  relativeTo: (path: string) => string
): ReadonlyArray<RecallDocument> => {
  const dir = briefsDir(pkgPath)
  if (!existsSync(dir)) return []
  const documents: Array<RecallDocument> = []
  const briefs = list(pkgPath, { all: true }).filter((brief) => brief.archived !== true)
  for (const brief of briefs) {
    const path = relativeTo(join(dir, `${brief.id}.json`))
    documents.push(...decisionsOf(brief, path), ...findingsOf(brief, path))
  }
  for (const brief of briefs) {
    const file = join(dir, `${brief.id}.card.json`)
    if (!existsSync(file)) continue
    try {
      documents.push({
        kind: 'report-card',
        title: `report card of brief ${brief.id}`,
        text: formatReportCard(JSON.parse(readFileSync(file, 'utf8')) as ReportCard),
        path: relativeTo(file),
        at: brief.closedAt,
        tags: tagsOf(brief)
      })
    } catch {
      // A card that is not JSON is not a document.
    }
  }
  return documents
}

/** What reading a memory file gave: its documents, and how many of its lines krudo could not read. */
export interface MemoryRead {
  readonly documents: ReadonlyArray<RecallDocument>
  readonly unreadable: number
}

/**
 * The memory file the memory server keeps for a repository, read as a file:
 * no server is started, so the memory stays an optional sink (F8). The
 * lessons, findings and report cards it holds are documents; a proposal or a
 * fact is not one of the four, and a line that is not an entity is counted
 * and skipped. Undefined when there is no file.
 */
export const memoryDocuments = (file: string): MemoryRead | undefined => {
  if (!existsSync(file)) return undefined
  const documents: Array<RecallDocument> = []
  let unreadable = 0
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      unreadable++
      continue
    }
    const entity = record as { type?: unknown; name?: unknown; observations?: unknown } | null
    if (entity === null || typeof entity !== 'object' || entity.type !== 'entity') {
      unreadable++
      continue
    }
    if (typeof entity.name !== 'string' || !Array.isArray(entity.observations)) {
      unreadable++
      continue
    }
    const entry = decodeEntity({ name: entity.name, entityType: '', observations: entity.observations as string[] })
    // A proposal and a fact are not among the four kinds a recall searches.
    if (entry === undefined || !recallKinds.includes(entry.kind as RecallKind)) continue
    documents.push({
      kind: entry.kind as RecallKind,
      title: entry.text.length > 100 ? `${entry.text.slice(0, 97)}…` : entry.text,
      text: entry.text,
      path: file,
      at: savedAtFromName(entity.name),
      tags: entry.tags
    })
  }
  return { documents, unreadable }
}

/** What a search gives: the document, and how well it matched. */
export interface Scored {
  readonly document: RecallDocument
  readonly score: number
}

/**
 * Searches the documents with MiniSearch: every word must be in a document,
 * as a whole word, the start of one, or a near miss; a title counts double.
 * `tag` keeps only the documents of one feature, whatever the case of its
 * name. Best first, then by title and path, so the same question gives the
 * same answer.
 */
export const searchDocuments = (
  documents: ReadonlyArray<RecallDocument>,
  query: string,
  tag: string | undefined
): ReadonlyArray<Scored> => {
  // `tags` is stored with each entry so the filter of a tagged search can read it.
  const index = new MiniSearch({
    fields: ['title', 'text', 'tags'],
    idField: 'id',
    storeFields: ['tags'],
    searchOptions: { boost: { title: 2 }, prefix: true, fuzzy: 0.15, combineWith: 'AND' }
  })
  index.addAll(
    documents.map((document, at) => ({
      id: String(at),
      title: document.title,
      text: document.text,
      tags: document.tags
    }))
  )
  const wanted = tag?.toLowerCase()
  return index
    .search(query, {
      filter: (result: SearchResult) =>
        wanted === undefined ||
        ((result['tags'] as ReadonlyArray<string> | undefined) ?? []).some((t) => t.toLowerCase() === wanted)
    })
    .map((hit) => ({ document: documents[Number(hit.id)]!, score: hit.score }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.document.title.localeCompare(b.document.title) ||
        a.document.path.localeCompare(b.document.path)
    )
}

/** A design's decisions and its open gate findings: every `krudo/designs/<id>/` under a krudo root (L1, F8). */
export const designDocuments = (root: string, ofRoot: (path: string) => string): ReadonlyArray<RecallDocument> => {
  const dir = join(root, 'krudo', 'designs')
  if (!existsSync(dir)) return []
  const documents: Array<RecallDocument> = []
  for (const name of readdirSync(dir).sort()) {
    if (!DESIGN_ID.test(name)) continue
    const ledger = join(dir, name, 'decisions.jsonl')
    if (existsSync(ledger)) {
      for (const line of readFileSync(ledger, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try {
          const decision = JSON.parse(line) as {
            decision?: unknown
            reason?: unknown
            actor?: unknown
            channel?: unknown
            at?: unknown
            targets?: unknown
          }
          if (typeof decision.decision !== 'string') continue
          const kind = decision.decision
          const why = typeof decision.reason === 'string' ? `: ${decision.reason}` : ''
          // What the decision is about is searched with its reason: "what was decided about this branch" has to find the rejection.
          // It comes last, since an agreement refused on many items names them all and the text door cuts what is long.
          const targets = Array.isArray(decision.targets)
            ? decision.targets.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
            : []
          // "shape agreed" about "shape" says nothing: a target the decision itself names is left out.
          const about = targets.filter((target) => !kind.toLowerCase().includes(target.toLowerCase()))
          const subject = about.length === 0 ? '' : `, about ${about.join(', ')}`
          const who =
            typeof decision.actor === 'string' ? ` (${decision.actor}, ${String(decision.channel ?? 'terminal')})` : ''
          documents.push({
            kind: 'decision',
            title: `design ${name}: ${decision.decision}`,
            text: `${kind}${why}${who}${subject}`,
            path: ofRoot(ledger),
            at: typeof decision.at === 'string' ? decision.at : undefined,
            tags: []
          })
        } catch {
          // A line that is not JSON is none.
        }
      }
    }
    const findings = join(dir, name, 'findings.json')
    if (!existsSync(findings)) continue
    try {
      const run = JSON.parse(readFileSync(findings, 'utf8')) as { at?: unknown; items?: unknown }
      if (!Array.isArray(run.items)) continue
      for (const item of run.items as Array<Record<string, unknown>>) {
        // An item the user passed over is settled; the open ones are what a later search should find.
        if (item['passed'] !== undefined || typeof item['text'] !== 'string' || typeof item['gate'] !== 'string')
          continue
        documents.push({
          kind: 'finding',
          title: `design ${name}: ${item['gate']} ${String(item['kind'] ?? 'finding')}`,
          text: item['text'],
          path: ofRoot(findings),
          at: typeof run.at === 'string' ? run.at : undefined,
          tags: []
        })
      }
    } catch {
      // A run that is not JSON is none.
    }
  }
  return documents
}

/** A change's decisions and its open items and advisory findings: every `krudo/changes/<id>/` under a krudo root (L1, F8, decision 84). */
export const changeDocuments = (root: string, ofRoot: (path: string) => string): ReadonlyArray<RecallDocument> => {
  const dir = join(root, 'krudo', 'changes')
  if (!existsSync(dir)) return []
  const documents: Array<RecallDocument> = []
  for (const name of readdirSync(dir).sort()) {
    if (!CHANGE_ID.test(name)) continue
    const ledger = join(dir, name, 'decisions.jsonl')
    if (existsSync(ledger)) {
      for (const line of readFileSync(ledger, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try {
          const decision = JSON.parse(line) as {
            decision?: unknown
            reason?: unknown
            actor?: unknown
            channel?: unknown
            at?: unknown
            targets?: unknown
          }
          if (typeof decision.decision !== 'string') continue
          const kind = decision.decision
          const why = typeof decision.reason === 'string' ? `: ${decision.reason}` : ''
          // What the decision is about is searched with its reason: "what was decided about this branch" has to find the rejection.
          // It comes last, since an agreement refused on many items names them all and the text door cuts what is long.
          const targets = Array.isArray(decision.targets)
            ? decision.targets.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
            : []
          // "shape agreed" about "shape" says nothing: a target the decision itself names is left out.
          const about = targets.filter((target) => !kind.toLowerCase().includes(target.toLowerCase()))
          const subject = about.length === 0 ? '' : `, about ${about.join(', ')}`
          const who =
            typeof decision.actor === 'string' ? ` (${decision.actor}, ${String(decision.channel ?? 'terminal')})` : ''
          documents.push({
            kind: 'decision',
            title: `change ${name}: ${decision.decision}`,
            text: `${kind}${why}${who}${subject}`,
            path: ofRoot(ledger),
            at: typeof decision.at === 'string' ? decision.at : undefined,
            tags: []
          })
        } catch {
          // A line that is not JSON is none.
        }
      }
    }
    const findings = join(dir, name, 'findings.json')
    if (!existsSync(findings)) continue
    try {
      const run = JSON.parse(readFileSync(findings, 'utf8')) as {
        at?: unknown
        items?: unknown
        review?: { at?: unknown; findings?: unknown }
      }
      if (!Array.isArray(run.items)) continue
      for (const item of run.items as Array<Record<string, unknown>>) {
        // An item the user passed over is settled; the open ones are what a later search should find.
        if (item['passed'] !== undefined || typeof item['text'] !== 'string' || typeof item['gate'] !== 'string')
          continue
        documents.push({
          kind: 'finding',
          title: `change ${name}: ${item['gate']} ${String(item['kind'] ?? 'finding')}`,
          text: item['text'],
          path: ofRoot(findings),
          at: typeof run.at === 'string' ? run.at : undefined,
          tags: []
        })
      }
      // The review's advisory findings are findings too, at the time of the review.
      const review = run.review
      for (const finding of (review !== undefined && Array.isArray(review.findings) ? review.findings : []) as Array<
        Record<string, unknown>
      >) {
        if (typeof finding['text'] !== 'string' || typeof finding['path'] !== 'string') continue
        documents.push({
          kind: 'finding',
          title: `change ${name}: review ${String(finding['severity'] ?? 'finding')}`,
          text: `${finding['path']}${typeof finding['line'] === 'number' ? `:${finding['line']}` : ''} ${finding['text']}`,
          path: ofRoot(findings),
          at: typeof review?.at === 'string' ? review.at : typeof run.at === 'string' ? run.at : undefined,
          tags: []
        })
      }
    } catch {
      // A run that is not JSON is none.
    }
  }
  return documents
}
