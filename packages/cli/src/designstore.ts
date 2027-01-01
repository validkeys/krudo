import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { PlannerDecision, PlannerInterface, PlannerTask } from '@krudo/agents'
import type { Coverage, Source } from './codefacts.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Where a design is in its life. Slice 5: proposed, then its shape agreed, then agreed. */
export type DesignState = 'proposed' | 'shape-agreed' | 'tasks-agreed' | 'agreed'

/**
 * One design (the `design` noun, D1, D8): the shape proposed for a goal —
 * the interfaces, the phases and their tasks with the paths they touch — and
 * the decisions the Planner needs from the user. What became of it is in
 * `findings.json` and `decisions.jsonl` beside these.
 */
export interface Design {
  readonly id: string
  readonly goal: string
  /** The brief the design is for, when one was named. */
  readonly brief?: string | undefined
  readonly openedAt: string
  /** HEAD when the design was opened; `none` without git. */
  readonly baseCommit: string
  /** `planner` when the Planner proposed it; `import` when it was brought in. */
  readonly source: 'planner' | 'import'
  readonly state: DesignState
  readonly summary: string
  readonly decisions: ReadonlyArray<PlannerDecision>
  readonly interfaces: ReadonlyArray<PlannerInterface>
  readonly phases: ReadonlyArray<PhaseRow>
}

/**
 * One task as `tasks.md` holds it: the Planner's task, with the assignment
 * once the Orchestrator has run (decision 105). Pre-assign, the three fields
 * are absent; `design lint` passes either way.
 */
export interface TaskRow extends PlannerTask {
  /** The roster agent the task is assigned to. */
  readonly assignee?: string | undefined
  /** The task ids this one waits for. */
  readonly dependsOn?: ReadonlyArray<string> | undefined
  /** The claim ids the task serves. */
  readonly claims?: ReadonlyArray<string> | undefined
  /** True once a change that delivered the task was agreed (D1); absent when the task is open. */
  readonly done?: boolean | undefined
}

/** One phase of the design, its tasks as `tasks.md` holds them. */
export interface PhaseRow {
  readonly name: string
  readonly goal: string
  readonly tasks: ReadonlyArray<TaskRow>
  /** The milestone id of the phase, e.g. m0, m1, when the Planner gave one. */
  readonly id?: string | undefined
  /** What the phase delivers, in business terms, when the Planner gave them. */
  readonly deliverables?: ReadonlyArray<string> | undefined
  /** The ids of the phases this one waits for, when it has any. */
  readonly dependencies?: ReadonlyArray<string> | undefined
  /** True on the one dedicated review/acceptance phase. */
  readonly acceptance?: boolean | undefined
}

/** The gates a design's run names: the four code gates (D2–D5), plus `plan-sizing`, the warning `feature agree tasks` adds for tasks with no sensible estimate. */
export type GateName = 'touched-paths' | 'layers' | 'blast-radius' | 'interfaces' | 'plan-sizing'

/** The four code gates, in the order a run lists them. */
export const gateNames: ReadonlyArray<GateName> = ['touched-paths', 'layers', 'blast-radius', 'interfaces']

/** What a gate came to: clean, a finding, or a check that could not run. */
export type GateStatus = 'clean' | 'finding' | 'unverified'

/**
 * One item of a gate run: a finding, or a check that could not run. `n` is
 * the number `--pass <n>` names. `key` is stable across runs, so a pass-over
 * is recognised the next time (decision 54). `G` is the name of a gate: a
 * design's four (D2–D5), or a change's (C1–C5, C9).
 */
export interface GateItem<G extends string = GateName> {
  readonly n: number
  readonly kind: 'finding' | 'unverified'
  readonly gate: G
  readonly key: string
  readonly path?: string | undefined
  readonly line?: number | undefined
  readonly rule?: string | undefined
  readonly severity: 'error' | 'warning'
  readonly text: string
  /** For an unverified check: what would have verified it (F12). */
  readonly verifiedBy?: string | undefined
  /** Set when the user passed this item over, with the reason. */
  readonly passed?: { readonly reason: string; readonly at: string; readonly by: string } | undefined
}

/** An item before it is numbered: what a gate found, and how it is recognised again. */
export interface RawItem<G extends string = GateName> {
  readonly kind: 'finding' | 'unverified'
  readonly gate: G
  readonly key: string
  readonly path?: string | undefined
  readonly line?: number | undefined
  readonly rule?: string | undefined
  readonly severity: 'error' | 'warning'
  readonly text: string
  readonly verifiedBy?: string | undefined
}

/** Who calls an interface of the design, as the sources answered (D4). */
export interface InterfaceCallers {
  readonly interface: string
  readonly path: string
  /** The source that answered; `none` when nothing was asked. */
  readonly source: string
  readonly rows: ReadonlyArray<{ readonly path: string; readonly line?: number | undefined; readonly name: string }>
  /** Why nothing was asked, when nothing was. */
  readonly note?: string | undefined
}

/** A pass-over the user made: which item, why, when and by whom. */
export interface PassOver {
  readonly key: string
  readonly reason: string
  readonly at: string
  readonly by: string
}

/** What the code gates said at a revision: written to `findings.json`. */
export interface GateRun {
  readonly at: string
  readonly revision: string
  readonly gates: ReadonlyArray<{ readonly gate: GateName; readonly status: GateStatus }>
  readonly items: ReadonlyArray<GateItem>
  readonly callers: ReadonlyArray<InterfaceCallers>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  /** Every pass-over ever made on this design, the oldest first. */
  readonly passedOver: ReadonlyArray<PassOver>
  /** The last review, when there was one (decision 56). */
  readonly review?:
    | {
        readonly at: string
        readonly revision: string
        readonly onCourse: boolean
        readonly summary: string
        readonly findings: ReadonlyArray<{
          readonly path: string
          readonly line: number
          readonly severity: 'error' | 'warning'
          readonly text: string
        }>
      }
    | undefined
}

/** How a decision reached the ledger. */
export type DecisionChannel = 'terminal' | 'agent' | 'elicitation'

/**
 * What is decided about a design (L1). `assigned` records who builds each task; it is neither an agreement nor a refusal. `delivered` is past tense because the change delivered these tasks to the design. `rules agreed` records the user's agreement of `rules.yaml`; the design's state does not move, because rules are optional.
 */
export type DecisionKind =
  | 'opened'
  | 'imported'
  | 'agree refused'
  | 'passed over'
  | 'shape agreed'
  | 'tasks agreed'
  | 'rules agreed'
  | 'assigned'
  | 'delivered'

/** One line of `decisions.jsonl`: append-only, never rewritten (L1). */
export interface DesignDecision {
  readonly at: string
  readonly actor: string
  readonly channel: DecisionChannel
  readonly decision: DecisionKind
  readonly reason?: string | undefined
  readonly targets: ReadonlyArray<string>
}

/** What reading a design returns: the design, or why it could not be read, naming the file. */
export type DesignRead =
  { readonly ok: true; readonly design: Design } | { readonly ok: false; readonly message: string }

/** One non-deterministic rule a design is held to, as `rules.yaml` holds it. */
export interface DesignRule {
  readonly id: string
  readonly text: string
}

/**
 * What reading a design's rules gives: the rules when `rules.yaml` is there
 * (an empty list is a list of none), `absent` when the design has no
 * `rules.yaml` yet — a caller may need to tell nothing-to-agree from an empty
 * agreement — or a message naming the file when it does not read.
 */
export type DesignRulesRead =
  | { readonly ok: true; readonly rules: ReadonlyArray<DesignRule> }
  | { readonly ok: true; readonly absent: true }
  | { readonly ok: false; readonly message: string }

/**
 * The tasks of a design that a change delivers (D1): every task whose id
 * `delivers` names, in phase order. `undefined` for either argument means
 * no filter — every task of the design counts, and the caller keeps its
 * whole-design path. Task ids in `delivers` that no phase holds are
 * silently ignored; an empty `delivers` selects no tasks at all.
 */
export const deliveredTasksOf = (
  design: Design | undefined,
  delivers: ReadonlyArray<string> | undefined
): ReadonlyArray<TaskRow> | undefined =>
  design === undefined || delivers === undefined
    ? undefined
    : design.phases.flatMap((phase) => phase.tasks.filter((task) => delivers.includes(task.id)))

// ---------------------------------------------------------------------------
// Paths and ids
// ---------------------------------------------------------------------------

/** A design id: `d_` and twelve hex characters, as a brief's is `b_` and twelve. */
export const DESIGN_ID = /^d_[0-9a-f]{12}$/

/** A design id nobody has yet: six random bytes in hex, behind `d_`. */
export const newDesignId = (): string => {
  const bytes = randomBytes(6)
  return `d_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** Absolute path of `krudo/designs/` under a krudo root. */
export const designsDir = (root: string): string => join(root, 'krudo', 'designs')

/** Absolute path of one design's folder. */
export const designDir = (root: string, id: string): string => join(designsDir(root), id)

/** The five files of a design, as their names are under its folder (D8). */
export const DESIGN_FILES = ['design.md', 'interfaces.md', 'tasks.md', 'findings.json', 'decisions.jsonl'] as const

/** A file of a design, relative to the krudo root: what `report` carries. */
export const designFile = (id: string, file: (typeof DESIGN_FILES)[number]): string => `krudo/designs/${id}/${file}`

/**
 * The rules file of a design, relative to the krudo root. A sixth, optional
 * file beside the five of DESIGN_FILES: the five are a fixed contract (C12),
 * and a design without rules is complete.
 */
export const designRulesFile = (id: string): string => `krudo/designs/${id}/rules.yaml`

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/** Splits a file krudo wrote into its YAML frontmatter and its body; undefined when it has no frontmatter. */
const splitFrontmatter = (text: string): { readonly data: unknown; readonly body: string } | undefined => {
  if (!text.startsWith('---\n')) return undefined
  const end = text.indexOf('\n---\n', 4)
  if (end === -1) return undefined
  try {
    return { data: parseYaml(text.slice(4, end)), body: text.slice(end + 5) }
  } catch {
    return undefined
  }
}

/** A file whose frontmatter is its record: the data krudo reads back, and the body krudo renders for people. */
const markdown = (data: Record<string, unknown>, body: string): string =>
  `---\n${stringifyYaml(JSON.parse(JSON.stringify(data)) as Record<string, unknown>)}---\n\n${body.trimEnd()}\n`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

/** Reads a list of records out of frontmatter; anything else is an empty list, which the gates then name. */
const records = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter(isRecord) : []

/** One interface as `interfaces.md` holds it. */
const interfaceFrom = (value: Record<string, unknown>): PlannerInterface => ({
  name: String(value['name'] ?? ''),
  signature: String(value['signature'] ?? ''),
  path: String(value['path'] ?? ''),
  new: value['new'] === true,
  ...(typeof value['callers'] === 'number' ? { callers: value['callers'] } : {}),
  rules: strings(value['rules'])
})

/** One phase with its tasks as `tasks.md` holds it. */
const phaseFrom = (value: Record<string, unknown>): PhaseRow => ({
  name: String(value['name'] ?? ''),
  goal: String(value['goal'] ?? ''),
  tasks: records(value['tasks']).map((task) => ({
    id: String(task['id'] ?? ''),
    title: String(task['title'] ?? ''),
    paths: records(task['paths']).map((p) => ({ path: String(p['path'] ?? ''), new: p['new'] === true })),
    ...(typeof task['estimated_minutes'] === 'number' ? { estimated_minutes: task['estimated_minutes'] } : {}),
    ...(records(task['style_anchors']).length > 0
      ? {
          style_anchors: records(task['style_anchors']).map((anchor) => ({
            path: String(anchor['path'] ?? ''),
            lines: String(anchor['lines'] ?? ''),
            note: String(anchor['note'] ?? '')
          }))
        }
      : {}),
    ...(typeof task['instructions'] === 'string' && task['instructions'] !== ''
      ? { instructions: task['instructions'] }
      : {}),
    ...(strings(task['tdd_checklist']).length > 0 ? { tdd_checklist: strings(task['tdd_checklist']) } : {}),
    ...(strings(task['acceptance_criteria']).length > 0
      ? { acceptance_criteria: strings(task['acceptance_criteria']) }
      : {}),
    ...(typeof task['drift_policy'] === 'string' && task['drift_policy'] !== ''
      ? { drift_policy: task['drift_policy'] }
      : {}),
    ...(typeof task['assignee'] === 'string' && task['assignee'] !== '' ? { assignee: task['assignee'] } : {}),
    ...(Array.isArray(task['dependsOn']) &&
    task['dependsOn'].every((d) => typeof d === 'string') &&
    task['dependsOn'].length > 0
      ? { dependsOn: task['dependsOn'] as ReadonlyArray<string> }
      : {}),
    ...(Array.isArray(task['claims']) && task['claims'].every((c) => typeof c === 'string') && task['claims'].length > 0
      ? { claims: task['claims'] as ReadonlyArray<string> }
      : {}),
    // `done` is stored only when true, so an open task's frontmatter is byte-identical to before (D1).
    ...(task['done'] === true ? { done: true } : {})
  })),
  ...(typeof value['id'] === 'string' && value['id'] !== '' ? { id: value['id'] } : {}),
  ...(strings(value['deliverables']).length > 0 ? { deliverables: strings(value['deliverables']) } : {}),
  ...(strings(value['dependencies']).length > 0 ? { dependencies: strings(value['dependencies']) } : {}),
  // `acceptance` is stored only when true, so an absent flag round-trips as absent.
  ...(value['acceptance'] === true ? { acceptance: true } : {})
})

/** One decision the Planner needs from the user, as `design.md` holds it. */
const decisionFrom = (value: Record<string, unknown>): PlannerDecision => ({
  question: String(value['question'] ?? ''),
  options: strings(value['options']),
  recommendation: String(value['recommendation'] ?? '')
})

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

/** `design.md`: the record in the frontmatter; the goal, the summary and the decisions for the user below it. */
export const renderDesignMd = (design: Design): string => {
  const body: Array<string> = [`# ${design.goal}`, '', '## Summary', '', design.summary, '']
  if (design.decisions.length > 0) {
    body.push('## Decisions for the user', '')
    design.decisions.forEach((decision, i) => {
      body.push(`${i + 1}. ${decision.question}`)
      for (const option of decision.options) body.push(`   - ${option}`)
      body.push(`   - Recommended: ${decision.recommendation}`, '')
    })
  }
  if (design.brief !== undefined) body.push(`Brief: ${design.brief}`, '')
  return markdown({ ...design, interfaces: undefined, phases: undefined }, body.join('\n'))
}

/** `interfaces.md`: the interfaces in the frontmatter; one section each below it, with the signature. */
export const renderInterfacesMd = (design: Design): string => {
  const body: Array<string> = ['# Interfaces', '']
  for (const iface of design.interfaces) {
    body.push(
      `## ${iface.name}`,
      '',
      `- File: ${iface.path === '' ? '(none)' : `${iface.new ? 'new: ' : ''}${iface.path}`}`
    )
    if (iface.callers !== undefined) body.push(`- Callers at the head: ${iface.callers}`)
    if (iface.rules.length > 0) body.push(`- Held to: ${iface.rules.join(', ')}`)
    body.push('', '```ts', iface.signature, '```', '')
  }
  return markdown({ interfaces: design.interfaces }, body.join('\n'))
}

/** `tasks.md`: the phases and tasks in the frontmatter; the checklist below it, with the assignment when it is there. */
export const renderTasksMd = (design: Design): string => {
  const body: Array<string> = ['# Tasks', '']
  for (const phase of design.phases) {
    body.push(`## ${phase.name}`, '', phase.goal, '')
    for (const task of phase.tasks) {
      const assigned = typeof task.assignee === 'string' && task.assignee !== ''
      body.push(
        `- [${task.done === true ? 'x' : ' '}] ${task.id} ${task.title}${assigned ? ` — ${task.assignee}` : ''}`
      )
      for (const p of task.paths) body.push(`  - ${p.new ? 'new: ' : ''}\`${p.path}\``)
      if (task.dependsOn !== undefined && task.dependsOn.length > 0) {
        body.push(`  - depends on: ${task.dependsOn.join(', ')}`)
      }
      if (task.claims !== undefined && task.claims.length > 0) {
        body.push(`  - serves: ${task.claims.join(', ')}`)
      }
    }
    body.push('')
  }
  return markdown({ phases: design.phases }, body.join('\n'))
}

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

/** Reads one file's frontmatter, or says which file could not be read. */
const readFrontmatter = (
  file: string,
  named: string
): { readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly message: string } => {
  const text = readText(file)
  if (text === undefined) return { ok: false, message: `${named} is not there` }
  const split = splitFrontmatter(text)
  if (split === undefined || !isRecord(split.data))
    return { ok: false, message: `${named} has no readable frontmatter` }
  return { ok: true, data: split.data }
}

/** Reads a design by id. An id that is not an id, a folder that is not there, or a file that does not read is a message naming it. */
export const readDesign = (root: string, id: string): DesignRead => {
  if (!DESIGN_ID.test(id)) return { ok: false, message: `"${id}" is not a design id (d_ and twelve hex characters)` }
  const dir = designDir(root, id)
  if (!existsSync(dir)) return { ok: false, message: `no design ${id} under the krudo root` }
  const head = readFrontmatter(join(dir, 'design.md'), `krudo/designs/${id}/design.md`)
  if (!head.ok) return head
  const iface = readFrontmatter(join(dir, 'interfaces.md'), `krudo/designs/${id}/interfaces.md`)
  if (!iface.ok) return iface
  const tasks = readFrontmatter(join(dir, 'tasks.md'), `krudo/designs/${id}/tasks.md`)
  if (!tasks.ok) return tasks
  // A manual edit must never be silently resolved one way: with both keys krudo cannot guess which list is meant.
  if ('phases' in tasks.data && 'milestones' in tasks.data) {
    return {
      ok: false,
      message: `krudo/designs/${id}/tasks.md holds both phases and milestones; krudo reads phases`
    }
  }
  const d = head.data
  const state = d['state']
  if (state !== 'proposed' && state !== 'shape-agreed' && state !== 'tasks-agreed' && state !== 'agreed') {
    return {
      ok: false,
      message: `krudo/designs/${id}/design.md has no state krudo knows (proposed, shape-agreed, tasks-agreed, agreed)`
    }
  }
  return {
    ok: true,
    design: {
      id,
      goal: String(d['goal'] ?? ''),
      ...(typeof d['brief'] === 'string' ? { brief: d['brief'] } : {}),
      openedAt: String(d['openedAt'] ?? ''),
      baseCommit: String(d['baseCommit'] ?? 'none'),
      source: d['source'] === 'import' ? 'import' : 'planner',
      state,
      summary: String(d['summary'] ?? ''),
      decisions: records(d['decisions']).map(decisionFrom),
      interfaces: records(iface.data['interfaces']).map(interfaceFrom),
      phases: records(tasks.data['phases']).map(phaseFrom)
    }
  }
}

/** Writes a design's three markdown files atomically each. The folder is created when absent. */
export const saveDesign = (root: string, design: Design): string => {
  const dir = designDir(root, design.id)
  mkdirSync(dir, { recursive: true })
  const write = (file: string, text: string): void => {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  }
  write(join(dir, 'design.md'), renderDesignMd(design))
  write(join(dir, 'interfaces.md'), renderInterfacesMd(design))
  write(join(dir, 'tasks.md'), renderTasksMd(design))
  return dir
}

/**
 * Reads a design's agreed rules. `absent` when the design has no
 * `rules.yaml` yet — the caller tells nothing-to-agree from an empty
 * agreement — a message naming the file when it does not parse, holds an
 * entry without an id or a text, or repeats an id, and the rules otherwise.
 * Both `{ rules: [...] }` and a bare list of `{ id, text }` read the same.
 */
export const readDesignRules = (root: string, id: string): DesignRulesRead => {
  const named = designRulesFile(id)
  const text = readText(join(designDir(root, id), 'rules.yaml'))
  if (text === undefined) return { ok: true, absent: true }
  let parsed: unknown
  try {
    parsed = parseYaml(text)
  } catch {
    return { ok: false, message: `${named} is not readable YAML` }
  }
  const raw = isRecord(parsed) && Array.isArray(parsed['rules']) ? parsed['rules'] : parsed
  if (!Array.isArray(raw)) return { ok: false, message: `${named} holds no list of rules` }
  const rules: Array<DesignRule> = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!isRecord(entry)) return { ok: false, message: `${named} holds a rule that is not a record of { id, text }` }
    const ruleId = typeof entry['id'] === 'string' ? entry['id'] : ''
    const ruleText = typeof entry['text'] === 'string' ? entry['text'] : ''
    if (ruleId === '') return { ok: false, message: `${named} holds a rule with no id` }
    if (ruleText === '') return { ok: false, message: `${named} holds a rule "${ruleId}" with no text` }
    if (seen.has(ruleId)) return { ok: false, message: `${named}: rule id "${ruleId}" is used twice` }
    seen.add(ruleId)
    rules.push({ id: ruleId, text: ruleText })
  }
  return { ok: true, rules }
}

/** Writes a design's `rules.yaml` atomically, as `{ rules: [...] }`. The folder is created when absent. Returns the path. */
export const saveDesignRules = (root: string, id: string, rules: ReadonlyArray<DesignRule>): string => {
  const dir = designDir(root, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rules.yaml')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, stringifyYaml(JSON.parse(JSON.stringify({ rules })) as Record<string, unknown>), 'utf8')
  renameSync(tmp, file)
  return file
}

/**
 * Ticks the named tasks of a design's checklist (D1): a change that delivered
 * them was agreed. Only `tasks.md` is written — the checklist lives there
 * alone, so `design.md` and `interfaces.md` keep their bytes. An id the design
 * does not have is a message and nothing is written.
 */
export const tickTasks = (
  root: string,
  id: string,
  ids: ReadonlyArray<string>
): { readonly ok: true; readonly ticked: ReadonlyArray<string> } | { readonly ok: false; readonly message: string } => {
  const read = readDesign(root, id)
  if (!read.ok) return read
  const wanted = new Set(ids)
  const known = read.design.phases.flatMap((phase) => phase.tasks.map((task) => task.id))
  const missing = [...wanted].filter((task) => !known.includes(task))
  if (missing.length > 0) {
    return {
      ok: false,
      message: `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not a task of design ${id}`
    }
  }
  const file = join(designDir(root, id), 'tasks.md')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(
    tmp,
    renderTasksMd({
      ...read.design,
      phases: read.design.phases.map((phase) => ({
        ...phase,
        tasks: phase.tasks.map((task) => (wanted.has(task.id) ? { ...task, done: true } : task))
      }))
    }),
    'utf8'
  )
  renameSync(tmp, file)
  return { ok: true, ticked: ids }
}

/**
 * Ticks the named tasks of a design's checklist and, when the tick succeeded,
 * appends one `delivered` decision to the ledger naming the change and the
 * tasks it ticked. A ticked delivery never goes unrecorded: a failed tick
 * appends nothing. The two writes are not one transaction — the tick is the
 * fact, the ledger line is its record.
 */
export const tickAndRecord = (
  root: string,
  id: string,
  ids: ReadonlyArray<string>,
  decision: DesignDecision
): { readonly ok: true; readonly ticked: ReadonlyArray<string> } | { readonly ok: false; readonly message: string } => {
  const result = tickTasks(root, id, ids)
  if (!result.ok) return result
  record(root, id, decision)
  return result
}

/** The last gate run of a design; undefined when there is none or it does not read. */
export const readGateRun = (root: string, id: string): GateRun | undefined => {
  const text = readText(join(designDir(root, id), 'findings.json'))
  if (text === undefined) return undefined
  try {
    const parsed = JSON.parse(text) as GateRun
    return isRecord(parsed) && Array.isArray(parsed.items) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Writes the last gate run to `findings.json`, atomically. */
export const saveGateRun = (root: string, id: string, run: GateRun): string => {
  const file = join(designDir(root, id), 'findings.json')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(run, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return file
}

/** Appends one decision to `decisions.jsonl`. The file is only ever appended to (L1). */
export const record = (root: string, id: string, decision: DesignDecision): void => {
  const dir = designDir(root, id)
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'decisions.jsonl'), JSON.stringify(decision) + '\n', 'utf8')
}

/** Every decision recorded on a design, in order; a line that does not read is left out. */
export const decisionsOf = (root: string, id: string): ReadonlyArray<DesignDecision> => {
  const text = readText(join(designDir(root, id), 'decisions.jsonl'))
  if (text === undefined) return []
  const out: Array<DesignDecision> = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as DesignDecision
      if (isRecord(parsed) && typeof parsed['decision'] === 'string') out.push(parsed)
    } catch {
      // A line that is not JSON counts as none.
    }
  }
  return out
}

/** One design as `design list` names it. */
export interface DesignSummary {
  readonly id: string
  readonly goal: string
  readonly state: DesignState
  readonly brief?: string | undefined
  readonly openedAt: string
  /** What to do next, as a command. */
  readonly next: string
  /** How many of the design's tasks are done, and how many there are (D1): the checklist's progress. */
  readonly tasks: { readonly done: number; readonly total: number }
}

/** What a design waits for, as a command. */
export const nextOf = (design: Pick<Design, 'id' | 'state'>): string => {
  switch (design.state) {
    case 'proposed':
      return `krudo feature agree ${design.id} shape`
    case 'shape-agreed':
      return `krudo feature agree ${design.id} tasks`
    case 'tasks-agreed':
      return `krudo feature agree ${design.id} shape`
    case 'agreed':
      return `krudo feature review ${design.id}`
  }
}

/** A folder under `krudo/designs/` that is not a design. */
export interface InvalidDesign {
  readonly path: string
  readonly reason: string
}

/** Every design under the krudo root, newest first; a folder that cannot be read is named with the reason, never fatal to the others. */
export const listDesigns = (
  root: string
): { readonly designs: ReadonlyArray<DesignSummary>; readonly invalid: ReadonlyArray<InvalidDesign> } => {
  const dir = designsDir(root)
  if (!existsSync(dir)) return { designs: [], invalid: [] }
  const designs: Array<DesignSummary> = []
  const invalid: Array<InvalidDesign> = []
  for (const name of readdirSync(dir).sort()) {
    const read = readDesign(root, name)
    if (!read.ok) {
      invalid.push({ path: `krudo/designs/${name}`, reason: read.message })
      continue
    }
    designs.push({
      id: read.design.id,
      goal: read.design.goal,
      state: read.design.state,
      ...(read.design.brief !== undefined ? { brief: read.design.brief } : {}),
      openedAt: read.design.openedAt,
      next: nextOf(read.design),
      tasks: {
        done: read.design.phases.reduce(
          (done, phase) => done + phase.tasks.filter((task) => task.done === true).length,
          0
        ),
        total: read.design.phases.reduce((total, phase) => total + phase.tasks.length, 0)
      }
    })
  }
  designs.sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.id.localeCompare(b.id))
  invalid.sort((a, b) => a.path.localeCompare(b.path))
  return { designs, invalid }
}
