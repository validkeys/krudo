import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { messageOf, type Command, UsageError } from './command.js'
import { nextFor } from './briefs.js'
import { list as listBriefs, type Brief } from './briefstore.js'
import {
  decisionsOf as designDecisions,
  listDesigns,
  readGateRun,
  nextOf as designNextOf,
  type DesignState,
  type DesignSummary,
  type GateItem,
  type GateRun
} from './designstore.js'
import {
  decisionsOf as changeDecisions,
  listChanges,
  readRun,
  type ChangeItem,
  type ChangeRun,
  type ChangeSummary
} from './changestore.js'
import { codeRoot } from './gitrev.js'
import type { LinkedDecisions } from './reportcard.js'
import { resolveWorkspace } from './workspace.js'
import { emit, type Verb, type VerbResult } from './verb.js'

// ---------------------------------------------------------------------------
// Types (decision 94)
// ---------------------------------------------------------------------------

/** The one open thing a row stands for: a finding or an unverified check of the last recorded run. */
export interface InboxItem {
  readonly number: number
  readonly kind: 'finding' | 'unverified'
  readonly gate: string
  readonly text: string
}

/** One row of the screen: the thing waiting, what to do next, and who may do it. */
export interface InboxRow {
  readonly noun: 'brief' | 'design' | 'change'
  readonly id: string
  readonly title: string
  readonly openedAt: string
  /** What to do next, as a command. */
  readonly next: string
  /** True when only the user can do it. */
  readonly blocked: boolean
  /** Present on a row for one open item of a design's or a change's last run. */
  readonly item?: InboxItem | undefined
}

/** The first-pass approval rate of one noun (L3, decision 93). */
export interface InboxRate {
  readonly noun: 'design' | 'change'
  /** How many are agreed. */
  readonly agreed: number
  /** How many were agreed with no pass-over and no refusal or rejection on the ledger. */
  readonly firstPass: number
}

/** What `krudo inbox list` answers. */
export interface InboxResult {
  readonly rows: ReadonlyArray<InboxRow>
  readonly rates: ReadonlyArray<InboxRate>
  readonly invalid: ReadonlyArray<{ readonly path: string; readonly reason: string }>
  readonly next: string
  /** A list writes nothing. */
  readonly report: ''
}

// ---------------------------------------------------------------------------
// The rows (decisions 89–90) — pure
// ---------------------------------------------------------------------------

const pendingGapsOf = (brief: Brief): number =>
  (Array.isArray(brief.proposals) ? (brief.proposals as ReadonlyArray<{ status?: string }>) : []).filter(
    (p) => p.status === 'pending'
  ).length

/** The brief rows: the states where the user's word is the next step (decision 89). */
const briefRow = (brief: Brief): InboxRow | undefined => {
  if (brief.archived === true) return undefined
  const pendingGaps = pendingGapsOf(brief)
  const waits =
    brief.state === 'requirements' || brief.state === 'proposed' || (brief.state === 'gap-check' && pendingGaps > 0)
  if (!waits) return undefined
  return {
    noun: 'brief',
    id: brief.id,
    title: brief.text,
    openedAt: brief.openedAt,
    next: nextFor(brief, pendingGaps),
    blocked: true
  }
}

/** The part of a design still unagreed, which names both the agree and the pass-over (decision 89). */
const partOf = (state: DesignState): 'shape' | 'tasks' => (state === 'shape-agreed' ? 'tasks' : 'shape')

const openOf = <T extends { passed?: { readonly reason: string } | undefined }>(
  items: ReadonlyArray<T>
): ReadonlyArray<T> => items.filter((item) => item.passed === undefined)

/**
 * The next step for an open item of a design's or a change's last run
 * (decision 112). An unverified check is made verifiable by the step it
 * names, which an agent may run; one that names no step is left to the user,
 * as a finding is: the user fixes it or passes it over.
 */
const itemStep = <G extends string>(
  item: GateItem<G>,
  passOver: string
): { readonly next: string; readonly blocked: boolean } =>
  item.kind === 'unverified' && item.verifiedBy !== undefined
    ? { next: item.verifiedBy, blocked: false }
    : { next: `Fix what item ${item.n} names, or ${passOver}`, blocked: true }

/** The design rows: one per open item of the last run, else the agreement itself. */
const designRows = (summary: DesignSummary, run: GateRun | undefined): ReadonlyArray<InboxRow> => {
  if (summary.state === 'agreed') return []
  const open = openOf(run?.items ?? [])
  if (open.length > 0) {
    const part = partOf(summary.state)
    return open.map((item: GateItem) => ({
      noun: 'design' as const,
      id: summary.id,
      title: summary.goal,
      openedAt: summary.openedAt,
      ...itemStep(item, `krudo feature agree ${summary.id} ${part} --pass ${item.n} --reason "<why>"`),
      item: { number: item.n, kind: item.kind, gate: item.gate, text: item.text }
    }))
  }
  return [
    {
      noun: 'design',
      id: summary.id,
      title: summary.goal,
      openedAt: summary.openedAt,
      next: designNextOf(summary),
      blocked: true
    }
  ]
}

/** The change rows: one per open item of the last run, else the review (an agent may run it) or the agreement. */
const changeRows = (summary: ChangeSummary, run: ChangeRun | undefined): ReadonlyArray<InboxRow> => {
  if (summary.state !== 'opened') return []
  const open = openOf(run?.items ?? [])
  if (open.length > 0) {
    return open.map((item: ChangeItem) => ({
      noun: 'change' as const,
      id: summary.id,
      title: summary.target,
      openedAt: summary.openedAt,
      ...itemStep(item, `krudo change agree ${summary.id} --pass ${item.n} --reason "<why>"`),
      item: { number: item.n, kind: item.kind, gate: item.gate, text: item.text }
    }))
  }
  // A review at the recorded head leaves the decision to the user; until then
  // the review is the next step, and the Reviewer is a model call an agent may run.
  const reviewed = run?.review !== undefined && run.review.revision === summary.head
  return [
    {
      noun: 'change',
      id: summary.id,
      title: summary.target,
      openedAt: summary.openedAt,
      next: summary.next,
      blocked: reviewed
    }
  ]
}

/** The order (I2): the user's own decisions first, then the oldest, then id, then the item's number. */
const byWait = (a: InboxRow, b: InboxRow): number => {
  if (a.blocked !== b.blocked) return a.blocked ? -1 : 1
  if (a.openedAt !== b.openedAt) return a.openedAt.localeCompare(b.openedAt)
  if (a.id !== b.id) return a.id.localeCompare(b.id)
  return (a.item?.number ?? 0) - (b.item?.number ?? 0)
}

// ---------------------------------------------------------------------------
// The rate (decision 93) — pure
// ---------------------------------------------------------------------------

const rateOf = (
  noun: 'design' | 'change',
  ledgers: ReadonlyArray<{
    /** The record reached `agreed`: what the ledger holds is the pass-over and refusal history. */
    agreed: boolean
    decisions: ReadonlyArray<{ decision: string }>
  }>,
  refused: ReadonlyArray<string>
): InboxRate => {
  let agreed = 0
  let firstPass = 0
  for (const ledger of ledgers) {
    if (!ledger.agreed) continue
    agreed += 1
    if (!ledger.decisions.some((d) => refused.includes(d.decision))) firstPass += 1
  }
  return { noun, agreed, firstPass }
}

// ---------------------------------------------------------------------------
// The gathering for the report card (decision 92)
// ---------------------------------------------------------------------------

/** The decisions of one linked design or change, as the report card reads them. */
export type { LinkedDecisions } from './reportcard.js'

/**
 * The decisions of the designs and changes linked to a brief, gathered from
 * the ledgers under the krudo root. The callers gather so `reportCard` stays
 * pure (decision 92).
 */
export const linkedDecisions = (root: string, briefId: string): ReadonlyArray<LinkedDecisions> => {
  const linked: Array<LinkedDecisions> = []
  for (const design of listDesigns(root).designs) {
    if (design.brief !== briefId) continue
    linked.push({ noun: 'design', id: design.id, decisions: designDecisions(root, design.id) })
  }
  for (const change of listChanges(root).changes) {
    if (change.brief !== briefId) continue
    linked.push({ noun: 'change', id: change.id, decisions: changeDecisions(root, change.id) })
  }
  return linked
}

// ---------------------------------------------------------------------------
// The verb
// ---------------------------------------------------------------------------

const help = `krudo inbox list: one screen of everything waiting on the user

One row per thing that waits for a decision or an answer: a brief to agree
or to answer, a design to agree, a change to review or to decide — and one
row for every finding or unverified check a design or a change still holds.
A finding waits on the user, who fixes it or passes it over with a reason. An
unverified check names the step that verifies it, which an agent may run.
The user's own decisions come first, then the oldest.

Below the rows, the first-pass approval rate per noun: the designs and the
changes agreed with no pass-over and no refusal or rejection on their
ledger.

The inbox reads. It resolves nothing — no git, no gh: a change's review
counts at the head its target was last resolved to. No model is called.

The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top; --root is a path relative to the current directory.

Usage:
  krudo inbox list [--root <dir>] [--json]
  krudo inbox list --help

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  The screen, empty or not
  2  Usage error

Example:
  $ krudo inbox list
  Waiting on you:

    [brief] b_75d09a3375e3  Add a remove button
        next: krudo brief agree b_75d09a3375e3 requirements (only you)
    [change] c_a1b2c3d4e5f6  branch:feat
        next: krudo change review c_a1b2c3d4e5f6

  first-pass designs 1/2, changes 0/1`

const empty = (): InboxResult => ({ rows: [], rates: [], invalid: [], next: '', report: '' })

const usage = (message: string): VerbResult<InboxResult> => ({
  exit: 2,
  result: empty(),
  text: '',
  diagnostics: [`krudo: ${message}`]
})

const parse = (args: ReadonlyArray<string>): { root?: string; help: boolean } => {
  try {
    const { values } = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: { root: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    })
    return { ...(values.root === undefined ? {} : { root: values.root }), help: values.help ?? false }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

const rowLines = (rows: ReadonlyArray<InboxRow>): ReadonlyArray<string> =>
  rows.flatMap((row) => [
    `  [${row.noun}] ${row.id}  ${row.title}${row.item !== undefined ? ` — item ${row.item.number} (${row.item.kind}, ${row.item.gate}): ${row.item.text}` : ''}`,
    `      next: ${row.next}${row.blocked ? ' (only you)' : ''}`
  ])

const ratesLine = (rates: ReadonlyArray<InboxRate>): string =>
  `first-pass designs ${rates[0]!.firstPass}/${rates[0]!.agreed}, changes ${rates[1]!.firstPass}/${rates[1]!.agreed}`

/**
 * Creates the `inbox list` verb. Reads the briefs of the workspace and the
 * designs and changes of the krudo root; writes nothing.
 */
export const makeInbox = (): Command & { run: Verb<InboxResult>['run'] } => {
  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<InboxResult>> => {
    let parsed: ReturnType<typeof parse>
    try {
      parsed = parse(args)
    } catch (e) {
      return usage(messageOf(e))
    }
    if (parsed.help) {
      return { exit: 0, result: empty(), text: help, diagnostics: [] }
    }
    if (parsed.root !== undefined && !existsSync(resolve(cwd, parsed.root))) {
      return usage(`no directory ${parsed.root}`)
    }

    const rootDir = codeRoot(cwd, parsed.root)
    const listedDesigns = listDesigns(rootDir)
    const listedChanges = listChanges(rootDir)

    const rows: Array<InboxRow> = []
    for (const summary of listedDesigns.designs) rows.push(...designRows(summary, readGateRun(rootDir, summary.id)))
    for (const summary of listedChanges.changes) rows.push(...changeRows(summary, readRun(rootDir, summary.id)))

    // Briefs come from the workspace; a workspace that does not resolve leaves
    // the briefs out, and the rows under the krudo root are still read.
    try {
      const workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root: parsed.root }))
      const pkg = workspace.packages[0]
      if (pkg !== undefined) {
        for (const b of listBriefs(pkg.path)) {
          const row = briefRow(b)
          if (row !== undefined) rows.push(row)
        }
      }
    } catch {
      // The briefs stay out; the screen keeps what the krudo root holds.
    }

    rows.sort(byWait)

    const rates: Array<InboxRate> = [
      rateOf(
        'design',
        listedDesigns.designs.map((d) => ({ agreed: d.state === 'agreed', decisions: designDecisions(rootDir, d.id) })),
        ['passed over', 'agree refused']
      ),
      rateOf(
        'change',
        listedChanges.changes.map((c) => ({ agreed: c.state === 'agreed', decisions: changeDecisions(rootDir, c.id) })),
        ['passed over', 'agree refused', 'rejected']
      )
    ]

    const result: InboxResult = {
      rows,
      rates,
      invalid: [...listedDesigns.invalid, ...listedChanges.invalid].sort((a, b) => a.path.localeCompare(b.path)),
      next: rows[0]?.next ?? 'Nothing is waiting on the user.',
      report: ''
    }
    const text =
      rows.length === 0
        ? `Nothing is waiting on the user.\n\n${ratesLine(rates)}`
        : `Waiting on you:\n\n${rowLines(rows).join('\n')}\n\n${ratesLine(rates)}`
    return { exit: 0, result, text, diagnostics: [] }
  }

  const cmd: Command = {
    name: 'inbox list',
    summary: 'One screen of everything waiting on the user',
    help,
    main: async (args, cwd) => {
      const answer = await run(args, cwd)
      emit(answer, args.includes('--json'))
      return answer.exit
    }
  }
  return { ...cmd, run }
}

/** The real `inbox list` verb, as the daemon and the MCP door call it. */
export const inboxVerb: Verb<InboxResult> = {
  name: 'inbox_list',
  run: async (args, cwd) => makeInbox().run(args, cwd)
}

/** The `krudo inbox list` command, on the real verb. */
export const inboxList: Command = makeInbox()
