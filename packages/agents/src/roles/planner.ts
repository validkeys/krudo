import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// PlannerInput — what the Planner is given
// ---------------------------------------------------------------------------

/** One layer of the architecture as the rules file states it. */
export interface PlannerLayer {
  readonly name: string
  /** The path globs that make a file part of the layer. */
  readonly includes: ReadonlyArray<string>
  /** What the layer may not import. */
  readonly forbids: ReadonlyArray<{ readonly target: string; readonly severity: string; readonly rationale: string }>
}

/** What the Planner is given: the goal, the architecture as the rules and the tree show it, and what was decided before. */
export interface PlannerInput {
  /** What is to be built, in the user's words. */
  readonly goal: string
  /** The brief the design is for: its text and the requirements the user agreed. */
  readonly brief?: { readonly text: string; readonly requirements: ReadonlyArray<string> } | undefined
  readonly architecture: ReadonlyArray<PlannerLayer>
  /** `krudo rule lint` at the head: what violates the rules, what could not be evaluated, and the coverage line. */
  readonly lint: {
    readonly revision: string
    readonly violations: ReadonlyArray<string>
    readonly unverified: ReadonlyArray<string>
    readonly coverage: string
  }
  /** The source files of the krudo root, relative to it. */
  readonly files: ReadonlyArray<string>
  /** What was decided before that bears on the goal, as `recall search` finds it. */
  readonly recall: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// PlannerOutput — D1
// ---------------------------------------------------------------------------

/** A path a task touches: relative to the krudo root, and `new` when it does not exist yet. */
export const PlannerPath = Schema.Struct({
  path: Schema.NonEmptyString,
  new: Schema.Boolean
})
export type PlannerPath = typeof PlannerPath.Type

/**
 * One style anchor of a task: the file, the lines and the note. The anchor is
 * copied from the user's plan rules, never invented by the model.
 */
export const PlannerStyleAnchor = Schema.Struct({
  path: Schema.NonEmptyString,
  lines: Schema.String,
  note: Schema.String
})
export type PlannerStyleAnchor = typeof PlannerStyleAnchor.Type

/** One task: what to do, and the paths it touches. */
export const PlannerTask = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  paths: Schema.Array(PlannerPath),
  /** The minutes the task should take; the target is 30-150. */
  estimated_minutes: Schema.optional(Schema.Number),
  /** The style anchors the task follows, copied from the user's plan rules. */
  style_anchors: Schema.optional(Schema.Array(PlannerStyleAnchor)),
  /** The step-by-step directions for the task. */
  instructions: Schema.optional(Schema.String),
  /** How the task is driven test-first; at least one entry starts with "Run:". */
  tdd_checklist: Schema.optional(Schema.Array(Schema.String)),
  /** What is true when the task is done, each in one checkable sentence. */
  acceptance_criteria: Schema.optional(Schema.Array(Schema.String)),
  /** What to do when the work drifts outside the task's paths. */
  drift_policy: Schema.optional(Schema.String)
})
export type PlannerTask = typeof PlannerTask.Type

/** One phase of the work: a goal in business terms and the tasks that reach it. */
export const PlannerPhase = Schema.Struct({
  name: Schema.NonEmptyString,
  goal: Schema.NonEmptyString,
  tasks: Schema.Array(PlannerTask),
  /** The milestone id of the phase, e.g. m0, m1. */
  id: Schema.optional(Schema.String),
  /** What the phase delivers, in business terms. */
  deliverables: Schema.optional(Schema.Array(Schema.String)),
  /** The ids of the phases this one waits for. */
  dependencies: Schema.optional(Schema.Array(Schema.String)),
  /** True on the one dedicated review/acceptance phase. */
  acceptance: Schema.optional(Schema.Boolean)
})
export type PlannerPhase = typeof PlannerPhase.Type

/** One interface: a signature, the file it lives in or will, the callers it is claimed to have, and the rules it is held to. */
export const PlannerInterface = Schema.Struct({
  name: Schema.NonEmptyString,
  /** The signature as TypeScript, whatever the language of the file: a contract, not code. */
  signature: Schema.NonEmptyString,
  /** Relative to the krudo root. */
  path: Schema.NonEmptyString,
  new: Schema.Boolean,
  /** How many call sites the interface has at the head; the blast-radius gate asks the sources. */
  callers: Schema.optional(Schema.Number),
  /** The rules the interface is held to, each `layer/target` as the rules file names them. */
  rules: Schema.Array(Schema.String)
})
export type PlannerInterface = typeof PlannerInterface.Type

/** A decision the Planner needs from the user before the shape is agreed. */
export const PlannerDecision = Schema.Struct({
  question: Schema.NonEmptyString,
  options: Schema.Array(Schema.String),
  recommendation: Schema.NonEmptyString
})
export type PlannerDecision = typeof PlannerDecision.Type

/** One non-deterministic rule the work must keep, drafted for the user to agree. */
export const PlannerRule = Schema.Struct({
  id: Schema.NonEmptyString,
  text: Schema.NonEmptyString
})
export type PlannerRule = typeof PlannerRule.Type

/** The Planner's proposal (D1). */
export const PlannerOutput = Schema.Struct({
  summary: Schema.NonEmptyString,
  // Optional: an empty draft is the common case — most rules are redundant with the code gates.
  rules: Schema.optional(Schema.Array(PlannerRule)),
  interfaces: Schema.Array(PlannerInterface),
  phases: Schema.Array(PlannerPhase),
  decisions: Schema.Array(PlannerDecision)
})
export type PlannerOutput = typeof PlannerOutput.Type

/** Whether a path is one under the krudo root: relative, in posix form, with no dot segment and no glob character. */
export const isRootPath = (path: string): boolean =>
  path !== '' &&
  !path.startsWith('/') &&
  !path.endsWith('/') &&
  !path.includes('\\') &&
  !/[\]*?\s]/.test(path) &&
  path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')

/** Whether an annotation is shaped `layer/target`, the way a rule id is written. */
export const isRuleAnnotation = (annotation: string): boolean => /^[^/\s]+\/\S/.test(annotation)

// ---------------------------------------------------------------------------
// planner — the Role
// ---------------------------------------------------------------------------

/**
 * The Planner role.
 *
 * Given a goal and the architecture as it stands, the Planner proposes the
 * shape of the work: the interfaces, the phases, the tasks with the paths
 * they touch, and the decisions it needs from the user. It invents no path it
 * was not given and no rule the architecture does not state. It changes
 * nothing: the code gates read the tree, and only the user agrees.
 */
export const planner: Role<PlannerInput, PlannerOutput> = {
  name: 'planner',
  kind: 'judgment',

  instructions: `You are the Planner for a software project that uses krudo.

You have been given a goal, the architecture of the project as its rules file
states it, what the rules lint finds at the head, the source files of the
project, and the decisions that were made before. Propose the shape of the
work that reaches the goal. You change nothing: the code gates check what you
propose, and only the user agrees it.

Rules:
- Write a summary in business terms: what will be different when this is done.
- Draft the few rules no gate checks, in rules: one rule per item, with ids
  R1, R2, …; omit any rule a gate already checks (layer imports, task scope,
  interface contracts, claim coverage); an empty rules list is the honest
  answer for most work.
- Name every interface the work adds or changes: its name, its signature as
  TypeScript, the file it lives in (or will: new: true), how many call sites
  it has at the head, and the rules it is held to, each as layer/target.
- Divide the work into phases; each phase has a goal and tasks; each task
  lists every path it touches, relative to the krudo root. Mark a path that
  does not exist yet with new: true.
- Every task also carries estimated_minutes (target 30-150), a tdd_checklist
  with at least one step that starts with "Run:", acceptance_criteria, a
  drift_policy, and its step-by-step instructions.
- A task's style_anchors are copied only from the plan rules given in the
  prompt's context, never invented.
- Make the last phase the dedicated acceptance phase, marked acceptance:
  true; its tasks verify the work, each with non-empty acceptance_criteria
  and a "Run:" step in its tdd_checklist.
- Every interface's file is touched by some task, and an interface that is
  not new says how many call sites it has at the head (callers).
- List the decisions you need from the user: the question, the options, and
  your recommendation.
- Invent no path the project does not have unless you mark it new.
- Invent no rule: an annotation is a rule id of the rules file.
  A rule this design adds is no rule yet: while the rules file does not hold it,
  cite none for that interface.

Respond with valid JSON:
{
  "summary": "<what will be different>",
  "rules": [ { "id": "R1", "text": "<a rule no gate checks>" } ],
  "interfaces": [
    { "name": "<name>", "signature": "<TypeScript signature>", "path": "<file>",
      "new": false, "callers": 2, "rules": ["<layer>/<target>"] }
  ],
  "phases": [
    { "name": "<phase>", "goal": "<business goal>", "tasks": [
      { "id": "T1", "title": "<what to do>", "paths": [ { "path": "<file>", "new": false } ],
        "estimated_minutes": 45,
        "style_anchors": [ { "path": "<file>", "lines": "<lines>", "note": "<the style to follow>" } ],
        "instructions": "<step-by-step directions>",
        "tdd_checklist": ["Run: <command>", "Verify: <what is true>"],
        "acceptance_criteria": ["<what is true when the task is done>"],
        "drift_policy": "<what to do when the work drifts>" }
    ] },
    { "name": "Review & acceptance", "goal": "Verify the implementation is complete and clean",
      "acceptance": true, "tasks": [{ "id": "TN", "title": "Run krudo feature review and pnpm check; fix all findings",
      "paths": [ { "path": "<file>", "new": false } ],
      "estimated_minutes": 60,
      "tdd_checklist": ["Run: pnpm check", "Run: krudo feature review <id>", "Verify: exit 0, no findings"],
      "acceptance_criteria": ["krudo feature review passes", "pnpm check clean"],
      "drift_policy": "Stop immediately if files outside the design's paths are required." }] }
  ],
  "decisions": [
    { "question": "<question>", "options": ["<option>"], "recommendation": "<option>" }
  ]
}`,

  schema: PlannerOutput,

  gate: (output: PlannerOutput, _input: PlannerInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // Phases and tasks.
    if (output.phases.length === 0) reasons.push('The proposal has no phase.')
    const ids = new Set<string>()
    for (const phase of output.phases) {
      if (phase.tasks.length === 0) reasons.push(`Phase "${phase.name}" has no task.`)
      for (const task of phase.tasks) {
        if (ids.has(task.id)) reasons.push(`Task id "${task.id}" is used twice.`)
        ids.add(task.id)
        if (task.paths.length === 0) reasons.push(`Task "${task.id}" lists no path.`)
        for (const { path } of task.paths) {
          if (!isRootPath(path)) reasons.push(`"${path}" in task "${task.id}" is not a path under the krudo root.`)
        }
      }
    }

    // The acceptance phase is the proof the work will be verified: one phase,
    // the last, keyed off the acceptance flag and never off the phase's name.
    const accepting = output.phases.filter((phase) => phase.acceptance === true)
    if (accepting.length !== 1) {
      reasons.push(`The proposal holds ${accepting.length} acceptance phases, and exactly one is required.`)
    } else {
      const acceptance = accepting[0]!
      if (output.phases[output.phases.length - 1] !== acceptance) {
        reasons.push('The acceptance phase is not the last phase.')
      }
      for (const task of acceptance.tasks) {
        const criteria = task.acceptance_criteria ?? []
        if (criteria.length === 0)
          reasons.push(`Task "${task.id}" of the acceptance phase lists no acceptance criterion.`)
        if (!(task.tdd_checklist ?? []).some((entry) => entry.includes('Run:'))) {
          reasons.push(`Task "${task.id}" of the acceptance phase lists no tdd step with "Run:".`)
        }
      }
    }

    // Interfaces.
    const touched = new Set(
      output.phases.flatMap((phase) => phase.tasks.flatMap((task) => task.paths.map((p) => p.path)))
    )
    for (const iface of output.interfaces) {
      if (!iface.signature.trim()) reasons.push(`Interface "${iface.name}" has no signature.`)
      if (!isRootPath(iface.path))
        reasons.push(`"${iface.path}" of interface "${iface.name}" is not a path under the krudo root.`)
      if (!touched.has(iface.path))
        reasons.push(`Interface "${iface.name}" names ${iface.path}, and no task touches it.`)
      for (const rule of iface.rules) {
        if (!isRuleAnnotation(rule)) reasons.push(`"${rule}" of interface "${iface.name}" is not layer/target.`)
      }
      // The blast radius is stated by the Planner and checked by the sources (D4): an interface that exists claims its callers.
      if (!iface.new && iface.callers === undefined) {
        reasons.push(`Interface "${iface.name}" is not new and claims no caller count.`)
      }
      if (iface.callers !== undefined && (!Number.isInteger(iface.callers) || iface.callers < 0)) {
        reasons.push(`Interface "${iface.name}" claims ${iface.callers} callers: a count is a whole number from zero.`)
      }
    }

    // Decisions.
    for (const decision of output.decisions) {
      if (!decision.question.trim()) reasons.push('A decision has no question.')
      if (!decision.recommendation.trim()) reasons.push(`The decision "${decision.question}" has no recommendation.`)
    }

    // The rules draft.
    const ruleIds = new Set<string>()
    for (const rule of output.rules ?? []) {
      if (ruleIds.has(rule.id)) reasons.push(`rule id "${rule.id}" is used twice`)
      ruleIds.add(rule.id)
      if (!rule.text.trim()) reasons.push(`rule "${rule.id}" has no text`)
    }

    return reasons
  }
}

// ---------------------------------------------------------------------------
// renderPlannerInput — the input as the prompt shows it
// ---------------------------------------------------------------------------

/** The Planner's input as text, after the context: what was given, so the answer can be checked against it. */
export const renderPlannerInput = (input: PlannerInput): string => {
  const lines: Array<string> = ['## The goal', '', input.goal, '']
  if (input.brief !== undefined) {
    lines.push('## The brief', '', input.brief.text, '')
    if (input.brief.requirements.length > 0) {
      lines.push('The requirements the user agreed:', ...input.brief.requirements.map((r) => `- ${r}`), '')
    }
  }
  lines.push('## The architecture', '')
  for (const layer of input.architecture) {
    lines.push(`### Layer ${layer.name}`, `Includes: ${layer.includes.join(', ') || 'nothing'}`)
    for (const forbid of layer.forbids) {
      lines.push(`- Must not import ${forbid.target} (${forbid.severity}): ${forbid.rationale}`)
    }
    lines.push('')
  }
  lines.push(
    `## krudo rule lint at ${input.lint.revision === 'none' ? 'no revision' : input.lint.revision.slice(0, 7)}`,
    '',
    input.lint.coverage,
    ''
  )
  lines.push(
    input.lint.violations.length > 0
      ? `Violations: ${input.lint.violations.join('; ')}`
      : 'No violation of the rules at the head.'
  )
  lines.push(
    input.lint.unverified.length > 0
      ? `Could not be evaluated: ${input.lint.unverified.join('; ')}`
      : 'Every file was evaluated.',
    ''
  )
  lines.push(`## The source files of the project (${input.files.length})`, '', ...input.files, '')
  if (input.recall.length > 0) lines.push('## What was decided before', '', ...input.recall.map((r) => `- ${r}`), '')
  return lines.join('\n').trimEnd()
}

// ---------------------------------------------------------------------------
// The review of a design: the tasks against the agreed shape at the head
// ---------------------------------------------------------------------------

/** What the review is given: the design as agreed, what the head shows of it, and what the code gates found. */
export interface DesignReviewInput {
  readonly design: {
    readonly goal: string
    readonly summary: string
    readonly interfaces: ReadonlyArray<PlannerInterface>
    readonly phases: ReadonlyArray<PlannerPhase>
  }
  readonly atHead: {
    readonly revision: string
    /** Each task's paths at the head: whether the file is there, and how many lines it has. */
    readonly tasks: ReadonlyArray<{
      readonly id: string
      readonly paths: ReadonlyArray<{ readonly path: string; readonly exists: boolean; readonly lines: number }>
    }>
    /** Whether each interface is implemented at the head, per the sources. */
    readonly implementations: ReadonlyArray<{
      readonly interface: string
      readonly status: 'implemented' | 'missing' | 'unverified'
      readonly where: string
      readonly detail: string
    }>
  }
  /** The `path:line` of every finding of the code gates that has a line. */
  readonly gateAnchors: ReadonlyArray<string>
  /** The code gates' items, as the user reads them. */
  readonly items: ReadonlyArray<string>
}

/** One advisory finding of the review, anchored where it applies. */
export const ReviewFinding = Schema.Struct({
  path: Schema.NonEmptyString,
  /** 1-based. */
  line: Schema.Number,
  severity: Schema.Union([Schema.Literal('error'), Schema.Literal('warning')]),
  text: Schema.NonEmptyString
})
export type ReviewFinding = typeof ReviewFinding.Type

/** The review's output: whether the tasks still deliver the agreed shape, a summary, and findings. */
export const DesignReviewOutput = Schema.Struct({
  onCourse: Schema.Boolean,
  summary: Schema.NonEmptyString,
  findings: Schema.Array(ReviewFinding)
})
export type DesignReviewOutput = typeof DesignReviewOutput.Type

/** The review's input as text. */
export const renderDesignReviewInput = (input: DesignReviewInput): string => {
  const lines: Array<string> = [
    '## The design as agreed',
    '',
    `Goal: ${input.design.goal}`,
    '',
    input.design.summary,
    ''
  ]
  for (const iface of input.design.interfaces) {
    lines.push(
      `### Interface ${iface.name} (${iface.path}${iface.new ? ', new' : ''})`,
      '',
      '```ts',
      iface.signature,
      '```',
      ''
    )
    if (iface.rules.length > 0) lines.push(`Held to: ${iface.rules.join(', ')}`, '')
  }
  for (const phase of input.design.phases) {
    lines.push(`### Phase ${phase.name}: ${phase.goal}`)
    for (const task of phase.tasks) {
      lines.push(`- ${task.id} ${task.title}: ${task.paths.map((p) => `${p.new ? 'new: ' : ''}${p.path}`).join(', ')}`)
      if (task.estimated_minutes !== undefined) lines.push(`  est. ${task.estimated_minutes}m`)
      if (task.acceptance_criteria !== undefined && task.acceptance_criteria.length > 0) {
        lines.push(`  criteria: ${task.acceptance_criteria.join('; ')}`)
      }
      if (task.tdd_checklist !== undefined && task.tdd_checklist.length > 0) {
        lines.push(`  tdd: ${task.tdd_checklist.join('; ')}`)
      }
    }
    lines.push('')
  }
  const at = input.atHead
  lines.push(`## The head (${at.revision === 'none' ? 'no revision' : at.revision.slice(0, 7)})`, '')
  for (const task of at.tasks) {
    const paths = task.paths.map((p) => (p.exists ? p.path : `${p.path} (not there)`)).join(', ')
    lines.push(`- ${task.id}: ${paths}`)
  }
  lines.push('')
  for (const impl of at.implementations) {
    lines.push(
      `- ${impl.interface}: ${impl.status}${impl.where !== '' ? ` at ${impl.where}` : ''}${impl.detail !== '' ? ` — ${impl.detail}` : ''}`
    )
  }
  lines.push('')
  lines.push('## The code gates', '')
  lines.push(input.items.length > 0 ? input.items.join('\n') : 'Every code gate is clean.', '')
  return lines.join('\n').trimEnd()
}

/**
 * The Planner as a reviewer of its own kind of artifact: the tasks of an
 * agreed design against the shape at the head. A judgment, so it is the
 * `planner` name with another schema and gate. It advises: every finding is
 * anchored where it applies, and none repeats what the code gates already said.
 */
export const designReviewer: Role<DesignReviewInput, DesignReviewOutput> = {
  name: 'planner',
  kind: 'judgment',

  instructions: `You are reviewing a design that the user agreed, against the head of the repository.

You are given the design (its goal, its summary, its interfaces, its phases and tasks) and what the head shows of it: which paths of each task are there, whether each interface is implemented, and what the code gates found.

Say whether the tasks still deliver the agreed shape. Name every risk and every drift you can see, each anchored at the file and line it applies to, inside a file the design touches that exists at the head. Do not repeat what the code gates found.

Rules:
- Say whether the work is on course (onCourse: true|false).
- When onCourse is true, findings must be empty.
- Every finding has a path among the touched files that exist, a line from 1 to the file's last line, a severity, and a text.
- An empty text is not allowed.

Respond with valid JSON:
{
  "onCourse": true|false,
  "summary": "<what the tasks amount to at the head>",
  "findings": [
    { "path": "<file>", "line": 12, "severity": "error"|"warning", "text": "<the risk or the drift>" }
  ]
}`,

  schema: DesignReviewOutput,

  gate: (output: DesignReviewOutput, input: DesignReviewInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []
    const files = new Map<string, number>()
    for (const task of input.atHead.tasks) {
      for (const p of task.paths) if (p.exists) files.set(p.path, p.lines)
    }
    const anchors = new Set(input.gateAnchors)
    for (const finding of output.findings) {
      const where = `${finding.path}:${finding.line}`
      if (!files.has(finding.path)) {
        reasons.push(`${finding.path} is not a touched file that exists at HEAD.`)
        continue
      }
      const last = files.get(finding.path)!
      if (!Number.isInteger(finding.line) || finding.line < 1 || finding.line > last) {
        reasons.push(`${where}: line ${finding.line} is not a line of ${finding.path} (1 to ${last}).`)
      }
      if (anchors.has(where)) reasons.push(`${where} repeats a finding of the code gates.`)
      if (!finding.text.trim()) reasons.push(`${where}: the finding's text is empty.`)
    }
    if (output.onCourse && output.findings.length > 0) reasons.push('onCourse is true beside a finding.')
    return reasons
  }
}
