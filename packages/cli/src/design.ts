import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import {
  buildContext,
  citedPaths,
  designReviewer,
  orchestrator,
  planner,
  renderDesignReviewInput,
  renderOrchestratorInput,
  renderPlannerInput,
  runRole,
  type ContextLayers,
  type DesignReviewInput,
  type ModelPort,
  type OrchestratorAgent,
  type OrchestratorInput,
  type OrchestratorPhase,
  type PlannerDecision,
  type PlannerInterface,
  type PlannerPhase,
  type RuleOverride
} from '@krudo/agents'
import { howSent, forTheUser, AGENT_AGREE_NEXT, agentAgreeDiagnostics } from './agree.js'
import { type Rules, defaultRulesPath } from './archrules.js'
import { type Brief } from './briefstore.js'
import { type Coverage, type Source, coverageLine } from './codefacts.js'
import { codeMap } from './codemap.js'
import { err, messageOf, runEffect, spin, type Command, UsageError } from './command.js'
import {
  decisionsOf,
  designFile,
  listDesigns,
  newDesignId,
  nextOf,
  readDesign,
  readDesignRules,
  readGateRun,
  record,
  saveDesign,
  saveDesignRules,
  saveGateRun,
  type Design,
  type DesignDecision,
  type DesignState,
  type DesignSummary,
  type GateItem,
  type GateName,
  type GateStatus,
  type InterfaceCallers,
  type InvalidDesign,
  type PassOver,
  type PhaseRow,
  type RawItem
} from './designstore.js'
import { type ChangeRawItem, type ContractStatus } from './changestore.js'
import { contractOf } from './changegates.js'
import { loadRules, numberItems, openItems, runGates, type AskFn } from './designgates.js'
import { ask as askEvidence } from './evidencefacts.js'
import { canonical } from './gitrev.js'
import { pairPass, readReasonFile, vacuousReason } from './pass.js'
import { actorOf, briefOf, prepareRoot, type Prepared } from './prepared.js'
import { artifactDocuments, memoryDocuments, searchDocuments, type RecallDocument } from './recallindex.js'
import { memoryFilePath } from './repoid.js'
import { lint, workingTree } from './rulelint.js'
import { modelPort } from './roleport.js'
import { readRoster, rosterFolder } from './roster.js'
import { index as claimIndex } from './claims.js'
import { boundSkill, withSkill } from './skillfiles.js'
import { buildSymbolTable } from './symbols.js'
import { sourceFiles } from './syntax.js'
import { bad, caution, good, head, quiet } from './style.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { relativeTo, resolveWorkspaceIfAny } from './workspace.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** What the six verbs need from outside this file: the role runner and its port, and the question the gates ask the sources. */
export interface DesignDeps {
  readonly runRole: typeof runRole
  readonly modelPort: ModelPort
  readonly ask: AskFn
}

/** The part of a design a `design agree` agrees. `rules` is the optional rules file: agreeing it moves no state. */
export type DesignPart = 'shape' | 'tasks' | 'rules'

/** What `design open`, `design lint` and `design import` answer: the design and what the gates said. */
export interface DesignGatesResult {
  readonly design: string
  readonly state: DesignState
  readonly goal: string
  readonly revision: string
  readonly gates: ReadonlyArray<{ readonly gate: GateName; readonly status: GateStatus }>
  readonly items: ReadonlyArray<GateItem>
  readonly callers: ReadonlyArray<InterfaceCallers>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  /** The folder or file written; empty for `design lint`, which writes nothing. */
  readonly report: string
}

/** What `design list` answers. */
export interface DesignListResult {
  readonly designs: ReadonlyArray<DesignSummary>
  readonly invalid: ReadonlyArray<InvalidDesign>
  readonly next: string
  /** A list writes nothing. */
  readonly report: ''
}

/** What `design agree` answers. */
export interface DesignAgreeResult {
  readonly design: string
  readonly part: DesignPart
  readonly agreed: boolean
  readonly state: DesignState
  readonly items: ReadonlyArray<GateItem>
  readonly gates: ReadonlyArray<{ readonly gate: GateName; readonly status: GateStatus }>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  /** The items passed over in this call, when any were. */
  readonly passed?: ReadonlyArray<{ readonly n: number; readonly reason: string }> | undefined
  /** Set when the call was an agent's: the agreement is refused (R9), nothing is written. */
  readonly blocked?: true | undefined
  readonly next: string
  readonly report: string
}

/** Whether an interface is implemented at the head, per the sources: the change's contract check, read by the review (decision 85). */
export type Implementation = ContractStatus

/** What `design review` answers. */
export interface DesignReviewResult {
  readonly design: string
  readonly state: DesignState
  readonly goal: string
  readonly revision: string
  readonly onCourse: boolean
  readonly summary: string
  readonly findings: ReadonlyArray<{
    readonly path: string
    readonly line: number
    readonly severity: 'error' | 'warning'
    readonly text: string
  }>
  readonly implementations: ReadonlyArray<Implementation>
  readonly items: ReadonlyArray<GateItem>
  readonly unverified: ReadonlyArray<{ readonly reason: string; readonly verifiedBy: string }>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  readonly report: string
}

/** The six verbs of the `design` noun. */
export interface DesignVerbs {
  readonly open: Verb<DesignGatesResult>
  readonly list: Verb<DesignListResult>
  readonly lint: Verb<DesignGatesResult>
  readonly agree: Verb<DesignAgreeResult>
  readonly review: Verb<DesignReviewResult>
  readonly import: Verb<DesignGatesResult>
  readonly assign: Verb<DesignAssignResult>
}

const emptyGates = (): DesignGatesResult => ({
  design: '',
  state: 'proposed',
  goal: '',
  revision: 'none',
  gates: [],
  items: [],
  callers: [],
  coverage: [],
  sources: [],
  next: '',
  report: ''
})

const emptyList: DesignListResult = { designs: [], invalid: [], next: '', report: '' }

const emptyAgree = (): DesignAgreeResult => ({
  design: '',
  part: 'shape',
  agreed: false,
  state: 'proposed',
  items: [],
  gates: [],
  coverage: [],
  sources: [],
  next: '',
  report: ''
})

const emptyReview = (): DesignReviewResult => ({
  design: '',
  state: 'proposed',
  goal: '',
  revision: 'none',
  onCourse: false,
  summary: '',
  findings: [],
  implementations: [],
  items: [],
  unverified: [],
  coverage: [],
  sources: [],
  next: '',
  report: ''
})

/** One task of the assignment, as `design assign` answers it (decision 105). */
export interface DesignAssignTask {
  /** The phase the task is in, as `tasks.md` orders it. */
  readonly phase: string
  /** The task, as the checklist line names it: the id and the title. */
  readonly name: string
  readonly assignee: string
  readonly dependsOn?: ReadonlyArray<string> | undefined
  readonly claims?: ReadonlyArray<string> | undefined
  /** The tasks file, relative to the krudo root. */
  readonly path: string
  /** The line the task sits on in that file. */
  readonly line: number
}

/** What `design assign` answers (P8): the design, its goal, who builds what, the tree it wrote to `tasks.md`. */
export interface DesignAssignResult {
  readonly design: string
  readonly state: DesignState
  readonly goal?: string | undefined
  readonly agents?: ReadonlyArray<string> | undefined
  readonly tasks: ReadonlyArray<DesignAssignTask>
  readonly next: string
  readonly report: string
}

const emptyAssign = (): DesignAssignResult => ({ design: '', state: 'proposed', tasks: [], next: '', report: '' })

const usage = <R>(empty: R, message: string): VerbResult<R> => ({
  exit: 2,
  result: empty,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface Parsed {
  readonly root: string | undefined
  readonly for: string | undefined
  /** The raw pass values from the command line, before expansion. */
  readonly pass: ReadonlyArray<string>
  /** The raw reason values from the command line, in the order given. */
  readonly reason: ReadonlyArray<string>
  /** The file whose lines replace the command line's reasons, when given. */
  readonly reasonFile: string | undefined
  /** An explicit --agent: the caller disqualifying itself under R9. */
  readonly agent: boolean
  readonly positionals: ReadonlyArray<string>
  readonly help: boolean
}

/** Parses the arguments every design verb takes. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        for: { type: 'string' },
        pass: { type: 'string', multiple: true },
        reason: { type: 'string', multiple: true },
        'reason-file': { type: 'string' },
        agent: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    })
    return {
      root: values.root,
      for: values.for,
      pass: values.pass ?? [],
      reason: values.reason ?? [],
      reasonFile: values['reason-file'],
      agent: values.agent ?? false,
      positionals,
      help: values.help ?? false
    }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

const short = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

// ---------------------------------------------------------------------------
// The gates, numbered and remembered
// ---------------------------------------------------------------------------

interface Run {
  readonly ok: true
  readonly revision: string
  readonly gates: ReadonlyArray<{ readonly gate: GateName; readonly status: GateStatus }>
  readonly items: ReadonlyArray<GateItem>
  readonly callers: ReadonlyArray<InterfaceCallers>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  readonly passedOver: ReadonlyArray<PassOver>
}

/** Runs the gates and numbers what they found, with every pass-over the design remembers; `extra` items join the gates' own before numbering. */
const runNumbered = async (
  design: Design,
  prepared: Prepared,
  ask: AskFn,
  extra?: ReadonlyArray<RawItem>
): Promise<Run | { readonly ok: false; readonly message: string }> => {
  // One table per run, over the same tree the gates read: the symbol check
  // sees what the layer gate sees, and no gate builds a table itself.
  const symbols = await buildSymbolTable(prepared.root, workingTree(prepared.root).files)
  const run = await runGates({
    root: prepared.root,
    design,
    configured: prepared.configured,
    languages: prepared.languages,
    ask,
    symbols
  })
  if (!run.ok) return run
  const passedOver = readGateRun(prepared.root, design.id)?.passedOver ?? []
  const { items, ...rest } = run
  return { ...rest, items: numberItems([...items, ...(extra ?? [])], passedOver), passedOver }
}

/**
 * The sizing warnings of a design's tasks: one per task whose estimated_minutes
 * is absent or outside 30-150. Keys are stable across runs, so a pass-over is
 * recognised the next time (decision 54). A design on which no task carries any
 * of the rich fields is old-shape and gets none — that is how designs written
 * before the fields stay unaffected without a schema version.
 */
export const sizingItems = (design: Design): ReadonlyArray<RawItem> => {
  const tasks = design.phases.flatMap((phase) => phase.tasks)
  const newShape = tasks.some(
    (task) =>
      task.estimated_minutes !== undefined ||
      task.instructions !== undefined ||
      task.style_anchors !== undefined ||
      task.tdd_checklist !== undefined ||
      task.acceptance_criteria !== undefined ||
      task.drift_policy !== undefined
  )
  if (!newShape) return []
  const items: Array<RawItem> = []
  for (const task of tasks) {
    const minutes = task.estimated_minutes
    if (minutes === undefined) {
      items.push({
        kind: 'finding',
        gate: 'plan-sizing',
        key: `plan-sizing:${task.id}:missing`,
        severity: 'warning',
        text: `Task "${task.id}" carries no estimated_minutes (target 30-150).`
      })
    } else if (minutes < 30 || minutes > 150) {
      items.push({
        kind: 'finding',
        gate: 'plan-sizing',
        key: `plan-sizing:${task.id}:outside`,
        severity: 'warning',
        text: `Task "${task.id}" estimates ${minutes} minutes, outside the 30-150 target.`
      })
    }
  }
  return items
}

const gatesResult = (design: Design, run: Run, next: string, report: string): DesignGatesResult => ({
  design: design.id,
  state: design.state,
  goal: design.goal,
  revision: run.revision,
  gates: run.gates,
  items: run.items,
  callers: run.callers,
  coverage: run.coverage,
  sources: run.sources,
  next,
  report
})

const gatesLine = (gates: ReadonlyArray<{ readonly gate: GateName; readonly status: GateStatus }>): string =>
  gates
    .map((g) =>
      g.status === 'clean'
        ? good(`${g.gate} clean`)
        : g.status === 'finding'
          ? bad(`${g.gate} finding`)
          : caution(`${g.gate} unverified`)
    )
    .join(' · ')

const itemLines = (items: ReadonlyArray<GateItem>): ReadonlyArray<string> =>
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

// ---------------------------------------------------------------------------
// makeDesign
// ---------------------------------------------------------------------------

/** Builds the six `design` verbs over a role runner, its port and the gates' question; a test scripts all three. */
export const makeDesign = (deps: DesignDeps): DesignVerbs => {
  const { runRole, modelPort, ask } = deps

  /** What was decided before that bears on the goal: the documents `recall search` reads, asked word by word. */
  const recallFor = async (root: string, goal: string): Promise<ReadonlyArray<string>> => {
    // A root that is no workspace has nothing to recall; a workspace that cannot
    // be listed is a failure the verb ends with, not silence.
    const workspace = await runEffect(resolveWorkspaceIfAny({ start: root }))
    const packages = [...new Set([...(workspace?.packages.map((pkg) => pkg.path) ?? []), root])]
    let memory: ReadonlyArray<RecallDocument> = []
    try {
      memory = memoryDocuments(await runEffect(memoryFilePath(root)))?.documents ?? []
    } catch {
      // A memory that cannot be read contributes nothing.
    }
    const documents = [
      ...packages.flatMap((pkg) => artifactDocuments(pkg, (path) => relativeTo(root, path))),
      ...memory
    ]
    const words = [
      ...new Set(
        goal
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((word) => word.length >= 4)
      )
    ].slice(0, 8)
    const seen = new Map<string, string>()
    for (const word of words) {
      for (const hit of searchDocuments(documents, word, undefined)) {
        const { title, text, path } = hit.document
        const key = `${path}\n${title}`
        if (!seen.has(key)) seen.set(key, `${title}: ${text} (${path})`)
      }
    }
    return [...seen.values()].slice(0, 8)
  }

  /** The Planner's prompt (decision 48): the role with its skill, the project rules and their plan rules, the code map, the architecture and the lint, and the brief. */
  const plannerPrompt = async (
    prepared: Prepared,
    input: Parameters<typeof renderPlannerInput>[0],
    rulesText: string,
    lintText: string,
    brief: Brief | undefined,
    files: ReadonlyArray<string>
  ): Promise<string> => {
    const { root, config } = prepared
    const agentsMd = join(root, 'krudo', 'AGENTS.md')
    // The `## Plan Rules` section is pulled out of the rules so the Planner reads it once,
    // as its own file in `given`, instead of finding it again inside the project rules.
    const agentsText = existsSync(agentsMd) ? readFileSync(agentsMd, 'utf8').trim() : ''
    const { rules: strippedRules, planRules } = planRulesOf(agentsText)
    const projectRules = strippedRules === '' ? undefined : strippedRules
    const skill = boundSkill(config?.skills, 'planner', root)
    let code: string | undefined
    if (config?.codeMap !== false) {
      try {
        const map = codeMap(root, config?.codeMap === undefined ? undefined : { maxChars: config.codeMap.maxChars })
        code = map.text === '' ? undefined : map.text
      } catch {
        // A root with no JavaScript or TypeScript has no code map.
      }
    }
    const given: Array<{ readonly path: string; readonly text: string }> = [
      { path: defaultRulesPath, text: rulesText },
      { path: `krudo rule lint at ${short(input.lint.revision)}`, text: lintText },
      { path: `the source files of the krudo root (${files.length})`, text: files.join('\n') }
    ]
    if (planRules !== undefined) given.push({ path: 'krudo/AGENTS.md ## Plan Rules', text: planRules })
    if (input.recall.length > 0) given.push({ path: 'what was decided before', text: input.recall.join('\n') })
    const layers: ContextLayers = {
      role: skill === undefined ? planner.instructions : withSkill(planner.instructions, skill),
      projectRules,
      code,
      files: given,
      ...(brief === undefined ? {} : { brief: { text: brief.text, rounds: [] } })
    }
    const overrides: ReadonlyArray<RuleOverride> = (config?.ruleOverrides ?? []).map((r) => ({
      rule: r.rule,
      reason: r.reason
    }))
    return `${buildContext(layers, overrides)}\n\n${renderPlannerInput(input)}`
  }

  /** Brings a design into being: writes it, records how it came, runs the gates and writes them. */
  const establish = async (
    design: Design,
    prepared: Prepared,
    how: DesignDecision['decision'],
    channel: DesignDecision['channel']
  ): Promise<VerbResult<DesignGatesResult>> => {
    saveDesign(prepared.root, design)
    record(prepared.root, design.id, {
      at: design.openedAt,
      actor: actorOf(prepared.root),
      channel,
      decision: how,
      targets: [design.goal]
    })
    const run = await runNumbered(design, prepared, ask)
    if (!run.ok) return usage(emptyGates(), run.message)
    saveGateRun(prepared.root, design.id, {
      at: design.openedAt,
      revision: run.revision,
      gates: run.gates,
      items: run.items,
      callers: run.callers,
      coverage: run.coverage,
      sources: run.sources,
      passedOver: run.passedOver
    })
    const open = openItems(run.items)
    const blocked = `The findings above must be resolved before you can agree. Fix each one, or accept it with:\n  krudo feature agree ${design.id} shape --pass <n>[,<n>...] --reason "<why>"\nOnce all items are clear, run:\n  krudo feature agree ${design.id} shape`
    const result = gatesResult(design, run, open.length > 0 ? blocked : nextOf(design), `krudo/designs/${design.id}/`)
    return {
      exit: open.length > 0 ? 1 : 0,
      result,
      text: gatesText(result, design.summary, design.decisions),
      diagnostics: []
    }
  }

  // ----- design open -----------------------------------------------------

  const openVerb: Verb<DesignGatesResult> = {
    name: 'feature_plan',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyGates(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyGates(), text: openHelp, diagnostics: [] }
      if (parsed.positionals.length === 0)
        return usage(emptyGates(), 'design open takes one goal: the text of what is to be built')
      if (parsed.positionals.length > 1) return usage(emptyGates(), 'design open takes one goal: quote the text')
      const goal = parsed.positionals[0]!
      if (!goal.trim()) return usage(emptyGates(), 'design open takes one goal: the text of what is to be built')
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyGates(), prepared.message)
      const rules = loadRules(prepared.root)
      if (!rules.ok) return usage(emptyGates(), rules.message)

      let brief: Brief | undefined
      if (parsed.for !== undefined) {
        const found = await briefOf(prepared.root, parsed.for)
        if (!found.ok) return usage(emptyGates(), found.message)
        brief = found.brief
      }

      const lintAnswer = lint({ root: prepared.root, languages: prepared.languages })
      if (!lintAnswer.ok) return usage(emptyGates(), lintAnswer.message)
      const linted = lintAnswer.result
      const tree = workingTree(prepared.root)
      const files = sourceFiles(tree.files).slice(0, 400)
      const violations = [...linted.findings, ...linted.grandfathered].map((f) => `${f.path}:${f.line}  ${f.rule}`)
      const unverified = linted.unverified.map((u) => `${u.path} (${u.reason})`)
      const coverage = coverageLine(linted.coverage, linted.unverified)
      const input = {
        goal,
        ...(brief === undefined
          ? {}
          : {
              brief: { text: brief.text, requirements: brief.requirements.filter((r) => r.agreed).map((r) => r.name) }
            }),
        architecture: architectureOf(rules.rules),
        lint: { revision: tree.revision, violations, unverified, coverage },
        files,
        recall: await recallFor(prepared.root, goal)
      }
      const prompt = await plannerPrompt(
        prepared,
        input,
        readFileSync(join(prepared.root, defaultRulesPath), 'utf8'),
        [coverage, ...violations.map((v) => `violation: ${v}`), ...unverified.map((u) => `unverified: ${u}`)].join(
          '\n'
        ),
        brief,
        files
      )

      const spinner = spin('Planning…')
      const proposal = await Effect.runPromise(runRole(planner, input, prompt, modelPort)).finally(() => spinner.stop())
      if (proposal.status === 'refused') {
        const attempts = `${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}`
        return {
          exit: 1,
          result: emptyGates(),
          text: '',
          diagnostics: [
            `krudo: the Planner refused (${attempts}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`
          ]
        }
      }
      const now = new Date().toISOString()
      const design: Design = {
        id: newDesignId(),
        goal,
        ...(brief === undefined ? {} : { brief: brief.id }),
        openedAt: now,
        baseCommit: tree.revision,
        source: 'planner',
        state: 'proposed',
        summary: proposal.output!.summary,
        decisions: proposal.output!.decisions,
        interfaces: proposal.output!.interfaces,
        phases: proposal.output!.phases
      }
      const opened = await establish(design, prepared, 'opened', howSent(context))
      // The Planner's drafted rules ride along: saved when the draft names any.
      if (proposal.output!.rules !== undefined && proposal.output!.rules.length > 0) {
        saveDesignRules(prepared.root, design.id, proposal.output!.rules)
      }
      return opened
    }
  }

  // ----- design list -----------------------------------------------------

  const listVerb: Verb<DesignListResult> = {
    name: 'feature_list',
    run: async (args, cwd) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyList, messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyList, text: listHelp, diagnostics: [] }
      if (parsed.positionals.length > 0) return usage(emptyList, 'design list takes no argument')
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyList, prepared.message)
      const listed = listDesigns(prepared.root)
      const result: DesignListResult = {
        ...listed,
        report: '',
        next: listed.designs.length > 0 ? listed.designs[0]!.next : 'Open a design with krudo feature plan "<goal>".'
      }
      return { exit: 0, result, text: listText(result), diagnostics: [] }
    }
  }

  // ----- design lint -----------------------------------------------------

  const lintVerb: Verb<DesignGatesResult> = {
    name: 'feature_lint',
    run: async (args, cwd) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyGates(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyGates(), text: lintHelp, diagnostics: [] }
      if (parsed.positionals.length !== 1) return usage(emptyGates(), 'design lint takes one design id')
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyGates(), prepared.message)
      const read = readDesign(prepared.root, parsed.positionals[0]!)
      if (!read.ok) return usage(emptyGates(), read.message)
      const rules = loadRules(prepared.root)
      if (!rules.ok) return usage(emptyGates(), rules.message)
      const run = await runNumbered(read.design, prepared, ask)
      if (!run.ok) return usage(emptyGates(), run.message)
      const open = openItems(run.items)
      const result = gatesResult(
        read.design,
        run,
        open.length > 0
          ? `The findings above must be resolved before you can agree. Fix each one, or accept it with:\n  krudo feature agree ${read.design.id} shape --pass <n>[,<n>...] --reason "<why>"\nOnce all items are clear, run:\n  krudo feature agree ${read.design.id} shape`
          : nextOf(read.design),
        ''
      )
      return {
        exit: open.length > 0 ? 1 : 0,
        result,
        text: gatesText(result, read.design.summary, []),
        diagnostics: []
      }
    }
  }

  // ----- design agree ----------------------------------------------------

  const agreeVerb: Verb<DesignAgreeResult> = {
    name: 'feature_agree',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyAgree(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyAgree(), text: agreeHelp, diagnostics: [] }
      const [id, part, ...rest] = parsed.positionals
      if (id === undefined || part === undefined || rest.length > 0)
        return usage(emptyAgree(), 'design agree takes a design id and a part: shape, tasks, or rules')
      if (part !== 'shape' && part !== 'tasks' && part !== 'rules')
        return usage(emptyAgree(), `"${part}" is not a part of a design: shape, tasks, or rules`)
      if (parsed.pass.length > 0 && parsed.reason.length === 0 && parsed.reasonFile === undefined) {
        return usage(emptyAgree(), '--pass <n>[,<n>...] and a --reason go together')
      }
      if (parsed.pass.length === 0 && (parsed.reason.length > 0 || parsed.reasonFile !== undefined)) {
        return usage(emptyAgree(), '--reason goes with --pass')
      }
      if (parsed.reason.length > 0 && parsed.reasonFile !== undefined) {
        return usage(emptyAgree(), 'give the reasons with --reason or --reason-file, not both')
      }
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyAgree(), prepared.message)
      const read = readDesign(prepared.root, id)
      if (!read.ok) return usage(emptyAgree(), read.message)
      const rules = loadRules(prepared.root)
      if (!rules.ok) return usage(emptyAgree(), rules.message)
      // The rules part has one precondition of its own: the file must be there
      // to be agreed. A file that does not read is its message; an absent one is
      // a clean nothing-to-agree. Either way nothing is written.
      if (part === 'rules') {
        const drafted = readDesignRules(prepared.root, read.design.id)
        if (!drafted.ok) return usage(emptyAgree(), drafted.message)
        if (!('rules' in drafted))
          return usage(
            emptyAgree(),
            `design ${read.design.id} has no rules.yaml: nothing to agree (the Planner drafts it in krudo feature plan, or write krudo/designs/${read.design.id}/rules.yaml)`
          )
      }
      // The ledger is read before the gates: agreeing a part that is already agreed
      // is a read and an answer, not a gate run, and the door must not put a
      // question to the user about it.
      const ledger = decisionsOf(prepared.root, read.design.id)
      const agreedAlready = (what: DesignPart): boolean => ledger.some((d) => d.decision === `${what} agreed`)
      if (agreedAlready(part)) {
        return usage(emptyAgree(), `the ${part} of design ${read.design.id} is already agreed: ${nextOf(read.design)}`)
      }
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
      const now = () => new Date().toISOString()
      const actor = actorOf(prepared.root)
      const channel = howSent(context)
      const agree = (design: Design, decision: DesignDecision['decision']): DesignAgreeResult['state'] => {
        record(prepared.root, design.id, { at: now(), actor, channel, decision, targets: [part] })
        return design.state
      }

      // The sizing question is asked with the tasks, not the shape: the plan's estimates are
      // agreed when its tasks are, and the findings then block and pass over like any other.
      const extra = part === 'tasks' ? sizingItems(read.design) : []
      const run = await runNumbered(read.design, prepared, ask, extra)
      if (!run.ok) return usage(emptyAgree(), run.message)
      let items = run.items
      let passed: ReadonlyArray<{ n: number; reason: string }> | undefined
      let passedOver = run.passedOver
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
          record(prepared.root, read.design.id, {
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
      saveGateRun(prepared.root, read.design.id, {
        at: now(),
        revision: run.revision,
        gates: run.gates,
        items,
        callers: run.callers,
        coverage: run.coverage,
        sources: run.sources,
        passedOver
      })
      const open = openItems(items)
      const gatesView = { gates: run.gates, coverage: run.coverage, sources: run.sources }
      if (open.length > 0) {
        record(prepared.root, read.design.id, {
          at: now(),
          actor,
          channel,
          decision: 'agree refused',
          reason: open[0]!.text,
          targets: [part, ...open.map((item) => item.key)]
        })
        const result: DesignAgreeResult = {
          design: read.design.id,
          part,
          agreed: false,
          state: read.design.state,
          items,
          ...gatesView,
          ...(passed === undefined ? {} : { passed }),
          next: `The findings above must be resolved before you can agree. Fix each one, or accept it with:\n  krudo feature agree ${read.design.id} ${part} --pass <n>[,<n>...] --reason "<why>"\nOnce all items are clear, run:\n  krudo feature agree ${read.design.id} ${part}`,
          report: designFile(read.design.id, 'decisions.jsonl')
        }
        return { exit: 1, result, text: agreeText(result), diagnostics: [] }
      }

      // Rules are optional: agreeing them records the ledger line and moves no
      // state, so a design without rules reaches agreed exactly as before.
      const next: DesignState =
        part === 'rules'
          ? read.design.state
          : part === 'shape'
            ? agreedAlready('tasks')
              ? 'agreed'
              : 'shape-agreed'
            : agreedAlready('shape')
              ? 'agreed'
              : 'tasks-agreed'
      const updated: Design = { ...read.design, state: next }
      saveDesign(prepared.root, updated)
      agree(updated, `${part} agreed`)
      const result: DesignAgreeResult = {
        design: updated.id,
        part,
        agreed: true,
        state: next,
        items,
        ...gatesView,
        ...(passed === undefined ? {} : { passed }),
        next: nextOf(updated),
        report: designFile(updated.id, 'decisions.jsonl')
      }
      return { exit: 0, result, text: agreeText(result), diagnostics: [] }
    }
  }

  // ----- design review ---------------------------------------------------

  const reviewVerb: Verb<DesignReviewResult> = {
    name: 'feature_review',
    run: async (args, cwd) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyReview(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyReview(), text: reviewHelp, diagnostics: [] }
      if (parsed.positionals.length !== 1) return usage(emptyReview(), 'design review takes one design id')
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyReview(), prepared.message)
      const read = readDesign(prepared.root, parsed.positionals[0]!)
      if (!read.ok) return usage(emptyReview(), read.message)
      const design = read.design
      if (design.state !== 'agreed' && design.state !== 'shape-agreed') {
        return usage(
          emptyReview(),
          `agree the shape of design ${design.id} first: krudo feature agree ${design.id} shape`
        )
      }

      const run = await runNumbered(design, prepared, ask)
      if (!run.ok) return usage(emptyReview(), run.message)
      const items = run.items

      // What the head shows of the design: each task's paths, and whether each interface is implemented (decision 56).
      const tree = workingTree(prepared.root)
      const inTree = new Set(tree.files)
      const isThere = (path: string): boolean => inTree.has(path) || existsSync(join(prepared.root, path))
      const lineCount = (path: string): number => {
        try {
          return readFileSync(join(prepared.root, path), 'utf8').split('\n').length
        } catch {
          return 0
        }
      }
      const tasks = design.phases
        .flatMap((phase) => phase.tasks)
        .map((task) => ({
          id: task.id,
          paths: task.paths.map((p) => {
            const there = isThere(p.path)
            return { path: p.path, exists: there, lines: there ? lineCount(p.path) : 0 }
          })
        }))
      // Whether each interface is implemented, read by the change's contract check (decision 85): one reading for both.
      const sources: Array<Source> = [...run.sources]
      const checked = await contractOf(
        design,
        {
          root: prepared.root,
          head: run.revision,
          configured: prepared.configured,
          languages: prepared.languages,
          ask
        },
        tree,
        tree.revision
      )
      const implementations: ReadonlyArray<Implementation> = checked.contract
      for (const answered of checked.sources) {
        if (!sources.some((s) => s.source === answered.source && s.query === answered.query)) sources.push(answered)
      }
      const unverified: Array<{ reason: string; verifiedBy: string }> = checked.items
        .filter((item: ChangeRawItem) => item.kind === 'unverified')
        .map((item) => ({ reason: item.text, verifiedBy: item.verifiedBy ?? '' }))

      const input: DesignReviewInput = {
        design: { goal: design.goal, summary: design.summary, interfaces: design.interfaces, phases: design.phases },
        atHead: {
          revision: run.revision,
          tasks,
          implementations: implementations.map((impl) => ({
            interface: impl.interface,
            status:
              impl.status === 'implemented'
                ? ('implemented' as const)
                : impl.status === 'unverified'
                  ? ('unverified' as const)
                  : ('missing' as const),
            where: impl.status === 'implemented' ? impl.where : '',
            detail: impl.detail
          }))
        },
        gateAnchors: items
          .filter((item) => item.line !== undefined && item.kind === 'finding')
          .map((item) => `${item.path}:${item.line}`),
        items: items.map((item) => `${item.n}  ${item.kind}  ${item.gate}  ${item.text}`)
      }
      const proposal = await Effect.runPromise(
        runRole(designReviewer, input, await reviewPrompt(prepared, input), modelPort)
      )
      const writeRun = (
        review:
          | {
              at: string
              revision: string
              onCourse: boolean
              summary: string
              findings: DesignReviewResult['findings']
            }
          | undefined
      ): void => {
        saveGateRun(prepared.root, design.id, {
          at: review?.at ?? new Date().toISOString(),
          revision: run.revision,
          gates: run.gates,
          items,
          callers: run.callers,
          coverage: run.coverage,
          sources,
          passedOver: run.passedOver,
          ...(review === undefined ? {} : { review })
        })
      }
      if (proposal.status === 'refused') {
        // A refused review replaces nothing: the gates are written, the last review stays as it was.
        writeRun(readGateRun(prepared.root, design.id)?.review)
        return {
          exit: 1,
          result: {
            ...emptyReview(),
            design: design.id,
            state: design.state,
            goal: design.goal,
            revision: run.revision,
            items,
            implementations,
            unverified,
            sources,
            report: designFile(design.id, 'findings.json')
          },
          text: '',
          diagnostics: [
            `krudo: the review was refused (${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`
          ]
        }
      }
      const review = {
        at: new Date().toISOString(),
        revision: run.revision,
        onCourse: proposal.output!.onCourse,
        summary: proposal.output!.summary,
        findings: proposal.output!.findings
      }
      writeRun(review)
      const offCourse = review.findings.length > 0 || !review.onCourse
      const result: DesignReviewResult = {
        design: design.id,
        state: design.state,
        goal: design.goal,
        revision: run.revision,
        onCourse: review.onCourse,
        summary: review.summary,
        findings: review.findings,
        implementations,
        items,
        unverified,
        coverage: run.coverage,
        sources,
        next: offCourse ? 'Fix what the review named, then run krudo feature review again.' : nextOf(design),
        report: designFile(design.id, 'findings.json')
      }
      const exit = offCourse || openItems(items).length > 0 || unverified.length > 0 ? 1 : 0
      return { exit, result, text: reviewText(result), diagnostics: [] }
    }
  }

  // ----- design import ---------------------------------------------------

  const importVerb: Verb<DesignGatesResult> = {
    name: 'feature_import',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyGates(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyGates(), text: importHelp, diagnostics: [] }
      if (parsed.positionals.length !== 1)
        return usage(emptyGates(), 'design import takes one folder: the OpenSpec change to bring in')
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyGates(), prepared.message)
      const rules = loadRules(prepared.root)
      if (!rules.ok) return usage(emptyGates(), rules.message)
      const here = canonical(cwd)
      const named = parsed.positionals[0]!
      const dir = canonical(resolve(here, isAbsolute(named) ? named : named))
      const read = (name: string): string | undefined => {
        const file = join(dir, name)
        return existsSync(file) ? readFileSync(file, 'utf8') : undefined
      }
      const proposal = read('proposal.md')
      const designMd = read('design.md')
      const tasksMd = read('tasks.md')
      for (const [name, text] of [
        ['proposal.md', proposal],
        ['design.md', designMd],
        ['tasks.md', tasksMd]
      ] as const) {
        if (text === undefined)
          return usage(emptyGates(), `${name} is not in ${named}: design import takes an OpenSpec change folder`)
      }
      const now = new Date().toISOString()
      const revision = workingTree(prepared.root).revision
      const design: Design = {
        id: newDesignId(),
        goal: goalOf(proposal!),
        openedAt: now,
        baseCommit: revision,
        source: 'import',
        // The tasks keep their ticks through the import, but the design itself always comes back proposed: the user agrees it again.
        state: 'proposed',
        summary: summaryOf(proposal!),
        decisions: [],
        interfaces: interfacesOf(designMd!, prepared.root),
        phases: tasksOf(tasksMd!, prepared.root)
      }
      return establish(design, prepared, 'imported', howSent(context))
    }
  }

  // ----- design assign ---------------------------------------------------

  /** The assignment's prompt: the role (with the design slot's skill, S6) and the project rules, then the tasks, the roster and the claims. */
  const assignPrompt = (prepared: Prepared, input: OrchestratorInput): string => {
    const agentsMd = join(prepared.root, 'krudo', 'AGENTS.md')
    const projectRules = existsSync(agentsMd) ? readFileSync(agentsMd, 'utf8').trim() || undefined : undefined
    const skill = boundSkill(prepared.config?.skills, 'orchestrator', prepared.root)
    const layers: ContextLayers = {
      role: skill === undefined ? orchestrator.instructions : withSkill(orchestrator.instructions, skill),
      projectRules
    }
    const overrides: ReadonlyArray<RuleOverride> = (prepared.config?.ruleOverrides ?? []).map((r) => ({
      rule: r.rule,
      reason: r.reason
    }))
    return `${buildContext(layers, overrides)}\n\n${renderOrchestratorInput(input)}`
  }

  /**
   * The claim ids of the workspace, for R6's gate. A root that is no
   * workspace holds none. A workspace that cannot be listed, or whose claim
   * files cannot be read, is not read as holding none: that failure is thrown
   * for the verb to end with, since the gate would otherwise refuse every
   * claim a task names and send the reader after the brief.
   */
  const claimIdsOf = async (cwd: string, root: string | undefined): Promise<ReadonlyArray<string>> => {
    const workspace = await runEffect(resolveWorkspaceIfAny({ start: cwd, root }))
    if (workspace === undefined) return []
    const indexed = await runEffect(claimIndex(workspace))
    // A claim file that fails to load leaves its claims out of the index, so
    // silence here is not absence: the verb ends, naming the file and message.
    if (indexed.errors.length > 0) {
      const detail = indexed.errors.map((error) => `${error.file}: ${error.message}`).join('; ')
      throw new Error(`a claim file cannot be loaded: ${detail}`)
    }
    return indexed.claims.map((claim) => claim.id)
  }

  /**
   * The agreed phases with each task's assignment taken from the proposal by
   * task id: its assignee, dependencies and claims. Nothing else of the
   * proposal is kept, so a model that rewords a title or a phase changes no
   * agreed word (decision 105: the Planner's phases stay the spine). The gate
   * has seen that every task is assigned exactly once.
   */
  const withAssignment = (
    phases: ReadonlyArray<PhaseRow>,
    assignment: ReadonlyArray<OrchestratorPhase>
  ): ReadonlyArray<PhaseRow> => {
    const byId = new Map(assignment.flatMap((phase) => phase.tasks).map((task) => [task.id, task]))
    return phases.map((phase) => ({
      ...phase,
      tasks: phase.tasks.map((task) => {
        const proposed = byId.get(task.id)
        return proposed === undefined
          ? task
          : {
              ...task,
              assignee: proposed.assignee,
              ...(proposed.dependsOn === undefined ? {} : { dependsOn: proposed.dependsOn }),
              ...(proposed.claims === undefined ? {} : { claims: proposed.claims })
            }
      })
    }))
  }

  const assignVerb: Verb<DesignAssignResult> = {
    name: 'feature_assign',
    run: async (args, cwd, context) => {
      let parsed: Parsed
      try {
        parsed = parse(args)
      } catch (e) {
        return usage(emptyAssign(), messageOf(e))
      }
      if (parsed.help) return { exit: 0, result: emptyAssign(), text: assignHelp, diagnostics: [] }
      if (parsed.positionals.length !== 1)
        return usage(emptyAssign(), 'design assign takes one design id: the agreed design to assign')
      const prepared = await prepareRoot(cwd, parsed.root)
      if (!prepared.ok) return usage(emptyAssign(), prepared.message)
      const id = parsed.positionals[0]!
      const read = readDesign(prepared.root, id)
      if (!read.ok) return usage(emptyAssign(), read.message)
      const design = read.design
      if (design.state !== 'agreed') {
        const result: DesignAssignResult = {
          design: id,
          state: design.state,
          tasks: [],
          next: nextOf(design),
          report: designFile(id, 'decisions.jsonl')
        }
        return {
          exit: 1,
          result,
          text: `Design ${id} is ${design.state}. Assign it when it is agreed.\n\nNext: ${nextOf(design)}`,
          diagnostics: []
        }
      }
      const roster = readRoster(prepared.root, { roster: prepared.config?.designs?.roster })
      if (roster.agents.length === 0) {
        const folder = rosterFolder(prepared.root, prepared.config?.designs?.roster)
        const result: DesignAssignResult = {
          design: id,
          state: design.state,
          tasks: [],
          next: `Add krudo/agents/<name>.md to ${relativeTo(prepared.root, folder)} — no code, description required — then krudo agents lint.`,
          report: ''
        }
        return {
          exit: 1,
          result,
          text: `The roster holds no agent to assign to.\n\n${result.next}`,
          diagnostics: []
        }
      }
      const agents: ReadonlyArray<OrchestratorAgent> = roster.agents.map((agent) => ({
        name: agent.name,
        edit: agent.permissions?.edit ?? [],
        ...(agent.description === '' ? {} : { description: agent.description })
      }))
      let claimIds: ReadonlyArray<string>
      try {
        claimIds = await claimIdsOf(cwd, parsed.root)
      } catch (error) {
        const next = `Run krudo feature assign ${id} again once the workspace can be read.`
        return {
          exit: 1,
          result: { ...emptyAssign(), design: id, state: design.state, next },
          text: '',
          diagnostics: [`krudo: the claims of the workspace could not be read: ${messageOf(error)}. ${next}`]
        }
      }
      const input: OrchestratorInput = {
        goal: design.goal,
        phases: design.phases,
        roster: agents,
        claimIds
      }
      const proposal = await Effect.runPromise(runRole(orchestrator, input, assignPrompt(prepared, input), modelPort))
      if (proposal.status === 'refused') {
        const attempts = `${proposal.attempts} attempt${proposal.attempts === 1 ? '' : 's'}`
        const next = `Run krudo feature assign ${id} again once the reasons are addressed.`
        return {
          exit: 1,
          result: { ...emptyAssign(), design: id, state: design.state, next },
          text: '',
          diagnostics: [
            `krudo: the Orchestrator refused (${attempts}):\n${proposal.reasons.map((r) => `  - ${r}`).join('\n')}`
          ]
        }
      }
      const assigned = {
        ...design,
        phases: withAssignment(design.phases, proposal.output!.phases)
      }
      saveDesign(prepared.root, assigned)
      const tasksFile = designFile(id, 'tasks.md')
      const checklist = readFileSync(join(prepared.root, tasksFile), 'utf8').split('\n')
      // The checklist is read for the line a task stands on, ticked or not: a
      // task delivered by an agreed change is already [x] when it is assigned.
      const lineOf = (taskId: string): number =>
        checklist.findIndex((line) => line.startsWith(`- [ ] ${taskId} `) || line.startsWith(`- [x] ${taskId} `)) + 1
      // The answer is read off the design as it was written, never off the proposal.
      const tasks: ReadonlyArray<DesignAssignTask> = assigned.phases.flatMap((phase) =>
        phase.tasks.map((task) => ({
          phase: phase.name,
          name: `${task.id} ${task.title}`,
          assignee: task.assignee!,
          ...(task.dependsOn === undefined || task.dependsOn.length === 0 ? {} : { dependsOn: task.dependsOn }),
          ...(task.claims === undefined || task.claims.length === 0 ? {} : { claims: task.claims }),
          path: tasksFile,
          line: lineOf(task.id)
        }))
      )
      const builders = new Set(tasks.map((task) => task.assignee))
      // The assignment changes what the agents will build, so it goes on the ledger after the write, naming the agents.
      record(prepared.root, id, {
        at: new Date().toISOString(),
        actor: actorOf(prepared.root),
        channel: howSent(context),
        decision: 'assigned',
        targets: [...builders]
      })
      const result: DesignAssignResult = {
        design: id,
        state: design.state,
        goal: design.goal,
        agents: roster.agents.map((agent) => agent.name).filter((name) => builders.has(name)),
        tasks,
        next: "Hand the tasks to their agents; accept a worker's diff only through krudo change open. A change that delivers some of the design's tasks says so with --delivers <task ids>.",
        report: tasksFile
      }
      return { exit: 0, result, text: assignText(result), diagnostics: [] }
    }
  }

  return {
    open: openVerb,
    list: listVerb,
    lint: lintVerb,
    agree: agreeVerb,
    review: reviewVerb,
    import: importVerb,
    assign: assignVerb
  }
}

// ---------------------------------------------------------------------------
// Reading an OpenSpec change (decision 57)
// ---------------------------------------------------------------------------

/** The paths a text cites in backticks: one with a path separator, or a bare name the tree holds a file by. */
const citedPathsOf = (text: string, root: string): ReadonlyArray<string> =>
  citedPaths(text, (word) => statSync(join(root, word), { throwIfNoEntry: false })?.isFile() === true)

/** The goal: the proposal's first heading, else its first paragraph. */
const goalOf = (proposal: string): string => {
  const heading = proposal.split('\n').find((line) => line.startsWith('# '))
  if (heading !== undefined) return heading.slice(2).trim()
  return (proposal.split('\n').find((line) => line.trim() !== '') ?? '').trim()
}

/** The summary: the proposal without its headings (they would nest inside design.md), as the paragraphs they head. */
const summaryOf = (proposal: string): string =>
  proposal
    .split('\n')
    .filter((line) => !/^#{1,6}\s/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 4000)

/** The name a signature gives its interface: the identifier it declares, when it declares one. */
const nameInSignature = (signature: string): string | undefined => {
  const match =
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+|class\s+|interface\s+|type\s+|const\s+|func\s+|def\s+|fn\s+)?([A-Za-z_$][\w$]*)\s*(?:[(:<]|\s*=)/.exec(
      signature
    )
  if (match === null) return undefined
  const name = match[1]!
  return [
    'function',
    'class',
    'interface',
    'type',
    'const',
    'export',
    'default',
    'async',
    'func',
    'def',
    'fn',
    'new',
    'return'
  ].includes(name)
    ? undefined
    : name
}

/** The interfaces of a `design.md`: one per fenced block, named by its signature when it declares one and else by the heading above it, filed at the first path cited since that heading. */
const interfacesOf = (designMd: string, root: string): ReadonlyArray<PlannerInterface> => {
  const interfaces: Array<PlannerInterface> = []
  const lines = designMd.split('\n')
  let heading = ''
  let since: Array<string> = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.startsWith('```')) {
      const body: Array<string> = []
      for (i = i + 1; i < lines.length && !lines[i]!.startsWith('```'); i++) body.push(lines[i]!)
      const signature = body.join('\n').trim()
      const path = citedPathsOf(since.join('\n'), root)[0] ?? ''
      interfaces.push({
        name:
          (nameInSignature(signature) ?? heading.replace(/^#+\s*/, '').trim()) || `Interface ${interfaces.length + 1}`,
        signature,
        path,
        new: false,
        rules: []
      })
      since = []
      continue
    }
    if (/^#{1,6}\s/.test(line)) {
      heading = line
      since = []
      continue
    }
    since.push(line)
  }
  return interfaces
}

/**
 * Splits the project's agent file into its rules and its `## Plan Rules`
 * section, so the Planner is told the section once, as its own file, instead
 * of finding it twice inside the rules. The section runs from the first
 * `## Plan Rules` heading to the next `## ` heading (exclusive) or to the end;
 * a second occurrence is left in place — dedup is not this helper's job.
 */
export const planRulesOf = (projectRules: string): { rules: string; planRules: string | undefined } => {
  const lines = projectRules.split('\n')
  const start = lines.findIndex((line) => line.startsWith('## Plan Rules'))
  if (start === -1) return { rules: projectRules, planRules: undefined }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i]!.startsWith('## ')) {
      end = i
      break
    }
  }
  // Only the ends are trimmed; the blank runs a file keeps inside itself stay as they are.
  const planRules = lines.slice(start, end).join('\n').trim()
  const rules = [...lines.slice(0, start), ...lines.slice(end)].join('\n').trim()
  return { rules, planRules }
}

/**
 * The tasks of a `tasks.md`: every checklist item under its heading; a cited path that is not in the tree is new.
 * The OpenSpec import reads the body checklist only: none of the rich frontmatter fields is carried.
 */
const tasksOf = (tasksMd: string, root: string): ReadonlyArray<PlannerPhase> => {
  type ImportedTask = Omit<PlannerPhase['tasks'][number], 'paths'> & {
    paths: Array<PlannerPhase['tasks'][number]['paths'][number]>
    assignee?: string
    dependsOn?: Array<string>
    claims?: Array<string>
    done?: boolean
  }
  const phases: Array<{ name: string; goal: string; tasks: Array<PlannerPhase['tasks'][number]> }> = []
  let count = 0
  // The sub-items of the checklist row being read: the annotations `renderTasksMd` writes (F7).
  let current: ImportedTask | undefined
  for (const line of tasksMd.split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      phases.push({ name: line.replace(/^#+\s*/, '').trim(), goal: '', tasks: [] })
      current = undefined
      continue
    }
    const sub = /^ {2}- (.+)$/.exec(line)
    if (sub !== null && current !== undefined) {
      const text = sub[1]!
      const depends = /^depends on: (.+)$/.exec(text)
      const serves = /^serves: (.+)$/.exec(text)
      const pathItem = /^(new: )?`([^`]+)`$/.exec(text)
      if (depends !== null) current.dependsOn = depends[1]!.split(/\s*,\s*/).filter((s) => s !== '')
      else if (serves !== null) current.claims = serves[1]!.split(/\s*,\s*/).filter((s) => s !== '')
      else if (pathItem !== null) {
        const path = pathItem[2]!
        current.paths = [
          ...current.paths.filter((p) => p.path !== path),
          { path, new: pathItem[1] !== undefined || !existsSync(join(root, path)) }
        ]
      }
      continue
    }
    const item = /^- \[(?<tick>[ xX])\] (?<rest>.*)$/.exec(line)
    if (item === null) continue
    count += 1
    current = undefined
    const rest = item.groups!['rest']!.trim()
    const first = rest.split(/\s+/)[0]!
    const id = /^\d+(\.\d+)*[.)]?$/.test(first) ? first.replace(/[.)]$/, '') : `T${count}`
    const paths = citedPathsOf(rest, root).map((path) => ({ path, new: !existsSync(join(root, path)) }))
    const tail = /\s+—\s+([a-z0-9-]+)\s*$/.exec(rest)
    const withoutTail = tail === null ? rest : rest.slice(0, tail.index)
    const numbered = withoutTail.replace(/`([^`]+)`/g, '$1').replace(/^\d+(\.\d+)*[.)]?\s+/, '')
    const title = (numbered.startsWith(`${id} `) ? numbered.slice(id.length + 1) : numbered)
      .replace(/\s{2,}/g, ' ')
      .trim()
    if (phases.length === 0) phases.push({ name: 'Tasks', goal: '', tasks: [] })
    const ticked = item.groups!['tick'] === 'x' || item.groups!['tick'] === 'X'
    const task: ImportedTask = {
      id,
      title,
      paths,
      ...(ticked ? { done: true } : {}),
      ...(tail === null ? {} : { assignee: tail[1]! })
    }

    current = task
    phases[phases.length - 1]!.tasks.push(task)
  }
  return phases
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const gatesText = (result: DesignGatesResult, summary: string, decisions: ReadonlyArray<PlannerDecision>): string => {
  const lines: Array<string> = [`design ${result.design} ${result.state}: ${result.goal}`, '', `  ${summary}`, '']
  if (decisions.length > 0) {
    lines.push('decisions for the user:', '')
    decisions.forEach((decision, i) => {
      lines.push(`  ${i + 1}. ${decision.question}`)
      for (const option of decision.options) lines.push(quiet(`       - ${option}`))
      lines.push(quiet(`       recommended: ${decision.recommendation}`), '')
    })
  }
  lines.push(`${quiet('gates:')} ${gatesLine(result.gates)}`)
  lines.push(quiet(sourcesLine(result.sources)))
  lines.push(quiet(`coverage: ${coverageLine(result.coverage, [])}`))
  if (result.items.length > 0) lines.push('', ...itemLines(result.items))
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const listText = (result: DesignListResult): string => {
  if (result.designs.length === 0 && result.invalid.length === 0)
    return `${head('no design under the krudo root')}\n\n${quiet('next:')} ${result.next}`
  const lines: Array<string> = [head(`${result.designs.length} design${result.designs.length === 1 ? '' : 's'}`)]
  for (const design of result.designs) {
    lines.push(
      `  ${design.id}  ${design.state.padEnd(13)}${design.goal}${
        design.brief === undefined ? '' : quiet(`  (brief ${design.brief})`)
      }${design.tasks.total === 0 ? '' : quiet(`  (tasks ${design.tasks.done}/${design.tasks.total})`)}`,
      quiet(`    next: ${design.next}`)
    )
  }
  for (const invalid of result.invalid) lines.push(caution(`  ${invalid.path}  invalid: ${invalid.reason}`))
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const agreeText = (result: DesignAgreeResult): string => {
  const passedOver = result.items.filter((item) => item.passed !== undefined)
  const open = result.items.filter((item) => item.passed === undefined)
  const said = result.agreed
    ? good(`the ${result.part} of design ${result.design} is agreed (${result.state})`)
    : bad(`the ${result.part} of design ${result.design} is not agreed: ${count(open.length, 'item')} still open`)
  const lines: Array<string> = [said, '']
  if (open.length > 0) lines.push(...itemLines(open), '')
  if (passedOver.length > 0) lines.push(quiet(`${passedOver.length} passed over:`), ...itemLines(passedOver), '')
  if (result.passed !== undefined && result.passed.length > 0) {
    lines.push(...result.passed.map((p) => quiet(`passed over in this call: item ${p.n} — ${p.reason}`)), '')
  }
  lines.push(`${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

const assignText = (result: DesignAssignResult): string => {
  const lines: Array<string> = [head(`design ${result.design}: assigned`), '']
  for (const task of result.tasks) {
    lines.push(
      `  ${quiet(task.name)} — ${good(task.assignee)}  ${task.path}:${task.line}${
        task.dependsOn !== undefined && task.dependsOn.length > 0 ? ` (after ${task.dependsOn.join(', ')})` : ''
      }`
    )
  }
  lines.push('', `  next: ${result.next}`)
  return lines.join('\n')
}

const reviewText = (result: DesignReviewResult): string => {
  const onCourse = result.onCourse && result.findings.length === 0
  const lines: Array<string> = [
    onCourse
      ? good(`design ${result.design} at ${short(result.revision)}: on course`)
      : bad(`design ${result.design} at ${short(result.revision)}: off course`),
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
  if (result.implementations.length > 0) {
    lines.push('interfaces at the head:', '')
    for (const impl of result.implementations) {
      lines.push(
        `  ${impl.interface}  ${impl.status}${impl.where === '' ? '' : ` at ${impl.where}`}${impl.detail === '' ? '' : quiet(` — ${impl.detail}`)}`
      )
    }
    lines.push('')
  }
  const open = result.items.filter((item) => item.passed === undefined)
  if (open.length > 0) lines.push(...itemLines(open), '')
  for (const u of result.unverified) lines.push(caution(`unverified: ${u.reason} — verified by ${u.verifiedBy}`))
  lines.push(quiet(sourcesLine(result.sources)), '', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

/** `count` as the coverage line says it: a number and a noun that agrees with it. */
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const ROOT_LINE = `The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top; --root is a path relative to the current directory.`

const GATES = `The four code gates then read the tree, the rules and the sources, and never call
a model: touched-paths (every task lists a path, and each is in the tree or
marked new:), layers (the imports of the touched files against the rules, and
a cycle through a touched file), blast-radius (who calls each interface,
asked of the sources of designs.sources; an interface that is not new claims
a count, and it must equal what they return) and interfaces (each names a file, and each annotation a rule of
the rules file). A check that could not run is unverified, never clean.`

const openHelp = `krudo feature plan: the Planner proposes the shape of the work

Calls the model once. The Planner reads the goal, the architecture as
krudo/architecture/rules.yaml states it, what krudo rule lint finds at the
head, the source files of the krudo root, what was decided before, and the
brief when one is named with --for; it proposes a summary, the interfaces,
phases with tasks and the paths they touch, and the decisions it needs from
you. A pure gate refuses a proposal that names no path for a task, an
interface without a file, or an annotation that is not layer/target.
${GATES}

The design is written under krudo/designs/<id>/ as five files: design.md,
interfaces.md, tasks.md, findings.json and decisions.jsonl. Only you agree
it: krudo feature agree.

${ROOT_LINE}

Usage:
  krudo feature plan "<goal>" [--for <brief>] [--root <dir>] [--json]
  krudo feature plan --help

Arguments:
  goal   What is to be built, in your words. Quote it.

Options:
  --for <brief>    The brief the design is for; its text and agreed
                   requirements are given to the Planner
  --root <dir>     The krudo root
  --json           Print JSON instead of text
  -h, --help       Show what this command does

Exit codes:
  0  Proposed, and every gate clean
  1  Proposed, with a finding or a check that could not run (the design is
     written); or the Planner refused (nothing is written)
  2  Usage error, including no rules file

Example:
  $ krudo feature plan "Let a shopper remove an item from the cart"
  design d_1a2b3c4d5e6f proposed: Let a shopper remove an item from the cart

    The cart line gets a Remove button that calls DELETE /cart/items/:id.

  gates: touched-paths clean · layers clean · blast-radius unverified · interfaces clean
    1  unverified  blast-radius  who calls interface "removeItem" could not be asked: no source is configured. To verify: add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.

  next: krudo feature agree d_1a2b3c4d5e6f shape`

const listHelp = `krudo feature list: every design and what it waits for

Reads krudo/designs/ and names each design with its state and the command
that takes it further, newest first. A folder that cannot be read is named
with the reason and never stops the list. No model is called, and nothing
is written.

${ROOT_LINE}

Usage:
  krudo feature list [--root <dir>] [--json]
  krudo feature list --help

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Listed, whether or not there is a design

Example:
  $ krudo feature list
  1 design
    d_1a2b3c4d5e6f  proposed      Let a shopper remove an item from the cart
      next: krudo feature agree d_1a2b3c4d5e6f shape`

const lintHelp = `krudo feature lint: the code gates again at the head

Runs the four code gates over a design at the head of its krudo root, with
every pass-over the design remembers, and numbers what they found: a finding
or a check that could not run is item n, which krudo feature agree --pass <n>[,<n>...]
names. No model is called, and nothing is written.

${GATES}

${ROOT_LINE}

Usage:
  krudo feature lint <design> [--root <dir>] [--json]
  krudo feature lint --help

Arguments:
  design   The design's id, as krudo feature list names it

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Every gate clean, or everything it found passed over
  1  A finding, or a check that could not run
  2  Usage error

Example:
  $ krudo feature lint d_1a2b3c4d5e6f
  design d_1a2b3c4d5e6f proposed: Let a shopper remove an item from the cart

  gates: touched-paths clean · layers finding · blast-radius clean · interfaces clean
    1  finding  layers  internal/domain/order.go:3 imports internal/storage, which the layer domain forbids: The domain depends only on its own ports.

  next: krudo feature agree d_1a2b3c4d5e6f shape`

const agreeHelp = `krudo feature agree: the user agrees the shape, the tasks, or the rules

Only the user agrees. The code gates run first (no model is called), and the
agreement is refused, and recorded as refused, while any item is open or any
check could not run, unless you pass it over with --pass <n> --reason "<why>".
Agreeing the shape accepts the summary, the interfaces and the phases;
agreeing the tasks accepts the task list. A design is agreed when both are.
Agreeing the rules accepts the non-deterministic rules the Planner drafted;
the design's state does not move, because rules are optional.
Every decision is appended to krudo/designs/<id>/decisions.jsonl with the
time, who, through which channel, and why. Never run it for the user.

${ROOT_LINE}

Usage:
  krudo feature agree <design> shape|tasks|rules [--pass <n>[,<n>...] --reason "<why>"] [--root <dir>] [--json]
  krudo feature agree --help

Arguments:
  design   The design's id
  part     What to agree: shape (the summary, the interfaces, the phases),
           tasks (the phases and tasks), or rules (the non-deterministic
           rules the Planner drafted)

Options:
  --pass <n>[,<n>...]  Pass one or more items over, as krudo feature lint
                       numbered them. Accepts repeated flags (--pass 1 --pass 2),
                       comma-separated values (--pass 1,2,3), and ranges
                       (--pass 1-3). Repeat the pair to give each --pass its own
                       reason (--pass 1 --reason "a" --pass 2 --reason "b").
  --reason "<why>"     Why they are passed over; required with --pass. One
                       --reason for all items, or one per --pass in order, or
                       --reason-file with one line per item.
  --reason-file <file> One reason per line, paired with the items of --pass
                       in order; replaces --reason
  --agent              Take the call for an agent's (R9 blocks it)
  --root <dir>         The krudo root
  --json               Print JSON instead of text
  -h, --help           Show what this command does

Exit codes:
  0  Agreed
  1  Refused: an item is open
  2  Usage error

Example:
  $ krudo feature agree d_1a2b3c4d5e6f shape
  the shape of design d_1a2b3c4d5e6f is not agreed: 1 item still open

    1  unverified  blast-radius  who calls interface "removeItem" could not be asked: no source is configured. To verify: add designs.sources to krudo.config.ts: agent-lsp (a language server) or codebase-memory (a graph). Without a source, only file-path matches are shown.

  next: krudo feature agree d_1a2b3c4d5e6f shape --pass 1 --reason "No source on this machine"

  $ krudo feature agree d_1a2b3c4d5e6f shape --pass 1,2,3 --reason "No source on this machine"
  $ krudo feature agree d_1a2b3c4d5e6f shape --pass 1-3 --reason "No source on this machine"`

const reviewHelp = `krudo feature review: the tasks against the agreed shape at the head

Needs the shape agreed. Calls the model once. The code gates run at the head
first; then the Planner, as a reviewer, is given the design as agreed and
what the head shows of it — which paths of each task are there, and whether
each interface is implemented, asked of the sources of designs.sources (a
source locating the symbol in the file the design names; in another file it
is elsewhere, and a source that knows no such symbol is missing) — and
says what the tasks amount to, whether the work is on course, and every risk
it can see. Each finding must be anchored at a file and line of a touched
file that exists, and none may repeat a code gate. The review is written to
krudo/designs/<id>/findings.json.

${ROOT_LINE}

Usage:
  krudo feature review <design> [--root <dir>] [--json]
  krudo feature review --help

Arguments:
  design   The design's id

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  On course: no finding, no open item, nothing unverified
  1  Off course, a finding, an open item, or a check that could not run
  2  Usage error, including a shape not yet agreed`

const importHelp = `krudo feature import: bring an OpenSpec change in as a design

Reads proposal.md, design.md and tasks.md from the folder of an OpenSpec
change and writes a design from them; no model is called. The goal is the
proposal's first heading, else its first paragraph; the summary is the rest
of the proposal. Each fenced block of design.md is an interface, named by
the heading above it and filed at the first path cited since that heading.
Each checklist item of tasks.md is a task under its heading; a cited path
that is not in the tree is marked new:. The code gates run as for krudo
feature plan.

${ROOT_LINE}

Usage:
  krudo feature import <folder> [--root <dir>] [--json]
  krudo feature import --help

Arguments:
  folder   The OpenSpec change's folder, relative to the current directory

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Imported, and every gate clean
  1  Imported, with a finding or a check that could not run
  2  Usage error`

const assignHelp = `krudo feature assign: the Orchestrator builds the task tree

Calls the model once (the Orchestrator role; KRUDO_MODEL_REPLAY answers it in
tests). Takes an agreed design and the roster (krudo/agents, or designs.roster
when the config names one) and assigns every task to one agent whose edit
globs cover the task's paths, ordering the tasks with dependencies. The gates are
code, not a model: a task with no assignee, an assignee off the roster, a
path outside the assignee's edit globs, a cycle in the dependencies, or a
claim the workspace does not hold refuses the assignment. The Orchestrator
assigns; it does not redesign: the tasks keep their ids, titles and paths.

A design that is not agreed is refused: agree the shape and the tasks first.
Writes the assignment to krudo/designs/<id>/tasks.md, and appends an assigned
decision naming the agents to krudo/designs/<id>/decisions.jsonl. A worker's
diff is accepted only through krudo change open — never applied directly.

${ROOT_LINE}

Usage:
  krudo feature assign <design> [--root <dir>] [--json]
  krudo feature assign --help

Arguments:
  design   The design's id

Options:
  --root <dir>   The krudo root
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  Assigned: tasks.md written, and the assigned decision recorded
  1  Refused: the design is not agreed, the roster is empty, the Orchestrator
     refused, or the claims of the workspace could not be read
  2  Usage error

Example:
  $ krudo feature assign d_1a2b3c4d5e6f
  design d_1a2b3c4d5e6f: assigned

    T1  Declare the port — shipper
        internal/domain/order.go
    T2  Write the test — shipper
        new: internal/domain/port_test.go

  next: Hand the tasks to their agents; accept a worker's diff only through krudo change open. A change that delivers some of the design's tasks says so with --delivers <task ids>.`

/** The architecture as the Planner reads it: each layer, what it includes and what it forbids. */
const architectureOf = (rules: Rules): Parameters<typeof renderPlannerInput>[0]['architecture'] =>
  rules.layers.map((layer) => ({
    name: layer.name,
    includes: [...layer.include.paths, ...layer.include.packages.map((p) => `package ${p}`)],
    forbids: layer.forbidImport.map((f) => ({
      target: f.targets.join(', '),
      severity: f.severity,
      rationale: f.rationale
    }))
  }))

// ---------------------------------------------------------------------------
// The real verbs, and the commands
// ---------------------------------------------------------------------------

/** The review's prompt: the role with its skill and the project rules, then what was given. */
const reviewPrompt = async (prepared: Prepared, input: DesignReviewInput): Promise<string> => {
  const agentsMd = join(prepared.root, 'krudo', 'AGENTS.md')
  const projectRules = existsSync(agentsMd) ? readFileSync(agentsMd, 'utf8').trim() || undefined : undefined
  const skill = boundSkill(prepared.config?.skills, 'planner', prepared.root)
  const layers: ContextLayers = {
    role: skill === undefined ? designReviewer.instructions : withSkill(designReviewer.instructions, skill),
    projectRules
  }
  const overrides: ReadonlyArray<RuleOverride> = (prepared.config?.ruleOverrides ?? []).map((r) => ({
    rule: r.rule,
    reason: r.reason
  }))
  return `${buildContext(layers, overrides)}\n\n${renderDesignReviewInput(input)}`
}

/** The real `design` verbs: the Planner and its review through the real model port, the gates asking through the real \`ask\`. */
export const designVerbs: DesignVerbs = makeDesign({ runRole, modelPort, ask: askEvidence })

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

/** The six `krudo feature` commands, on the real verbs. */
export const designOpen: Command = commandOf(
  'feature plan',
  designVerbs.open,
  openHelp,
  'The Planner proposes the shape of the work; the code gates check it'
)
export const designList: Command = commandOf(
  'feature list',
  designVerbs.list,
  listHelp,
  'Every design, with its state and its next step'
)
export const designLint: Command = commandOf(
  'feature lint',
  designVerbs.lint,
  lintHelp,
  'The code gates again at the head; no model'
)
export const designAgree: Command = commandOf(
  'feature agree',
  designVerbs.agree,
  agreeHelp,
  'The user agrees the shape, or the tasks (user only)'
)
export const designReview: Command = commandOf(
  'feature review',
  designVerbs.review,
  reviewHelp,
  'The tasks against the agreed shape at the head'
)
export const designAssign: Command = commandOf(
  'feature assign',
  designVerbs.assign,
  assignHelp,
  'The Orchestrator assigns the agreed tasks to the roster; a model is called'
)
export const designImport: Command = commandOf(
  'feature import',
  designVerbs.import,
  importHelp,
  'Bring an OpenSpec change in as a design; no model'
)
