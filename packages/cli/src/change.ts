import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import {
  buildContext,
  explainer,
  renderExplainerInput,
  renderReviewerInput,
  renderSummarizerInput,
  reviewer,
  runRole,
  summarizer,
  type ChangeFile,
  type ContextLayers,
  type ExplainerInput,
  type ModelPort,
  type Proposal,
  type ReviewerInput,
  type Role,
  type RuleOverride,
  type SummarizerInput
} from '@krudo/agents'
import { howSent, forTheUser, AGENT_AGREE_NEXT, agentAgreeDiagnostics } from './agree.js'
import { type Brief } from './briefstore.js'
import {
  type ChangeGateName,
  type ChangeGateStatus,
  type ChangeItem,
  type ChangeRawItem,
  type ChangeRecord,
  type RoleEffort,
  type RoleEfforts,
  type ChangeReview,
  type ChangeState,
  type ChangeSummary,
  type ClaimsVerdict,
  type ContractStatus,
  type InvalidChange,
  type Target,
  changeFile,
  listChanges,
  newChangeId,
  readChange,
  readRun,
  record,
  saveRun,
  saveSummary,
  saveTarget
} from './changestore.js'
import { resolveTarget, runChangeGates } from './changegates.js'
import { type Coverage, type Source, coverageLine } from './codefacts.js'
import { type Command, err, messageOf, UsageError } from './command.js'
import { actorOf, briefOf, prepareRoot, type Prepared } from './prepared.js'
import { loadRules, numberItems, openItems, type AskFn } from './designgates.js'
import {
  readDesign,
  tickAndRecord,
  type Design,
  type DesignRule,
  type PassOver,
  deliveredTasksOf,
  decisionsOf,
  readDesignRules
} from './designstore.js'
import { ask as askEvidence } from './evidencefacts.js'
import { gh, type GhPort } from './github.js'
import { canonical, changedLines, codeRoot, diffByFile, revParse } from './gitrev.js'
import { pairPass, readReasonFile, vacuousReason } from './pass.js'
import { modelPort as realPort } from './roleport.js'
import { treeAt } from './rulelint.js'
import { boundSkill, withSkill } from './skillfiles.js'
import { bad, caution, good, head, quiet } from './style.js'
import { emit, type Verb, type VerbContext, type VerbResult } from './verb.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** What the seven verbs need from outside this file: the role runner and its port, the question the gates ask the sources, and the GitHub CLI. */
export interface ChangeDeps {
  readonly runRole: typeof runRole
  readonly modelPort: ModelPort
  readonly ask: AskFn
  readonly gh: GhPort
  /** The delivery recorder, injectable so a test can fault the write; the real tickAndRecord — the tick and the design's ledger line — is the default. */
  readonly tickFn?: typeof tickAndRecord
}

/** The design and the brief a change is linked to, by id, and the tasks it delivers (D1). */
export interface Links {
  readonly design?: string | undefined
  readonly brief?: string | undefined
  readonly delivers?: ReadonlyArray<string> | undefined
}

/** A gate's standing in one run. */
export interface GateStanding {
  readonly gate: ChangeGateName
  readonly status: ChangeGateStatus
}

/** What `change open` and `change lint` answer: the change and what the gates said. */
export interface ChangeGatesResult {
  readonly change: string
  readonly state: ChangeState
  readonly target: Target
  readonly links: Links
  /** The head the gates ran at. */
  readonly revision: string
  readonly gates: ReadonlyArray<GateStanding>
  readonly items: ReadonlyArray<ChangeItem>
  readonly contract: ReadonlyArray<ContractStatus>
  readonly claims: ClaimsVerdict | undefined
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  /** The folder written; empty for `change lint`, which writes nothing. */
  readonly report: string
}

/** What `change list` answers. */
export interface ChangeListResult {
  readonly changes: ReadonlyArray<ChangeSummary>
  readonly invalid: ReadonlyArray<InvalidChange>
  readonly next: string
  /** A list writes nothing. */
  readonly report: ''
}

/** What `change review` answers. */
export interface ChangeReviewResult extends ChangeGatesResult {
  readonly summary: string
  readonly digest: ReadonlyArray<{ readonly path: string; readonly digest: string }>
  readonly findings: ChangeReview['findings']
  /** How many times each role was asked, and for how long. Absent when no role was asked. */
  readonly effort?: RoleEfforts | undefined
}

/** What `change ask` answers. */
export interface ChangeAskResult {
  readonly change: string
  readonly state: ChangeState
  readonly revision: string
  readonly question: string
  readonly at: { readonly path: string; readonly from: number; readonly to: number }
  /** The quoted lines at the head. */
  readonly quote: string
  readonly relation: 'matches' | 'conflicts' | 'outside'
  readonly answer: string
  readonly citations: ReadonlyArray<{ readonly path: string; readonly line: number }>
  readonly contract: Links
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  /** A question writes nothing. */
  readonly report: ''
}

/** What `change agree` answers. */
export interface ChangeAgreeResult {
  readonly change: string
  readonly agreed: boolean
  readonly state: ChangeState
  readonly items: ReadonlyArray<ChangeItem>
  readonly gates: ReadonlyArray<GateStanding>
  /** The items passed over in this call, when any were. */
  readonly passed: ReadonlyArray<{ readonly n: number; readonly reason: string }> | undefined
  /** The review the agreement rests on. */
  readonly review: { readonly at: string; readonly revision: string; readonly findings: number } | undefined
  /** With `--post`: whether the decision reached the pull request. */
  readonly posted: boolean | undefined
  /** Why it did not, when it did not. */
  readonly postError: string | undefined
  /** The delivered tasks the agreement ticked in the design's checklist, when it named any and the tick was written. */
  readonly ticked?: ReadonlyArray<string> | undefined
  /** Why no task was ticked, when none was: the agreement stands, and the message names the file to tick by hand. */
  readonly tickError?: string | undefined
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  /** Set when the call was an agent's: the agreement is refused (R9), nothing is written. */
  readonly blocked?: true | undefined
  readonly next: string
  readonly report: string
}

/** What `change reject` answers. */
export interface ChangeRejectResult {
  readonly change: string
  readonly state: 'rejected'
  readonly reason: string
  readonly posted: boolean | undefined
  readonly postError: string | undefined
  /** Set when the call was an agent's: the rejection is refused (R9), nothing is written. */
  readonly blocked?: true | undefined
  readonly next: string
  readonly report: string
}

/** The seven verbs of the `change` noun. */
export interface ChangeVerbs {
  readonly open: Verb<ChangeGatesResult>
  readonly list: Verb<ChangeListResult>
  readonly lint: Verb<ChangeGatesResult>
  readonly review: Verb<ChangeReviewResult>
  readonly ask: Verb<ChangeAskResult>
  readonly agree: Verb<ChangeAgreeResult>
  readonly reject: Verb<ChangeRejectResult>
}

/** A gate run as the verbs use it: the target it ran over, its items numbered with every pass-over applied. */
interface Run {
  readonly target: Target
  readonly revision: string
  readonly gates: ReadonlyArray<GateStanding>
  readonly items: ReadonlyArray<ChangeItem>
  readonly raw: ReadonlyArray<ChangeRawItem>
  readonly contract: ReadonlyArray<ContractStatus>
  readonly claims: ClaimsVerdict | undefined
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  readonly passedOver: ReadonlyArray<PassOver>
  /** The last review, when there was one. */
  readonly review: ChangeReview | undefined
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface Parsed {
  readonly root: string | undefined
  readonly design: string | undefined
  readonly brief: string | undefined
  readonly delivers: string | undefined
  /** The raw pass values from the command line, before pairing. */
  readonly pass: ReadonlyArray<string>
  /** The raw reason values from the command line, in the order given. */
  readonly reason: ReadonlyArray<string>
  /** The file whose lines replace the command line's reasons, when given. */
  readonly reasonFile: string | undefined
  readonly at: string | undefined
  readonly post: boolean
  /** An explicit --agent: the caller disqualifying itself under R9. */
  readonly agent: boolean
  readonly positionals: ReadonlyArray<string>
  readonly help: boolean
}

/** Parses the arguments the change verbs take between them. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        design: { type: 'string' },
        brief: { type: 'string' },
        delivers: { type: 'string' },
        pass: { type: 'string', multiple: true },
        reason: { type: 'string', multiple: true },
        'reason-file': { type: 'string' },
        at: { type: 'string' },
        post: { type: 'boolean' },
        agent: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    })
    return {
      root: values.root,
      design: values.design,
      brief: values.brief,
      delivers: values.delivers,
      pass: values.pass ?? [],
      reason: values.reason ?? [],
      reasonFile: values['reason-file'],
      at: values.at,
      post: values.post ?? false,
      agent: values.agent ?? false,
      positionals,
      help: values.help ?? false
    }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

const noTarget: Target = {
  given: '',
  kind: 'range',
  base: 'none',
  head: 'none',
  baseLabel: '',
  headLabel: '',
  files: [],
  pullRequest: undefined
}

const emptyGates = (): ChangeGatesResult => ({
  change: '',
  state: 'opened',
  target: noTarget,
  links: {},
  revision: 'none',
  gates: [],
  items: [],
  contract: [],
  claims: undefined,
  coverage: [],
  sources: [],
  next: '',
  report: ''
})

const emptyReview = (): ChangeReviewResult => ({ ...emptyGates(), summary: '', digest: [], findings: [] })

const emptyList: ChangeListResult = { changes: [], invalid: [], next: '', report: '' }

const emptyAsk = (): ChangeAskResult => ({
  change: '',
  state: 'opened',
  revision: 'none',
  question: '',
  at: { path: '', from: 0, to: 0 },
  quote: '',
  relation: 'outside',
  answer: '',
  citations: [],
  contract: {},
  sources: [],
  next: '',
  report: ''
})

const emptyAgree = (): ChangeAgreeResult => ({
  change: '',
  agreed: false,
  state: 'opened',
  items: [],
  gates: [],
  passed: undefined,
  review: undefined,
  posted: undefined,
  postError: undefined,
  coverage: [],
  sources: [],
  next: '',
  report: ''
})

const emptyReject = (): ChangeRejectResult => ({
  change: '',
  state: 'rejected',
  reason: '',
  posted: undefined,
  postError: undefined,
  next: '',
  report: ''
})

/** `--delivers` on a verb other than open: the record is made once, when the change is opened (D1). */
const strayDelivers = (parsed: Parsed): string | undefined =>
  parsed.delivers === undefined
    ? undefined
    : '--delivers belongs to krudo change open: it records the tasks a change delivers, when the change is opened'

/** `--design`/`--brief` on a verb other than open: the links are made once, when the change is opened (D1). */
const strayLinks = (parsed: Parsed): string | undefined => {
  if (parsed.design !== undefined)
    return '--design belongs to krudo change open: it links the change to a design when the change is opened'
  if (parsed.brief !== undefined)
    return '--brief belongs to krudo change open: it links the change to a brief when the change is opened'
  return undefined
}

const usage = <R>(empty: R, message: string): VerbResult<R> => ({
  exit: 2,
  result: empty,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

const short = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

/** How much of one file's hunks a role is given, and of the whole diff: a huge diff is described by its shape, not carried whole. */
const FILE_CAP = 20_000
const DIFF_CAP = 200_000

/** `path:line` or `path:line-line`, as `--at` takes it. */
const PASSAGE = /^(.+?):(\d+)(?:-(\d+))?$/

/**
 * The task ids `--delivers` names, checked against the linked design before
 * anything is written and before any gate runs (D1). A repeated id is refused,
 * not collapsed: the list is the change's word about what it delivers, and a
 * word said twice is a mistake, not an emphasis.
 */
const deliversOf = (
  parsed: Parsed,
  design: Design | undefined
):
  | { readonly ok: true; readonly delivers: ReadonlyArray<string> | undefined }
  | { readonly ok: false; readonly message: string } => {
  if (parsed.delivers === undefined) return { ok: true, delivers: undefined }
  if (design === undefined)
    return { ok: false, message: '--delivers needs --design: name the design whose tasks the change delivers' }
  const ids = parsed.delivers.split(',').map((id) => id.trim())
  if (ids.some((id) => id === ''))
    return { ok: false, message: '--delivers takes comma-separated task ids: --delivers T1,T3' }
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) return { ok: false, message: `--delivers names ${id} twice` }
    seen.add(id)
  }
  const known = new Set(design.phases.flatMap((phase) => phase.tasks.map((task) => task.id)))
  const unknown = ids.find((id) => !known.has(id))
  if (unknown !== undefined) {
    const all = [...known].join(', ')
    return {
      ok: false,
      message: `${unknown} is not a task of design ${design.id}${all === '' ? '' : ` (its tasks: ${all})`}`
    }
  }
  return { ok: true, delivers: ids }
}

// ---------------------------------------------------------------------------
// makeChange
// ---------------------------------------------------------------------------

/** Builds the seven `change` verbs over a role runner, its port, the gates' question and the GitHub CLI; a test scripts all four. */
export const makeChange = (deps: ChangeDeps): ChangeVerbs => {
  const { runRole, modelPort, ask, gh } = deps

  /** A design by id under a krudo root, or the message that it is not there. */
  const designOf = (
    root: string,
    id: string
  ): { readonly ok: true; readonly design: Design } | { readonly ok: false; readonly message: string } => {
    const read = readDesign(root, id)
    return read.ok ? { ok: true, design: read.design } : { ok: false, message: `no design ${id} under the krudo root` }
  }

  /** What the design and the brief ids name; a message stops the verb before anything is written. */
  const linksOf = async (
    root: string,
    designId: string | undefined,
    briefId: string | undefined
  ): Promise<
    | { readonly ok: true; readonly design: Design | undefined; readonly brief: Brief | undefined }
    | { readonly ok: false; readonly message: string }
  > => {
    let design: Design | undefined
    if (designId !== undefined) {
      const found = designOf(root, designId)
      if (!found.ok) return found
      design = found.design
    }
    let brief: Brief | undefined
    if (briefId !== undefined) {
      const found = await briefOf(root, briefId)
      if (!found.ok) return found
      brief = found.brief
    }
    return { ok: true, design, brief }
  }

  /** Reads a change by id where the command ran, with what its gates need. */
  const load = async (
    cwd: string,
    parsed: Parsed,
    id: string
  ): Promise<
    | {
        readonly ok: true
        readonly change: ChangeRecord
        readonly prepared: Prepared
        readonly design: Design | undefined
        readonly brief: Brief | undefined
      }
    | { readonly ok: false; readonly message: string }
  > => {
    const prepared = await prepareRoot(cwd, parsed.root)
    if (!prepared.ok) return prepared
    const read = readChange(prepared.root, id)
    if (!read.ok) return read
    const rules = loadRules(prepared.root)
    if (!rules.ok) return rules
    const linked = await linksOf(prepared.root, read.change.design, read.change.brief)
    if (!linked.ok) return linked
    return { ok: true, change: read.change, prepared, design: linked.design, brief: linked.brief }
  }

  /** Resolves the target again and runs the gates, with every pass-over the change remembers. */
  const run = async (
    change: ChangeRecord,
    prepared: Prepared,
    design: Design | undefined,
    brief: Brief | undefined,
    withReview: boolean
  ): Promise<{ readonly ok: true; readonly run: Run } | { readonly ok: false; readonly message: string }> => {
    const resolved = await resolveTarget(prepared.root, change.target.given, gh)
    if (!resolved.ok) return resolved
    const last = readRun(prepared.root, change.id)
    const gates = await runChangeGates({
      root: prepared.root,
      changeId: change.id,
      target: resolved.target,
      design,
      delivers: change.delivers,
      brief,
      review: last?.review,
      withReview,
      configured: prepared.configured,
      languages: prepared.languages,
      ask
    })
    if (!gates.ok) return gates
    return {
      ok: true,
      run: {
        ...gates,
        target: resolved.target,
        raw: gates.items,
        items: numberItems(gates.items, last?.passedOver ?? []),
        passedOver: last?.passedOver ?? [],
        review: last?.review
      }
    }
  }

  const linksView = (change: ChangeRecord): Links => ({
    ...(change.design === undefined ? {} : { design: change.design }),
    ...(change.brief === undefined ? {} : { brief: change.brief }),
    ...(change.delivers === undefined ? {} : { delivers: change.delivers })
  })

  /** What a run is written as. */
  const writeRun = (
    root: string,
    id: string,
    at: string,
    run: Run,
    items: ReadonlyArray<ChangeItem>,
    passedOver: ReadonlyArray<PassOver>,
    review: ChangeReview | undefined
  ): void => {
    saveRun(root, id, {
      at,
      revision: run.revision,
      gates: run.gates,
      items,
      contract: run.contract,
      claims: run.claims,
      coverage: run.coverage,
      sources: run.sources,
      passedOver,
      review
    })
  }

  /** What a change with open items waits for, as the verbs say it. */
  const nextFor = (id: string, run: Run, reviewed: boolean): string => {
    const open = openItems(run.items)
    if (open.length === 0) return reviewed ? `krudo change agree ${id}` : `krudo change review ${id}`
    if (open.every((item) => item.gate === 'review')) return `krudo change review ${id}`
    return `Fix what the gates named, or pass items over with krudo change agree ${id} --pass <n>[,<n>...] --reason "<why>"; then krudo change review ${id}.`
  }

  const gatesResult = (change: ChangeRecord, run: Run, next: string, report: string): ChangeGatesResult => ({
    change: change.id,
    state: change.state,
    target: run.target,
    links: linksView(change),
    revision: run.revision,
    gates: run.gates,
    items: run.items,
    contract: run.contract,
    claims: run.claims,
    coverage: run.coverage,
    sources: run.sources,
    next,
    report
  })

  /** The role's prompt: the role with its bound skill and the project rules, then what it was given. */
  const promptOf = <I, O>(prepared: Prepared, role: Role<I, O>, input: I, render: (input: I) => string): string => {
    const agentsMd = join(prepared.root, 'krudo', 'AGENTS.md')
    const projectRules = existsSync(agentsMd) ? readFileSync(agentsMd, 'utf8').trim() || undefined : undefined
    const skill = boundSkill(prepared.config?.skills, role.name, prepared.root)
    const overrides: ReadonlyArray<RuleOverride> = (prepared.config?.ruleOverrides ?? []).map((r) => ({
      rule: r.rule,
      reason: r.reason
    }))
    const layers: ContextLayers = {
      role: skill === undefined ? role.instructions : withSkill(role.instructions, skill),
      projectRules
    }
    return `${buildContext(layers, overrides)}\n\n${render(input)}`
  }

  /** The files of the diff as the roles read them: their hunks, capped, and their length at the head. */
  const filesFor = (root: string, target: Target): ReadonlyArray<ChangeFile> => {
    const sections = diffByFile(root, target.base, target.head)
    const tree = treeAt(root, target.head)
    let budget = DIFF_CAP
    return target.files.map((file) => {
      const hunks = sections.get(file.path) ?? ''
      const kept = hunks.slice(0, Math.max(0, Math.min(FILE_CAP, budget)))
      budget -= kept.length
      const text = file.status === 'D' ? undefined : tree.read(file.path)
      return {
        path: file.path,
        status: file.status,
        ...(text === undefined ? {} : { lines: countLines(text) }),
        ...(kept === '' ? {} : { diff: kept })
      }
    })
  }

  /** Whether `--post` can be honoured: it needs an open pull request. */
  const postable = (target: Target): string | undefined => {
    if (target.kind !== 'pr') return `--post needs a pull request: the target is ${target.given}`
    const state = target.pullRequest?.state
    if (state !== 'OPEN')
      return `--post needs an open pull request: ${target.given} is ${state === undefined ? 'not open' : state}`
    return undefined
  }

  /** Sends the user's decision to the pull request and records that it took. */
  const post = async (
    root: string,
    id: string,
    target: Target,
    context: VerbContext | undefined,
    decision: 'approve' | 'request-changes',
    body: string
  ): Promise<{ readonly posted: boolean; readonly postError: string | undefined }> => {
    const pull = target.pullRequest
    if (pull === undefined) return { posted: false, postError: 'the target names no pull request' }
    const sent = await gh(
      ['pr', 'review', String(pull.number), decision === 'approve' ? '--approve' : '--request-changes', '--body', body],
      root
    )
    if (!sent.ok) return { posted: false, postError: sent.message }
    record(root, id, {
      at: new Date().toISOString(),
      actor: actorOf(root),
      channel: howSent(context),
      decision: 'posted',
      reason: decision,
      targets: [target.given]
    })
    return { posted: true, postError: undefined }
  }

  // ----- change open -----------------------------------------------------

  const openVerb: Verb<ChangeGatesResult> = {
    name: 'change_open',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyGates(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyGates(), text: openHelp, diagnostics: [] }
      const [given, ...rest] = parsed.positionals
      if (given === undefined || rest.length > 0) {
        return usage(emptyGates(), 'change open takes one target: pr:<n>, branch:<name> or <a>..<b>')
      }
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyGates(), prepared.message)
      const rules = loadRules(prepared.root)
      if (!rules.ok) return usage(emptyGates(), rules.message)
      const linked = await linksOf(prepared.root, parsed.design, parsed.brief)
      if (!linked.ok) return usage(emptyGates(), linked.message)
      // D1: what the change delivers is checked before anything is written and before any gate runs.
      const delivers = deliversOf(parsed, linked.design)
      if (!delivers.ok) return usage(emptyGates(), delivers.message)
      const resolved = await resolveTarget(prepared.root, given, gh)
      if (!resolved.ok) return usage(emptyGates(), resolved.message)
      // No model is in any of this (C13): the gates read the tree, the rules and the sources.
      const id = newChangeId()
      const gates = await runChangeGates({
        root: prepared.root,
        changeId: id,
        target: resolved.target,
        design: linked.design,
        delivers: delivers.delivers,
        brief: linked.brief,
        review: undefined,
        withReview: false,
        configured: prepared.configured,
        languages: prepared.languages,
        ask
      })
      if (!gates.ok) return usage(emptyGates(), gates.message)
      const now = new Date().toISOString()
      const change: ChangeRecord = {
        id,
        openedAt: now,
        state: 'opened',
        target: resolved.target,
        design: linked.design?.id,
        brief: linked.brief?.id,
        ...(delivers.delivers === undefined ? {} : { delivers: delivers.delivers })
      }
      const run: Run = {
        ...gates,
        target: resolved.target,
        raw: gates.items,
        items: numberItems(gates.items, []),
        passedOver: [],
        review: undefined
      }
      saveTarget(prepared.root, change)
      record(prepared.root, id, {
        at: now,
        actor: actorOf(prepared.root),
        channel: howSent(context),
        decision: 'opened',
        targets: [resolved.target.given]
      })
      writeRun(prepared.root, id, now, run, run.items, [], undefined)
      const open = openItems(run.items).length > 0
      const result = gatesResult(
        change,
        run,
        open ? `Fix what the gates named, then run krudo change lint ${id}` : `krudo change review ${id}`,
        `krudo/changes/${id}/`
      )
      return { exit: open ? 1 : 0, result, text: gatesText(result), diagnostics: [] }
    }
  }

  // ----- change list -----------------------------------------------------

  const listVerb: Verb<ChangeListResult> = {
    name: 'change_list',
    run: async (args, cwd) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyList, messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyList, text: listHelp, diagnostics: [] }
      const strays = strayDelivers(parsed) ?? strayLinks(parsed)
      if (strays !== undefined) return usage(emptyList, strays)
      if (parsed.positionals.length > 0) return usage(emptyList, 'change list takes no argument')
      const listed = listChanges(canonical(codeRoot(canonical(cwd), parsed.root)))
      const result: ChangeListResult = {
        ...listed,
        report: '',
        next: listed.changes.length > 0 ? listed.changes[0]!.next : 'Open a change with krudo change open <target>.'
      }
      return { exit: 0, result, text: listText(result), diagnostics: [] }
    }
  }

  // ----- change lint -----------------------------------------------------

  const lintVerb: Verb<ChangeGatesResult> = {
    name: 'change_lint',
    run: async (args, cwd) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyGates(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyGates(), text: lintHelp, diagnostics: [] }
      const lintStrays = strayDelivers(parsed) ?? strayLinks(parsed)
      if (lintStrays !== undefined) return usage(emptyGates(), lintStrays)
      if (parsed.positionals.length !== 1) return usage(emptyGates(), 'change lint takes one change id')
      const loaded = await load(cwd, parsed, parsed.positionals[0]!)
      if (!loaded.ok) return usage(emptyGates(), loaded.message)
      const ran = await run(loaded.change, loaded.prepared, loaded.design, loaded.brief, true)
      if (!ran.ok) return usage(emptyGates(), ran.message)
      const open = openItems(ran.run.items).length > 0
      // A lint writes nothing (decision 9): its report is empty, and the target it resolved is in its answer alone.
      const result = gatesResult(loaded.change, ran.run, nextFor(loaded.change.id, ran.run, true), '')
      return { exit: open ? 1 : 0, result, text: gatesText(result), diagnostics: [] }
    }
  }

  // ----- change review ---------------------------------------------------

  const reviewVerb: Verb<ChangeReviewResult> = {
    name: 'change_review',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyReview(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyReview(), text: reviewHelp, diagnostics: [] }
      const reviewStrays = strayDelivers(parsed) ?? strayLinks(parsed)
      if (reviewStrays !== undefined) return usage(emptyReview(), reviewStrays)
      if (parsed.positionals.length !== 1) return usage(emptyReview(), 'change review takes one change id')
      const loaded = await load(cwd, parsed, parsed.positionals[0]!)
      if (!loaded.ok) return usage(emptyReview(), loaded.message)
      const { change, prepared, design, brief } = loaded
      const { root } = prepared
      const resolved = await resolveTarget(root, change.target.given, gh)
      if (!resolved.ok) return usage(emptyReview(), resolved.message)
      const target = resolved.target
      if (revParse(root, target.head) === undefined) {
        return {
          exit: 1,
          result: { ...emptyReview(), change: change.id, state: change.state, target },
          text: '',
          diagnostics: [
            `krudo: the review was refused: the tree at the head ${short(target.head)} cannot be read, so there is nothing to review; git fetch ${short(target.head)} into this repository, or check it out`
          ]
        }
      }
      const ran = await run(change, prepared, design, brief, false)
      if (!ran.ok) return usage(emptyReview(), ran.message)
      const gateRun = ran.run
      const files = filesFor(root, target)
      const summarizerInput: SummarizerInput = {
        target: target.given,
        ...(target.pullRequest?.title === undefined ? {} : { title: target.pullRequest.title }),
        files,
        ...(design === undefined ? {} : { design: { goal: design.goal, summary: design.summary } }),
        ...(brief === undefined
          ? {}
          : {
              brief: { text: brief.text, requirements: brief.requirements.filter((r) => r.agreed).map((r) => r.name) }
            })
      }
      // D1: what the change delivers is the contract the Reviewer judges. A task
      // it does not name is work another change will do, and its interfaces are
      // not this change's to answer for: an interface belongs to a delivered
      // task when its file is among that task's paths, as the gates read it.
      const delivered = deliveredTasksOf(design, change.delivers)
      // A4: the rules the user agreed for the linked design go before the
      // Reviewer, and only when the ledger records the agreement and the file
      // reads: a never-agreed, deleted or unreadable rules.yaml binds nobody.
      const rules = ((): ReadonlyArray<DesignRule> | undefined => {
        if (design === undefined) return undefined
        if (!decisionsOf(root, design.id).some((decision) => decision.decision === 'rules agreed')) return undefined
        const read = readDesignRules(root, design.id)
        return read.ok && 'rules' in read && read.rules.length > 0 ? read.rules : undefined
      })()
      const reviewerInput: ReviewerInput = {
        target: summarizerInput.target,
        ...(summarizerInput.title === undefined ? {} : { title: summarizerInput.title }),
        files,
        ...(design === undefined
          ? {}
          : {
              design: {
                goal: design.goal,
                summary: design.summary,
                interfaces:
                  delivered === undefined
                    ? design.interfaces
                    : design.interfaces.filter((iface) =>
                        delivered.some((task) => task.paths.some((p) => p.path === iface.path))
                      ),
                tasks:
                  delivered === undefined
                    ? design.phases.flatMap((phase) =>
                        phase.tasks.map((task) => ({
                          id: task.id,
                          title: task.title,
                          paths: task.paths.map((p) => p.path)
                        }))
                      )
                    : delivered.map((task) => ({
                        id: task.id,
                        title: task.title,
                        paths: task.paths.map((p) => p.path)
                      }))
              }
            }),
        ...(rules === undefined ? {} : { rules }),
        ...(summarizerInput.brief === undefined ? {} : { brief: summarizerInput.brief }),
        items: gateRun.items.map((item) => `${item.n}  ${item.kind}  ${item.gate}  ${item.text}`),
        gateAnchors: gateRun.items
          .filter((item) => item.line !== undefined && item.kind === 'finding')
          .map((item) => `${item.path}:${item.line}`),
        changedLines: [...changedLines(root, target.base, target.head).entries()].map(([path, ranges]) => ({
          path,
          ranges
        }))
      }
      // A role that gives no judged answer ends the review: the gates are written and the last
      // review stays as it was. A summary the Reviewer never judged is kept where there is no
      // review to keep.
      const asked = async <I, O>(
        role: Role<I, O>,
        input: I,
        prompt: string
      ): Promise<{ readonly proposal: Proposal<O>; readonly seconds: number }> => {
        const started = Date.now()
        const proposal = await Effect.runPromise(runRole(role, input, prompt, modelPort))
        return { proposal, seconds: Math.round((Date.now() - started) / 1000) }
      }
      const effortOf = (answer: { readonly proposal: Proposal<unknown>; readonly seconds: number }): RoleEffort => ({
        attempts: answer.proposal.attempts,
        seconds: answer.seconds
      })
      const ended = (
        role: 'the Summarizer' | 'the Reviewer',
        answer: { readonly proposal: Proposal<unknown>; readonly seconds: number },
        summary: Pick<ChangeReview, 'summary' | 'digest'>,
        spent: RoleEfforts
      ): VerbResult<ChangeReviewResult> => {
        const { proposal } = answer
        const noAnswer = proposal.cause === 'model'
        const attempts = `${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}`
        const why = noAnswer ? `got no answer it could read (${attempts})` : `refused (${attempts})`
        const reasons = proposal.reasons.map((r) => `  - ${r}`).join('\n')
        const at = new Date().toISOString()
        if (role === 'the Reviewer' && gateRun.review === undefined) {
          saveSummary(
            root,
            change.id,
            change,
            { at, revision: gateRun.revision, findings: [], ...summary, effort: spent },
            `The Reviewer ${why}:\n${reasons}`
          )
        }
        writeRun(root, change.id, at, gateRun, gateRun.items, gateRun.passedOver, gateRun.review)
        const next = noAnswer
          ? `krudo change review ${change.id} again; krudo setup config ai:show shows the model and its key`
          : openItems(gateRun.items).length > 0
            ? nextFor(change.id, gateRun, false)
            : `krudo change review ${change.id}`
        return {
          exit: 1,
          result: {
            ...gatesResult(change, gateRun, next, ''),
            ...summary,
            findings: [],
            effort: spent
          },
          text: '',
          diagnostics: [
            noAnswer
              ? `krudo: the review could not run: ${role} ${why}\n${reasons}`
              : `krudo: the review was refused (${attempts}): ${role}\n${reasons}`
          ]
        }
      }
      const first = await asked(
        summarizer,
        summarizerInput,
        promptOf(prepared, summarizer, summarizerInput, renderSummarizerInput)
      )
      if (first.proposal.status === 'refused') {
        return ended('the Summarizer', first, { summary: '', digest: [] }, { summarizer: effortOf(first) })
      }
      const second = await asked(
        reviewer,
        reviewerInput,
        promptOf(prepared, reviewer, reviewerInput, renderReviewerInput)
      )
      if (second.proposal.status === 'refused') {
        return ended(
          'the Reviewer',
          second,
          { summary: first.proposal.output!.summary, digest: first.proposal.output!.files },
          { summarizer: effortOf(first), reviewer: effortOf(second) }
        )
      }

      // A4: the verdicts join the review, so the gates can hold the change to
      // every agreed rule; findings.json keeps its shape when none were agreed.
      const verdicts = second.proposal.output!.ruleVerdicts ?? []
      const review: ChangeReview = {
        at: new Date().toISOString(),
        revision: gateRun.revision,
        summary: first.proposal.output!.summary,
        digest: first.proposal.output!.files,
        findings: second.proposal.output!.findings,
        effort: { summarizer: effortOf(first), reviewer: effortOf(second) },
        ...(verdicts.length > 0 ? { ruleVerdicts: verdicts } : {})
      }
      writeRun(root, change.id, review.at, gateRun, gateRun.items, gateRun.passedOver, review)
      saveSummary(root, change.id, change, review)
      record(root, change.id, {
        at: review.at,
        actor: actorOf(root),
        channel: howSent(context),
        decision: 'reviewed',
        targets: [target.given]
      })
      const open = openItems(gateRun.items).length > 0
      const offCourse = review.findings.length > 0
      const result: ChangeReviewResult = {
        ...gatesResult(
          change,
          { ...gateRun, gates: [...gateRun.gates, { gate: 'review', status: 'clean' }] },
          '',
          changeFile(change.id, 'summary.md')
        ),
        summary: review.summary,
        digest: review.digest,
        findings: review.findings,
        effort: review.effort,
        next: offCourse
          ? `Fix what the review named, then run krudo change review ${change.id} again.`
          : open
            ? nextFor(change.id, gateRun, false)
            : `krudo change agree ${change.id}`
      }
      return { exit: offCourse || open ? 1 : 0, result, text: reviewText(result), diagnostics: [] }
    }
  }

  // ----- change ask ------------------------------------------------------

  const askVerb: Verb<ChangeAskResult> = {
    name: 'change_ask',
    run: async (args, cwd) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyAsk(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyAsk(), text: askHelp, diagnostics: [] }
      const askStrays = strayDelivers(parsed) ?? strayLinks(parsed)
      if (askStrays !== undefined) return usage(emptyAsk(), askStrays)
      const [id, question, ...rest] = parsed.positionals
      if (id === undefined || question === undefined || rest.length > 0) {
        return usage(emptyAsk(), 'change ask takes a change id and one question: quote it')
      }
      if (parsed.at === undefined)
        return usage(emptyAsk(), 'change ask takes --at <path>:<line>[-<line>]: the passage asked about')
      const passage = PASSAGE.exec(parsed.at)
      if (passage === null)
        return usage(emptyAsk(), `--at takes <path>:<line> or <path>:<line>-<line>: "${parsed.at}" is neither`)
      const loaded = await load(cwd, parsed, id)
      if (!loaded.ok) return usage(emptyAsk(), loaded.message)
      const { change, prepared, design, brief } = loaded
      // The contract is what the passage is held to: without a design and a brief there is none.
      if (design === undefined && brief === undefined) {
        return usage(
          emptyAsk(),
          `change ${change.id} links no design and no brief, so there is no contract to ask about`
        )
      }
      const resolved = await resolveTarget(prepared.root, change.target.given, gh)
      if (!resolved.ok) return usage(emptyAsk(), resolved.message)
      const target = resolved.target
      const path = passage[1]!
      const from = Number(passage[2])
      const to = passage[3] === undefined ? from : Number(passage[3])
      const file = target.files.find((f) => f.path === path)
      if (file === undefined || file.status === 'D')
        return usage(emptyAsk(), `"${path}" is not a file of the change's diff`)
      const text = treeAt(prepared.root, target.head).read(path)
      if (text === undefined) {
        return usage(
          emptyAsk(),
          `the tree at the head ${short(target.head)} cannot be read; git fetch it into this repository, or check it out`
        )
      }
      const lines = text.split('\n')
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > lines.length) {
        return usage(
          emptyAsk(),
          `${path}:${parsed.at!.slice(path.length + 1)} is not a passage of the file (1 to ${lines.length})`
        )
      }
      const quote = lines.slice(from - 1, to).join('\n')
      // D1: what the change delivers is the contract the Explainer answers within. An
      // interface belongs to a delivered task when its file is among that task's paths,
      // as the gates read it. A task id in delivers absent from the design phases is
      // silently excluded — the same silence the Reviewer accepts.
      const delivered = deliveredTasksOf(design, change.delivers)
      const input: ExplainerInput = {
        target: target.given,
        question,
        quote: { path, from, to, text: quote },
        files: filesFor(prepared.root, target),
        contract: {
          ...(design === undefined
            ? {}
            : {
                design: {
                  goal: design.goal,
                  summary: design.summary,
                  interfaces: (delivered === undefined
                    ? design.interfaces
                    : design.interfaces.filter((iface) =>
                        delivered.some((task) => task.paths.some((p) => p.path === iface.path))
                      )
                  ).map((iface) => ({
                    name: iface.name,
                    signature: iface.signature,
                    path: iface.path
                  }))
                }
              }),
          ...(brief === undefined
            ? {}
            : {
                brief: { text: brief.text, requirements: brief.requirements.filter((r) => r.agreed).map((r) => r.name) }
              })
        }
      }
      const answer = await Effect.runPromise(
        runRole(explainer, input, promptOf(prepared, explainer, input, renderExplainerInput), modelPort)
      )
      const basis = {
        change: change.id,
        state: change.state,
        revision: target.head,
        question,
        at: { path, from, to },
        quote,
        contract: linksView(change)
      }
      if (answer.status === 'refused') {
        return {
          exit: 1,
          result: { ...emptyAsk(), ...basis },
          text: '',
          diagnostics: [
            `krudo: the answer was refused (${answer.attempts} attempt${answer.attempts === 1 ? '' : 's'}):\n${answer.reasons.map((r) => `  - ${r}`).join('\n')}`
          ]
        }
      }
      const last = readRun(prepared.root, change.id)?.review
      const result: ChangeAskResult = {
        ...basis,
        relation: answer.output!.relation,
        answer: answer.output!.answer,
        citations: answer.output!.citations,
        sources: [
          {
            source: 'git',
            query: `lines ${from}${to === from ? '' : `-${to}`} of ${path}`,
            revision: target.head,
            digest: createHash('sha256').update(quote).digest('hex')
          }
        ],
        next:
          last !== undefined && last.revision === target.head
            ? `krudo change agree ${change.id}`
            : `krudo change review ${change.id}`,
        report: ''
      }
      return { exit: 0, result, text: askText(result), diagnostics: [] }
    }
  }

  // ----- change agree ----------------------------------------------------

  const agreeVerb: Verb<ChangeAgreeResult> = {
    name: 'change_agree',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyAgree(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyAgree(), text: agreeHelp, diagnostics: [] }
      const agreeStrays = strayDelivers(parsed) ?? strayLinks(parsed)
      if (agreeStrays !== undefined) return usage(emptyAgree(), agreeStrays)
      if (parsed.positionals.length !== 1) return usage(emptyAgree(), 'change agree takes one change id')
      if (parsed.pass.length > 0 && parsed.reason.length === 0 && parsed.reasonFile === undefined) {
        return usage(emptyAgree(), '--pass <n>[,<n>...] and a --reason go together')
      }
      if (parsed.pass.length === 0 && (parsed.reason.length > 0 || parsed.reasonFile !== undefined)) {
        return usage(emptyAgree(), '--reason goes with --pass')
      }
      if (parsed.reason.length > 0 && parsed.reasonFile !== undefined) {
        return usage(emptyAgree(), 'give the reasons with --reason or --reason-file, not both')
      }
      const loaded = await load(cwd, parsed, parsed.positionals[0]!)
      if (!loaded.ok) return usage(emptyAgree(), loaded.message)
      const { change, prepared } = loaded
      if (change.state === 'agreed')
        return usage(emptyAgree(), `change ${change.id} is already agreed; nothing further`)
      if (parsed.post && change.target.kind !== 'pr')
        return usage(emptyAgree(), `--post needs a pull request: the target is ${change.target.given}`)
      // R9: only the user agrees. An agent's call is refused once its arguments and its record are
      // checked, and before anything is written: an id that is not there is a usage error to anyone.
      // An explicit --agent is the caller disqualifying itself, host marker or not.
      if (!forTheUser(context, parsed.agent)) {
        return {
          exit: 1,
          result: { ...emptyAgree(), blocked: true, next: AGENT_AGREE_NEXT, report: '' },
          text: '',
          diagnostics: agentAgreeDiagnostics()
        }
      }
      const resolved = await resolveTarget(prepared.root, change.target.given, gh)
      if (!resolved.ok) return usage(emptyAgree(), resolved.message)
      const target = resolved.target
      if (parsed.post) {
        const why = postable(target)
        if (why !== undefined) return usage(emptyAgree(), why)
      }
      // The gates, with the review check, run first: no model is called.
      const ran = await run(change, prepared, loaded.design, loaded.brief, true)
      if (!ran.ok) return usage(emptyAgree(), ran.message)
      const { root } = prepared
      const gateRun = ran.run
      const now = () => new Date().toISOString()
      const actor = actorOf(root)
      const channel = howSent(context)
      let items = gateRun.items
      let passed: ReadonlyArray<{ n: number; reason: string }> | undefined
      let passedOver = gateRun.passedOver
      if (parsed.pass.length > 0) {
        // The file's lines replace the command line's reasons when given.
        let fileLines: ReadonlyArray<string> | undefined
        if (parsed.reasonFile !== undefined) {
          const lines = readReasonFile(parsed.reasonFile)
          if (!lines.ok) return usage(emptyAgree(), lines.message)
          fileLines = lines.lines
        }
        const pairing = pairPass(parsed.pass, parsed.reason, fileLines)
        if (!pairing.ok) return usage(emptyAgree(), pairing.message)
        if (pairing.items.length === 0) return usage(emptyAgree(), `--pass requires at least one item number`)
        const batchPassed: Array<{ n: number; reason: string }> = []
        for (const { n, reason } of pairing.items) {
          if (vacuousReason(reason))
            return usage(
              emptyAgree(),
              `"${reason}" says nothing: give a full sentence for why item ${n} may be passed over`
            )
          const item = items.find((i) => i.n === n)
          if (item === undefined || !Number.isInteger(n))
            return usage(emptyAgree(), `there is no item ${n} in this gate run`)
          // An item passed over earlier is already satisfied: its first reason stands.
          if (item.passed !== undefined) continue
          const pass: PassOver = { key: item.key, reason, at: now(), by: actor }
          passedOver = [...passedOver, pass]
          items = items.map((i) =>
            i.n === n ? { ...i, passed: { reason: pass.reason, at: pass.at, by: pass.by } } : i
          )
          batchPassed.push({ n, reason })
          record(root, change.id, {
            at: pass.at,
            actor,
            channel,
            decision: 'passed over',
            reason: pass.reason,
            targets: [item.key]
          })
        }
        passed = batchPassed
      }
      writeRun(root, change.id, now(), gateRun, items, passedOver, gateRun.review)
      const reviewOf = (): ChangeAgreeResult['review'] =>
        gateRun.review === undefined
          ? undefined
          : { at: gateRun.review.at, revision: gateRun.review.revision, findings: gateRun.review.findings.length }
      const open = openItems(items)
      if (open.length > 0) {
        record(root, change.id, {
          at: now(),
          actor,
          channel,
          decision: 'agree refused',
          reason: open[0]!.text,
          targets: [target.given, ...open.map((item) => item.key)]
        })
        const result: ChangeAgreeResult = {
          change: change.id,
          agreed: false,
          state: change.state,
          items,
          gates: gateRun.gates,
          passed,
          review: reviewOf(),
          posted: undefined,
          postError: undefined,
          coverage: gateRun.coverage,
          sources: gateRun.sources,
          next: `Fix what the gates named, or pass items over with krudo change agree ${change.id} --pass <n>[,<n>...] --reason "<why>", then agree again.`,
          report: changeFile(change.id, 'decisions.jsonl')
        }
        return { exit: 1, result, text: agreeText(result), diagnostics: [] }
      }
      // The record keeps the target as it was resolved now: a branch or a pull request may have moved since it was opened.
      saveTarget(root, { ...change, state: 'agreed', target })
      record(root, change.id, { at: now(), actor, channel, decision: 'agreed', targets: [target.given] })
      // D1: what this change delivered is done — the checklist says so. Best
      // effort, and only after the agreement is on disk: a refused agreement
      // ticks nothing, and a design that does not read ticks nothing. The
      // agreement stands whatever the tick did: the tick is reported, in the
      // answer and as a diagnostic, never thrown and never fatal. The tick
      // now also appends the delivered line to the design's ledger, so the
      // checklist and the ledger tell the same story; a task the design no
      // longer has returns ok:false before anything is written, the ledger
      // hears nothing, and the message stands alone, as before.
      let ticked: ReadonlyArray<string> | undefined
      let tickError: string | undefined
      if (change.delivers !== undefined && change.design !== undefined) {
        try {
          const tick = (deps.tickFn ?? tickAndRecord)(root, change.design, change.delivers, {
            at: now(),
            actor,
            channel,
            decision: 'delivered',
            reason: `change ${change.id}`,
            targets: [...change.delivers]
          })
          if (tick.ok) ticked = [...tick.ticked]
          else tickError = tick.message
        } catch (error) {
          // Only a write that failed may need a hand: a task the design no
          // longer has has nothing to tick, so its message stands alone.
          const tasksFile = `krudo/designs/${change.design}/tasks.md`
          tickError = `${messageOf(error)} — tick ${change.delivers.join(', ')} by hand in ${tasksFile}`
        }
      }
      let posted: boolean | undefined
      let postError: string | undefined
      if (parsed.post) {
        const sent = await post(
          root,
          change.id,
          target,
          context,
          'approve',
          `krudo change ${change.id}: agreed by ${actor} at ${short(target.head)}`
        )
        posted = sent.posted
        postError = sent.postError
      }
      const result: ChangeAgreeResult = {
        change: change.id,
        agreed: true,
        state: 'agreed',
        items,
        gates: gateRun.gates,
        passed,
        review: reviewOf(),
        posted,
        postError,
        ...(ticked === undefined ? {} : { ticked }),
        ...(tickError === undefined ? {} : { tickError }),
        coverage: gateRun.coverage,
        sources: gateRun.sources,
        next: `The change is agreed; nothing further.${posted === true ? ` The approval is on ${target.given}.` : ''}`,
        report: changeFile(change.id, 'decisions.jsonl')
      }
      const tickedLine =
        ticked === undefined || change.design === undefined
          ? undefined
          : `ticked ${ticked.join(', ')} in krudo/designs/${change.design}/tasks.md`
      return {
        exit: posted === false ? 1 : 0,
        result,
        text: agreeText(result, tickedLine),
        diagnostics: tickError === undefined ? [] : [`krudo: ${tickError}`]
      }
    }
  }

  // ----- change reject ---------------------------------------------------

  const rejectVerb: Verb<ChangeRejectResult> = {
    name: 'change_reject',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyReject(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyReject(), text: rejectHelp, diagnostics: [] }
      const rejectStrays = strayDelivers(parsed) ?? strayLinks(parsed)
      if (rejectStrays !== undefined) return usage(emptyReject(), rejectStrays)
      if (parsed.positionals.length !== 1) return usage(emptyReject(), 'change reject takes one change id')
      if (parsed.reasonFile !== undefined)
        return usage(emptyReject(), 'change reject takes --reason "<why>", not --reason-file')
      if (parsed.reason.length === 0 || parsed.reason[0]!.trim() === '') {
        return usage(emptyReject(), 'change reject takes --reason "<why>": a rejection says why')
      }
      if (parsed.reason.length > 1) return usage(emptyReject(), 'change reject takes one --reason')
      const reason = parsed.reason[0]!
      const loaded = await load(cwd, parsed, parsed.positionals[0]!)
      if (!loaded.ok) return usage(emptyReject(), loaded.message)
      const { change, prepared } = loaded
      if (parsed.post && change.target.kind !== 'pr')
        return usage(emptyReject(), `--post needs a pull request: the target is ${change.target.given}`)
      // R9: only the user rejects. An agent's call is refused once its arguments and its record are
      // checked, and before anything is written: an id that is not there is a usage error to anyone.
      if (!forTheUser(context)) {
        return {
          exit: 1,
          result: { ...emptyReject(), blocked: true, next: AGENT_AGREE_NEXT, report: '' },
          text: '',
          diagnostics: agentAgreeDiagnostics()
        }
      }
      const resolved = await resolveTarget(prepared.root, change.target.given, gh)
      if (!resolved.ok) return usage(emptyReject(), resolved.message)
      const target = resolved.target
      if (parsed.post) {
        const why = postable(target)
        if (why !== undefined) return usage(emptyReject(), why)
      }
      // No gate runs: a rejection is the user's, and it only has to say why (C10).
      const { root } = prepared
      saveTarget(root, { ...change, state: 'rejected', target })
      record(root, change.id, {
        at: new Date().toISOString(),
        actor: actorOf(root),
        channel: howSent(context),
        decision: 'rejected',
        reason,
        targets: [target.given]
      })
      let posted: boolean | undefined
      let postError: string | undefined
      if (parsed.post) {
        const sent = await post(root, change.id, target, context, 'request-changes', reason)
        posted = sent.posted
        postError = sent.postError
      }
      const result: ChangeRejectResult = {
        change: change.id,
        state: 'rejected',
        reason,
        posted,
        postError,
        next: `Address what the rejection named, then run krudo change review ${change.id}.`,
        report: changeFile(change.id, 'decisions.jsonl')
      }
      return { exit: posted === false ? 1 : 0, result, text: rejectText(result), diagnostics: [] }
    }
  }

  return {
    open: openVerb,
    list: listVerb,
    lint: lintVerb,
    review: reviewVerb,
    ask: askVerb,
    agree: agreeVerb,
    reject: rejectVerb
  }
}

// ---------------------------------------------------------------------------
// Reading beside the gates
// ---------------------------------------------------------------------------

const countLines = (text: string): number => text.split('\n').length

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const gatesLine = (gates: ReadonlyArray<GateStanding>): string =>
  gates
    .map((g) => {
      switch (g.status) {
        case 'clean':
          return good(`${g.gate} clean`)
        case 'finding':
          return bad(`${g.gate} finding`)
        case 'unverified':
          return caution(`${g.gate} unverified`)
        default:
          return quiet(`${g.gate} not linked`)
      }
    })
    .join(' · ')

const itemLines = (items: ReadonlyArray<ChangeItem>): ReadonlyArray<string> =>
  items.map((item) => {
    const passed = item.passed === undefined ? '' : quiet(`  (passed over: ${item.passed.reason})`)
    const verified = item.verifiedBy === undefined ? '' : quiet(` — verified by ${item.verifiedBy}`)
    const label = item.kind === 'finding' ? bad('finding') : caution('unverified')
    return `  ${String(item.n).padStart(2)}  ${label}  ${item.gate}  ${item.text}${verified}${passed}`
  })

const sourcesLine = (sources: ReadonlyArray<Source>): string =>
  sources.length === 0
    ? 'sources: none'
    : `sources: ${sources.map((s) => `${s.source} at ${short(s.revision)}${s.query === 'imports' ? '' : ` (${s.query})`}`).join(' · ')}`

const targetLine = (target: Target): string => {
  const files = `${target.files.length} file${target.files.length === 1 ? '' : 's'}`
  const pull = target.pullRequest === undefined ? '' : `: ${target.pullRequest.title}`
  return `${target.given} (${files}, ${short(target.base)}…${short(target.head)}${pull})`
}

const gatesText = (result: ChangeGatesResult): string => {
  const lines: Array<string> = [`change ${result.change} ${result.state}: ${targetLine(result.target)}`, '']
  const links = [
    result.links.design === undefined ? '' : `design ${result.links.design}`,
    result.links.brief === undefined ? '' : `brief ${result.links.brief}`,
    ...(result.links.delivers === undefined ? [] : [`delivers ${result.links.delivers.join(', ')}`])
  ].filter((link) => link !== '')
  if (links.length > 0) lines.push(quiet(`linked to ${links.join(' and ')}`), '')
  lines.push(`${quiet('gates:')} ${gatesLine(result.gates)}`)
  if (result.contract.length > 0) {
    lines.push('interfaces at the head:', '')
    for (const impl of result.contract) {
      lines.push(
        `  ${impl.interface}  ${impl.status}${impl.where === '' ? '' : ` at ${impl.where}`}${impl.detail === '' ? '' : quiet(` — ${impl.detail}`)}`
      )
    }
    lines.push('')
  }
  if (result.claims !== undefined) {
    lines.push(
      quiet(
        `krudo done ${result.claims.done ? 'passes' : 'does not pass'} (claims before code: ${result.claims.claimsBeforeCode})`
      )
    )
  }
  lines.push(quiet(sourcesLine(result.sources)))
  lines.push(quiet(`coverage: ${coverageLine(result.coverage, [])}`))
  if (result.items.length > 0) lines.push('', ...itemLines(result.items))
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const listText = (result: ChangeListResult): string => {
  if (result.changes.length === 0 && result.invalid.length === 0) {
    return `${head('no change under the krudo root')}\n\n${quiet('next:')} ${result.next}`
  }
  const lines: Array<string> = [head(`${result.changes.length} change${result.changes.length === 1 ? '' : 's'}`)]
  for (const change of result.changes) {
    const links = [
      change.design === undefined ? '' : `design ${change.design}`,
      change.brief === undefined ? '' : `brief ${change.brief}`,
      ...(change.delivers === undefined ? [] : [`delivers ${change.delivers.join(', ')}`])
    ].filter((link) => link !== '')
    lines.push(
      `  ${change.id}  ${change.state.padEnd(9)}${change.target}${links.length === 0 ? '' : quiet(`  (${links.join(', ')})`)}`,
      quiet(`    next: ${change.next}`)
    )
  }
  for (const invalid of result.invalid) lines.push(caution(`  ${invalid.path}  invalid: ${invalid.reason}`))
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const reviewText = (result: ChangeReviewResult): string => {
  const clean = result.findings.length === 0 && openItems(result.items).length === 0
  const lines: Array<string> = [
    clean
      ? good(`change ${result.change} at ${short(result.revision)}: nothing to report`)
      : bad(`change ${result.change} at ${short(result.revision)}: findings`),
    '',
    `  ${result.summary}`,
    ''
  ]
  if (result.findings.length > 0) {
    lines.push('findings:', '')
    for (const finding of result.findings) {
      lines.push(
        `  ${bad(`${finding.path}:${finding.line}`)}  ${finding.severity === 'warning' ? caution(finding.text) : finding.text}`
      )
    }
    lines.push('')
  }
  if (result.digest.length > 0) {
    lines.push('files:', '')
    for (const file of result.digest) lines.push(quiet(`  ${file.path}  ${file.digest}`))
    lines.push('')
  }
  const open = result.items.filter((item) => item.passed === undefined)
  if (open.length > 0) lines.push(...itemLines(open), '')
  lines.push(quiet(sourcesLine(result.sources)), '', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const askText = (result: ChangeAskResult): string => {
  const relation =
    result.relation === 'matches'
      ? good('matches the contract')
      : result.relation === 'conflicts'
        ? bad('conflicts with the contract')
        : caution('is outside the contract')
  const passage = `${result.at.path}:${result.at.from}${result.at.to === result.at.from ? '' : `-${result.at.to}`}`
  const lines: Array<string> = [
    `change ${result.change}: the passage ${relation}`,
    '',
    `  ${result.question}`,
    '',
    `  ${result.answer}`,
    ''
  ]
  if (result.citations.length > 0) {
    lines.push('citations:', ...result.citations.map((c) => `  ${c.path}:${c.line}`), '')
  }
  lines.push(quiet(`quoted: ${passage}`), quiet(sourcesLine(result.sources)), '', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const agreeText = (result: ChangeAgreeResult, tickedLine?: string): string => {
  const open = result.items.filter((item) => item.passed === undefined)
  const said = result.agreed
    ? good(`change ${result.change} is agreed`)
    : bad(`change ${result.change} is not agreed: ${open.length} item${open.length === 1 ? '' : 's'} still open`)
  const lines: Array<string> = [said, '']
  if (result.items.length > 0) lines.push(...itemLines(result.items), '')
  if (result.passed !== undefined && result.passed.length > 0)
    lines.push(...result.passed.map((p) => quiet(`passed over: item ${p.n} — ${p.reason}`)), '')
  if (tickedLine !== undefined) lines.push(quiet(tickedLine), '')
  if (result.tickError !== undefined)
    lines.push(caution(`the change is agreed, but the tasks were not ticked: ${result.tickError}`), '')
  if (result.posted === true) lines.push(quiet('the decision is posted to the pull request'), '')
  if (result.posted === false)
    lines.push(bad(`the decision is on the record, but was not posted: ${result.postError}`), '')
  lines.push(`${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const rejectText = (result: ChangeRejectResult): string => {
  const lines: Array<string> = [bad(`change ${result.change} is rejected: ${result.reason}`), '']
  if (result.posted === true) lines.push(quiet('the rejection is posted to the pull request'), '')
  if (result.posted === false)
    lines.push(bad(`the rejection is on the record, but was not posted: ${result.postError}`), '')
  lines.push(`${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const ROOT_LINE = `The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top; --root is a path relative to the current directory.`

const TARGETS = `A target is pr:<n> (a pull request, read through the gh command), branch:<name>
(measured from its merge-base with the default branch) or <a>..<b> (two
revisions). It resolves to two commits and the files that differ between
them, again on every verb: a branch and a pull request move, and a review
counts only at the head it ran against.`

const GATES = `Five blocking gates read the tree at the change's head, as its head committed
it, through the same functions krudo rule lint, krudo claim guard and the
evidence verbs use, and none calls a model: rules (the changed files
against krudo/architecture/rules.yaml, measured from the base), guard (the
fouls of krudo claim guard over the diff's test files, its claims and krudo's
own wiring), scope (with a linked design, every
changed path is one its tasks touch), contract (with a linked design, every
interface is implemented at the head, asked of the sources of
designs.sources) and claims (with a linked brief, krudo done passes). With
--delivers the change names the tasks of the design it delivers, and scope
and contract read those tasks alone: work another task will do is not this
change's drift, and its interfaces are not this change's contract. krudo's
own records (krudo/briefs, designs, changes, evidence and proposals) are
never drift: no task lists them. A gate whose link is absent is not linked:
not a check that ran. A check that could
not run is unverified, never clean, and it blocks agreement until you pass
it over with a reason. The sources answer for the working tree, so a change
at another commit leaves its contract check unverified.`

const openHelp = `krudo change open: gather a diff and run the blocking checks

No model is called. The target's files are read at its head, and the five
blocking gates run. A check that could not run is unverified, never clean.
The change is written under krudo/changes/<id>/ as target.json (the target
and its files), findings.json (what the gates said) and decisions.jsonl
(append-only). krudo change review adds summary.md. Only the user agrees or
rejects it: krudo change agree, krudo change reject.

${GATES}

${TARGETS}

${ROOT_LINE}

Usage:
  krudo change open <target> [--design <id>] [--brief <id>] [--delivers <ids>] [--root <dir>] [--json]
  krudo change open --help

Arguments:
  target   pr:<n>, branch:<name> or <a>..<b>

Options:
  --design <id>    The design the change delivers; its tasks scope the diff
                   and its interfaces are checked at the head
  --brief <id>     The brief the change delivers; krudo done is judged
  --delivers <ids> The tasks of the linked design this change delivers,
                   comma separated (--delivers T1,T3); the gates hold the
                   change to those tasks alone
  --root <dir>     The krudo root
  --json           Print JSON instead of text
  -h, --help       Show what this command does

Exit codes:
  0  Opened, and every gate clean
  1  Opened, with a finding or a check that could not run (the change is
      written)
  2  Usage error, including a target that does not resolve and no rules file

Example:
  $ krudo change open branch:feat/save --design d_1a2b3c4d5e6f
  change c_9f3c2d1e4b5a opened: branch:feat/save (3 files, 1ed08b0…9f3c2d1)

  gates: rules clean · guard finding · scope clean · contract unverified · claims not linked
    1  finding  guard  skipped-test: internal/domain/order_test.go:6 t.Skip("nope") — test is skipped
    2  unverified  contract  whether interface "Save" is implemented could not be asked: no source is configured. To verify: add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.

  next: Fix what the gates named, then run krudo change lint c_9f3c2d1e4b5a`

const listHelp = `krudo change list: every change and what it waits for

Reads krudo/changes/ and names each change with its state and the command
that takes it further, newest first. A folder that cannot be read is named
with the reason and never stops the list. No model is called, and nothing
is written.

${ROOT_LINE}

Usage:
  krudo change list [--root <dir>] [--json]
  krudo change list --help

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Listed, whether or not there is a change

Example:
  $ krudo change list
  1 change
    c_9f3c2d1e4b5a  opened    branch:feat/save
      next: krudo change review c_9f3c2d1e4b5a`

const lintHelp = `krudo change lint: the blocking checks again at the head

Resolves the target again, runs the five blocking gates at the head it now
has with every pass-over the change remembers, and adds the review check of
krudo change agree: unverified while no review exists at the head. Numbers
what they found: a finding or a check that could not run is item n, which
krudo change agree --pass <n> names. No model is called, and nothing is
written.

${GATES}

${TARGETS}

${ROOT_LINE}

Usage:
  krudo change lint <change> [--root <dir>] [--json]
  krudo change lint --help

Arguments:
  change   The change's id, as krudo change list names it

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Every gate clean, the change reviewed at the head, or everything passed over
  1  A finding, a check that could not run, or no review at the head
  2  Usage error

Example:
  $ krudo change lint c_9f3c2d1e4b5a
  change c_9f3c2d1e4b5a opened: branch:feat/save (3 files, 1ed08b0…9f3c2d1)

  gates: rules clean · guard clean · scope clean · contract unverified · claims not linked · review unverified
    1  unverified  contract  whether interface "Save" is implemented could not be asked: no source is configured. To verify: add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.
    2  unverified  review  no review exists at the head 9f3c2d1 — verified by krudo change review c_9f3c2d1e4b5a

  next: Fix what the gates named, or pass items over with krudo change agree c_9f3c2d1e4b5a --pass <n>[,<n>...] --reason "<why>"; then krudo change review c_9f3c2d1e4b5a.`

const reviewHelp = `krudo change review: what the change does, and where the risks are

Calls the model twice. The blocking gates run at the head first; then the
Summarizer says what the change does, with one digest per file of the diff
(its gate: exactly the files of the diff, and no path outside it cited),
and the Reviewer names every risk, missing test and drift it can see, each
anchored at a line the diff changed and none where a blocking check already
found one. When the linked design's rules were agreed, the Reviewer answers
each with a verdict, and krudo change agree refuses while any rule is not
kept, uncited or unanswered. The summary is written to krudo/changes/<id>/summary.md and the
review to findings.json, at the head it ran against. Both say what each role
took: attempts, and seconds. A review that does not finish replaces nothing.
When the Reviewer gives no judged answer, the last review stays, and the
answer still carries the summary. Where the change has no review, that summary
is written to summary.md, marked as no review. When no answer came from the
model, the answer says so, and next names the review to run again and
krudo setup config ai:show.

${ROOT_LINE}

Usage:
  krudo change review <change> [--root <dir>] [--json]
  krudo change review --help

Arguments:
  change   The change's id

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Reviewed: no advisory finding, no open item, nothing unverified
  1  An advisory finding, an open item, a check that could not run, the
      review refused, or no answer from the model
  2  Usage error`

const askHelp = `krudo change ask: a question about a passage of the change

Calls the model once. With --at <path>:<line>[-<line>] you quote a passage
of one of the diff's files; the Explainer reads it at the head, with the
change around it and the contract it is held to (the interfaces of the
linked design, the agreed requirements of the linked brief), answers your
question, and says whether the passage matches that contract, conflicts
with it, or is outside it. Every claim rests on a citation: a file of the
change and a line of it at the head. Nothing is written.

The change must link a design or a brief: without one there is no contract.

${ROOT_LINE}

Usage:
  krudo change ask <change> "<question>" --at <path>:<line>[-<line>] [--root <dir>] [--json]
  krudo change ask --help

Arguments:
  change     The change's id
  question   What you want to know, in your words. Quote it.

Options:
  --at <path>:<line>[-<line>]   The passage asked about, as it stands at the head
  --root <dir>                  The krudo root
  --json                        Print JSON instead of text
  -h, --help                    Show what this command does

Exit codes:
  0  Answered
  1  The answer was refused: a citation that does not resolve, or no model
  2  Usage error`

const agreeHelp = `krudo change agree: the user agrees the change

Only the user agrees. No model is called: the blocking gates run first, with
the review check, and the agreement is refused, and recorded as refused,
while any item is open or any check could not run, unless you pass it over
with --pass <n> --reason "<why>". A change needs a review at its head.
Every decision is appended to krudo/changes/<id>/decisions.jsonl with the
time, who, through which channel, and why. Never run it for the user.
Agreeing a change opened with krudo change open <target> --design <id>
--delivers <ids> ticks each of them in krudo/designs/<design>/tasks.md; the
agreement stands when the tick cannot be written, and the answer names the
file to fix by hand.

With --post the approval is posted to the pull request (gh pr review
--approve); the target must be an open pull request. The decision is recorded
before it is posted: when gh fails, the answer says so and the exit is 1.

${ROOT_LINE}

Usage:
  krudo change agree <change> [--pass <n>[,<n>...] --reason "<why>" | --pass <n> --reason "<why>" ... | --reason-file <file>] [--post] [--root <dir>] [--json]
  krudo change agree --help

Arguments:
  change   The change's id

Options:
  --pass <n>[,<n>...]  Pass one or more items over, as krudo change lint
                       numbered them. Accepts repeated flags (--pass 1 --pass 2)
                       and comma-separated values (--pass 1,2,3). Repeat the
                       pair to give each --pass its own reason (--pass 1
                       --reason "a" --pass 2 --reason "b").
  --reason "<why>"     Why they are passed over; required with --pass. One
                       --reason for all items, or one per --pass in order, or
                       --reason-file with one line per item.
  --reason-file <file> One reason per line, paired with the items of --pass
                       in order; replaces --reason
  --post               Post the approval to the pull request
  --agent              Take the call for an agent's (R9 blocks it)
  --root <dir>         The krudo root
  --json               Print JSON instead of text
  -h, --help           Show what this command does

Exit codes:
  0  Agreed (and posted, with --post)
  1  Refused: an item is open; or agreed, and the post failed
  2  Usage error`

const rejectHelp = `krudo change reject: the user rejects the change

Only the user rejects, and a rejection says why: --reason is required. The
change becomes rejected and the decision is appended to
krudo/changes/<id>/decisions.jsonl. No model is called, and no gate runs.
With --post the rejection is posted to the pull request (gh pr review
--request-changes); the target must be an open pull request. The decision
is recorded before it is posted: when gh fails, the answer says so and the
exit is 1. A rejected change can be agreed once its author addressed it.
Never run it for the user.

${ROOT_LINE}

Usage:
  krudo change reject <change> --reason "<why>" [--post] [--root <dir>] [--json]
  krudo change reject --help

Arguments:
  change   The change's id

Options:
  --reason "<why>"  Why it is rejected; required
  --post            Post the rejection to the pull request
  --root <dir>      The krudo root
  --json            Print JSON instead of text
  -h, --help        Show what this command does

Exit codes:
  0  Rejected (and posted, with --post)
  1  Rejected, and the post failed
  2  Usage error`

// ---------------------------------------------------------------------------
// The real verbs, and the commands
// ---------------------------------------------------------------------------

/** The real `change` verbs: the roles through the real model port, the gates asking through the real \`ask\`, and the real \`gh\`. */
export const changeVerbs: ChangeVerbs = makeChange({ runRole, modelPort: realPort, ask: askEvidence, gh })

const commandOf = (name: string, verb: Verb<unknown>, help: string, summary: string): Command => ({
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

/** The seven `krudo change` commands, on the real verbs. */
export const changeOpen: Command = commandOf(
  'change open',
  changeVerbs.open,
  openHelp,
  'Gather a diff and run the blocking checks; no model'
)
export const changeList: Command = commandOf(
  'change list',
  changeVerbs.list,
  listHelp,
  'Every change, with its state and its next step'
)
export const changeLint: Command = commandOf(
  'change lint',
  changeVerbs.lint,
  lintHelp,
  'The blocking checks again at the head; no model'
)
export const changeReview: Command = commandOf(
  'change review',
  changeVerbs.review,
  reviewHelp,
  'What the change does, and where the risks are'
)
export const changeAsk: Command = commandOf(
  'change ask',
  changeVerbs.ask,
  askHelp,
  'A question about a passage of the change, answered with citations'
)
export const changeAgree: Command = commandOf(
  'change agree',
  changeVerbs.agree,
  agreeHelp,
  'The user agrees the change (user only)'
)
export const changeReject: Command = commandOf(
  'change reject',
  changeVerbs.reject,
  rejectHelp,
  'The user rejects the change, with a reason (user only)'
)
