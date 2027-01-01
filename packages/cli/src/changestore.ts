import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuleVerdict } from '@krudo/agents'
import type { Coverage, Source } from './codefacts.js'
import type { DecisionChannel, GateItem, PassOver, RawItem } from './designstore.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Where a change is in its life. Slice 6: opened, then agreed or rejected by the user. */
export type ChangeState = 'opened' | 'agreed' | 'rejected'

/** The blocking checks of a change (C1–C5), the review C9 asks for, and the review's answers to the agreed rules (A5). */
export type ChangeGateName = 'rules' | 'guard' | 'scope' | 'contract' | 'rules-verdict' | 'claims' | 'review'

/** The gates in the order every answer lists them. */
export const changeGateNames: ReadonlyArray<ChangeGateName> = [
  'rules',
  'guard',
  'scope',
  'contract',
  'rules-verdict',
  'claims',
  'review'
]

/** What a gate came to: clean, a finding, a check that could not run, or no link to check against (never a pass). */
export type ChangeGateStatus = 'clean' | 'finding' | 'unverified' | 'not-linked'

/** An item of a change's gate run: a finding, or a check that could not run, numbered for `--pass <n>`. */
export type ChangeItem = GateItem<ChangeGateName>

/** An item before it is numbered. */
export type ChangeRawItem = RawItem<ChangeGateName>

/** How a target was given: a pull request, a branch, or a range. */
export type TargetKind = 'pr' | 'branch' | 'range'

/** A pull request as `gh` names it. */
export interface PullRequest {
  readonly number: number
  readonly title: string
  readonly url: string
  /** `OPEN`, `MERGED` or `CLOSED`, as `gh` spells it. */
  readonly state: string
  readonly baseRef: string
  readonly headRef: string
}

/** A target resolved (decision 64): the two revisions, how they were named, and every file that differs. */
export interface Target {
  /** The target as it was given: `pr:12`, `branch:feat`, `a..b`. */
  readonly given: string
  readonly kind: TargetKind
  readonly base: string
  readonly head: string
  /** The base as it was named: a branch, a revision, a sha. */
  readonly baseLabel: string
  readonly headLabel: string
  /** Every file that differs between the two revisions, with how it differs (`A`, `M`, `D`, `T`). */
  readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>
  /** The pull request, when the target is one. */
  readonly pullRequest?: PullRequest | undefined
}

/** One change: its target, the design and brief it is linked to, and where it is in its life. The record `target.json` holds. */
export interface ChangeRecord {
  readonly id: string
  readonly openedAt: string
  readonly state: ChangeState
  readonly target: Target
  /** The design the change is linked to, when one was named. */
  readonly design?: string | undefined
  /** The brief the change is linked to, when one was named. */
  readonly brief?: string | undefined
  /** The task ids of the linked design this change delivers, when it named any (D1). */
  readonly delivers?: ReadonlyArray<string> | undefined
}

/** Whether an interface of the linked design is implemented at the head, per the sources (C4). */
export interface ContractStatus {
  readonly interface: string
  readonly status: 'implemented' | 'elsewhere' | 'missing' | 'new' | 'unverified'
  readonly where: string
  readonly detail: string
}

/** What `krudo done` says over the working tree of a change linked to a brief (C5). */
export interface ClaimsVerdict {
  readonly brief: string
  readonly done: boolean
  /** The report card's: whether the claims failed when first run. */
  readonly claimsBeforeCode: boolean | 'unknown'
  readonly reasons: ReadonlyArray<string>
}

/** How much one role of a review was asked: how many times, and for how long, in seconds. */
export interface RoleEffort {
  readonly attempts: number
  readonly seconds: number
}

/** What the two roles of a review took. A role that was never asked is absent. */
export interface RoleEfforts {
  readonly summarizer?: RoleEffort | undefined
  readonly reviewer?: RoleEffort | undefined
}

/** The review of a change at a head (C6, C7, C13). */
export interface ChangeReview {
  readonly at: string
  readonly revision: string
  readonly summary: string
  readonly digest: ReadonlyArray<{ readonly path: string; readonly digest: string }>
  readonly findings: ReadonlyArray<{
    readonly path: string
    readonly line: number
    readonly severity: 'error' | 'warning'
    readonly text: string
  }>
  /** The Reviewer's answers to the linked design's agreed rules, when it answered any (A5). */
  readonly ruleVerdicts?: ReadonlyArray<RuleVerdict> | undefined
  /** What each role took. Absent on a review written before it was recorded. */
  readonly effort?: RoleEfforts | undefined
}

/** What the gates said at a head: written to `findings.json`. */
export interface ChangeRun {
  readonly at: string
  readonly revision: string
  readonly gates: ReadonlyArray<{ readonly gate: ChangeGateName; readonly status: ChangeGateStatus }>
  readonly items: ReadonlyArray<ChangeItem>
  readonly contract: ReadonlyArray<ContractStatus>
  /** What `krudo done` said, when a brief is linked and the check could run. */
  readonly claims?: ClaimsVerdict | undefined
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  /** Every pass-over ever made on this change, the oldest first. */
  readonly passedOver: ReadonlyArray<PassOver>
  /** The last review, when there was one. */
  readonly review?: ChangeReview | undefined
}

/** What is decided about a change (L1). */
export type ChangeDecisionKind =
  'opened' | 'agree refused' | 'passed over' | 'reviewed' | 'agreed' | 'rejected' | 'posted'

/** One line of `decisions.jsonl`: append-only, never rewritten (L1). */
export interface ChangeDecision {
  readonly at: string
  readonly actor: string
  readonly channel: DecisionChannel
  readonly decision: ChangeDecisionKind
  readonly reason?: string | undefined
  readonly targets: ReadonlyArray<string>
}

/** A change read from its folder: the record, or the message that it could not be read. */
export type ChangeRead =
  { readonly ok: true; readonly change: ChangeRecord } | { readonly ok: false; readonly message: string }

/** One change as `change list` names it. */
export interface ChangeSummary {
  readonly id: string
  readonly target: string
  readonly state: ChangeState
  readonly design: string | undefined
  readonly brief: string | undefined
  /** What the change delivers, when it named any (D1). */
  readonly delivers?: ReadonlyArray<string> | undefined
  readonly openedAt: string
  /** The head the target was last resolved to. */
  readonly head: string
  /** What to do next, as a command or a sentence. */
  readonly next: string
}

/** A folder under `krudo/changes/` that is not a change. */
export interface InvalidChange {
  readonly path: string
  readonly reason: string
}

// ---------------------------------------------------------------------------
// Paths and ids
// ---------------------------------------------------------------------------

/** A change id: `c_` and twelve hex characters, as a design's is `d_` and a brief's `b_`. */
export const CHANGE_ID = /^c_[0-9a-f]{12}$/

/** A change id nobody has yet: six random bytes in hex, behind `c_`. */
export const newChangeId = (): string => {
  const bytes = randomBytes(6)
  return `c_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** Absolute path of `krudo/changes/` under a krudo root. */
export const changesDir = (root: string): string => join(root, 'krudo', 'changes')

/** Absolute path of one change's folder. */
export const changeDir = (root: string, id: string): string => join(changesDir(root), id)

/** The four files of a change, as C12 names them. */
export const CHANGE_FILES = ['summary.md', 'findings.json', 'decisions.jsonl', 'target.json'] as const

/** A file of a change, relative to the krudo root: what `report` carries. */
export const changeFile = (id: string, file: (typeof CHANGE_FILES)[number]): string => `krudo/changes/${id}/${file}`

// ---------------------------------------------------------------------------
// Read and write
// ---------------------------------------------------------------------------

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Writes a file atomically. The folder is created when absent. */
const write = (file: string, text: string): void => {
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

/** Reads a change by id. An id that is not an id, a folder that is not there, or a record that does not read is a message naming it. */
export const readChange = (root: string, id: string): ChangeRead => {
  if (!CHANGE_ID.test(id)) return { ok: false, message: `"${id}" is not a change id (c_ and twelve hex characters)` }
  const at = `krudo/changes/${id}/target.json`
  if (!existsSync(changeDir(root, id))) return { ok: false, message: `no change ${id} under the krudo root` }
  if (!existsSync(join(changeDir(root, id), 'target.json'))) return { ok: false, message: `${at} is not there` }
  const text = readText(join(changeDir(root, id), 'target.json'))
  let parsed: unknown
  try {
    parsed = text === undefined ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (!isRecord(parsed) || typeof parsed['openedAt'] !== 'string' || !isRecord(parsed['target'])) {
    return { ok: false, message: `${at} has no readable record` }
  }
  const state = parsed['state']
  if (state !== 'opened' && state !== 'agreed' && state !== 'rejected') {
    return { ok: false, message: `${at} has no state krudo knows (opened, agreed, rejected)` }
  }
  // A present but unreadable delivers would read as a change that delivers
  // nothing, which holds it to every task of the design — the opposite of
  // what the record says. It stops the read, as a state krudo does not know does.
  const delivers = parsed['delivers']
  if (
    delivers !== undefined &&
    !(Array.isArray(delivers) && delivers.length > 0 && delivers.every((d) => typeof d === 'string' && d !== ''))
  ) {
    return { ok: false, message: `${at} has no delivers krudo knows (task ids)` }
  }
  // A record that delivers but names no design cannot be ticked: the agree
  // path ticks the design's tasks and would skip in silence. krudo itself
  // never writes this shape, so a hand-edited record is the only way here,
  // and it is the one case where the reader must say what is wrong.
  if (delivers !== undefined && typeof parsed['design'] !== 'string') {
    return { ok: false, message: `${at} has delivers but no design: add design to target.json` }
  }
  return {
    ok: true,
    change: {
      id,
      openedAt: parsed['openedAt'],
      state,
      target: parsed['target'] as unknown as Target,
      ...(typeof parsed['design'] === 'string' ? { design: parsed['design'] } : {}),
      ...(typeof parsed['brief'] === 'string' ? { brief: parsed['brief'] } : {}),
      ...(delivers === undefined ? {} : { delivers: delivers as ReadonlyArray<string> })
    }
  }
}

/** Writes a change's record to `target.json`, atomically. The folder is created when absent. */
export const saveTarget = (root: string, change: ChangeRecord): string => {
  const file = join(changeDir(root, change.id), 'target.json')
  write(file, `${JSON.stringify(change, null, 2)}\n`)
  return file
}

/** The last gate run of a change; undefined when there is none or it does not read. */
export const readRun = (root: string, id: string): ChangeRun | undefined => {
  const text = readText(join(changeDir(root, id), 'findings.json'))
  if (text === undefined) return undefined
  try {
    const parsed = JSON.parse(text) as ChangeRun
    return isRecord(parsed) && Array.isArray(parsed.items) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Writes the last gate run to `findings.json`, atomically. */
export const saveRun = (root: string, id: string, run: ChangeRun): string => {
  const file = join(changeDir(root, id), 'findings.json')
  write(file, `${JSON.stringify(run, null, 2)}\n`)
  return file
}

/**
 * Writes the review's summary to `summary.md`, atomically (C13). With
 * `unfinished`, the summary is one the Reviewer never judged: the file says
 * so, and nothing counts it as a review.
 */
export const saveSummary = (
  root: string,
  id: string,
  change: ChangeRecord,
  review: ChangeReview,
  unfinished?: string
): string => {
  const file = join(changeDir(root, id), 'summary.md')
  write(file, renderSummaryMd(change, review, unfinished))
  return file
}

/** Appends one decision to `decisions.jsonl`. The file is only ever appended to (L1). */
export const record = (root: string, id: string, decision: ChangeDecision): void => {
  const dir = changeDir(root, id)
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify(decision)}\n`, 'utf8')
}

/** Every decision recorded on a change, in order; a line that does not read is left out. */
export const decisionsOf = (root: string, id: string): ReadonlyArray<ChangeDecision> => {
  const text = readText(join(changeDir(root, id), 'decisions.jsonl'))
  if (text === undefined) return []
  const out: Array<ChangeDecision> = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as ChangeDecision
      if (isRecord(parsed) && typeof parsed['decision'] === 'string') out.push(parsed)
    } catch {
      // A line that is not JSON counts as none.
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// What a change waits for
// ---------------------------------------------------------------------------

/**
 * What a change waits for, as a command or a sentence. A review counts only
 * at the head the target was last resolved to, and a recorded run with an
 * open item sends the user to the lint first: the review would only repeat
 * what the gates said.
 */
export const nextOf = (change: ChangeRecord, review: ChangeReview | undefined, run: ChangeRun | undefined): string => {
  switch (change.state) {
    case 'agreed':
      return 'The change is agreed; nothing further.'
    case 'rejected':
      return `Address what the rejection named, then run krudo change review ${change.id}.`
    case 'opened': {
      if (run !== undefined && run.items.some((item) => item.passed === undefined))
        return `krudo change lint ${change.id}`
      return review !== undefined && review.revision === change.target.head
        ? `krudo change agree ${change.id}`
        : `krudo change review ${change.id}`
    }
  }
}

/** Every change under the krudo root, newest first; a folder that cannot be read is named with the reason, never fatal to the others. Nothing is resolved: the two JSON files are read as they stand. */
export const listChanges = (
  root: string
): { readonly changes: ReadonlyArray<ChangeSummary>; readonly invalid: ReadonlyArray<InvalidChange> } => {
  const dir = changesDir(root)
  if (!existsSync(dir)) return { changes: [], invalid: [] }
  const changes: Array<ChangeSummary> = []
  const invalid: Array<InvalidChange> = []
  for (const name of readdirSync(dir).sort()) {
    const read = readChange(root, name)
    if (!read.ok) {
      invalid.push({ path: `krudo/changes/${name}`, reason: read.message })
      continue
    }
    const { change } = read
    const run = readRun(root, name)
    changes.push({
      id: change.id,
      target: change.target.given,
      state: change.state,
      design: change.design,
      brief: change.brief,
      ...(change.delivers !== undefined ? { delivers: change.delivers } : {}),
      openedAt: change.openedAt,
      head: change.target.head,
      next: nextOf(change, run?.review, run)
    })
  }
  changes.sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.id.localeCompare(b.id))
  invalid.sort((a, b) => a.path.localeCompare(b.path))
  return { changes, invalid }
}

// ---------------------------------------------------------------------------
// summary.md
// ---------------------------------------------------------------------------

/** `summary.md`: the change and the head it was reviewed at, what it does, and one digest per file of the diff. */
export const renderSummaryMd = (change: ChangeRecord, review: ChangeReview, unfinished?: string): string => {
  const digests = new Map(review.digest.map((file) => [file.path, file.digest]))
  const asked = (effort: RoleEffort): string =>
    `${effort.attempts} time${effort.attempts === 1 ? '' : 's'}${effort.seconds > 0 ? ` in ${effort.seconds} s` : ''}`
  const lines: Array<string> = [
    `# Change ${change.id}: ${change.target.given}`,
    '',
    `${unfinished === undefined ? 'Reviewed' : 'Summarized'} at ${review.revision.slice(0, 7)} on ${review.at}.`
  ]
  const { summarizer, reviewer } = review.effort ?? {}
  if (summarizer !== undefined && reviewer !== undefined) {
    lines.push(`The Summarizer was asked ${asked(summarizer)}; the Reviewer ${asked(reviewer)}.`)
  } else if (summarizer !== undefined) {
    lines.push(`The Summarizer was asked ${asked(summarizer)}.`)
  } else if (reviewer !== undefined) {
    lines.push(`The Reviewer was asked ${asked(reviewer)}.`)
  }
  lines.push('')
  if (unfinished !== undefined) {
    lines.push(
      `**The review did not finish.** This is not a review: krudo change agree waits for one. ${unfinished}`,
      ''
    )
  }
  lines.push(review.summary, '', '## Files', '')
  for (const file of change.target.files) {
    lines.push(`- \`${file.path}\` (${file.status}): ${digests.get(file.path) ?? '(no digest)'}`)
  }
  if (change.design !== undefined) lines.push('', `Design: ${change.design}`)
  if (change.brief !== undefined) lines.push(`Brief: ${change.brief}`)
  if (change.delivers !== undefined && change.delivers.length > 0) lines.push(`Delivers: ${change.delivers.join(', ')}`)
  return `${lines.join('\n')}\n`
}
