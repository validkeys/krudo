import { matchesGlob } from 'node:path'
import { Schema } from 'effect'
import type { Role } from '../role.js'
import { PlannerPath } from './planner.js'
import type { PlannerPhase } from './planner.js'

// ---------------------------------------------------------------------------
// OrchestratorInput — what the orchestrator is given (R4)
// ---------------------------------------------------------------------------

/** One agent of the roster, as the assignment gate reads it. */
export interface OrchestratorAgent {
  readonly name: string
  /** The edit globs a task's paths must fall inside. */
  readonly edit: ReadonlyArray<string>
  /** What the agent is for; the prompt shows it so the assignment can be sensible. */
  readonly description?: string | undefined
}

/**
 * What the orchestrator is given (R4): an agreed design's phases and tasks,
 * the roster, and the claim ids the design's brief holds.
 */
export interface OrchestratorInput {
  readonly goal: string
  readonly phases: ReadonlyArray<PlannerPhase>
  readonly roster: ReadonlyArray<OrchestratorAgent>
  readonly claimIds: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// OrchestratorOutput — the task tree (R5, decision 105)
// ---------------------------------------------------------------------------

/** One task as the assignment holds it: the agreed task, enriched. */
export const OrchestratorTask = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  paths: Schema.Array(PlannerPath),
  assignee: Schema.NonEmptyString,
  /** The task ids this one waits for; left out when it waits for none. */
  dependsOn: Schema.optional(Schema.Array(Schema.String)),
  /** The claim ids the task serves; left out when it serves none. */
  claims: Schema.optional(Schema.Array(Schema.String))
})
export type OrchestratorTask = typeof OrchestratorTask.Type

/** One phase as the assignment holds it: the agreed phase, its tasks enriched. */
export const OrchestratorPhase = Schema.Struct({
  name: Schema.NonEmptyString,
  goal: Schema.NonEmptyString,
  tasks: Schema.Array(OrchestratorTask)
})
export type OrchestratorPhase = typeof OrchestratorPhase.Type

/** The Orchestrator's output (R5): the agreed phases, each task with its assignment. */
export const OrchestratorOutput = Schema.Struct({
  phases: Schema.Array(OrchestratorPhase)
})
export type OrchestratorOutput = typeof OrchestratorOutput.Type

// ---------------------------------------------------------------------------
// The gate — R6 (decision 106)
// ---------------------------------------------------------------------------

/** Whether two lists of paths hold the same files in the same order. */
const samePaths = (
  a: ReadonlyArray<{ path: string; new: boolean }>,
  b: ReadonlyArray<{ path: string; new: boolean }>
): boolean => a.length === b.length && a.every((p, i) => p.path === b[i]!.path && p.new === b[i]!.new)

/** Whether the dependsOn graph over the tasks has a cycle, by depth-first colouring. */
const hasCycle = (edges: ReadonlyMap<string, ReadonlyArray<string>>): string | undefined => {
  const state = new Map<string, 1 | 2>()
  const visit = (id: string, stack: ReadonlyArray<string>): string | undefined => {
    const mark = state.get(id)
    if (mark === 2) return undefined
    if (mark === 1) return `${[...stack, id].join(' -> ')}`
    state.set(id, 1)
    for (const dep of edges.get(id) ?? []) {
      const why = visit(dep, [...stack, id])
      if (why !== undefined) return why
    }
    state.set(id, 2)
    return undefined
  }
  for (const id of edges.keys()) {
    const why = visit(id, [])
    if (why !== undefined) return why
  }
  return undefined
}

/**
 * The orchestrator's gate, in code (R6). The assignment assigns the agreed
 * tasks — it does not redesign them: every task of the design appears exactly
 * once with its paths unchanged. Every task is assigned; every assignee is in
 * the roster; every path falls inside the assignee's edit globs; dependencies
 * name design tasks and never cycle; a claim names one the brief holds.
 */
export const gateAssignment = (proposed: OrchestratorOutput, given: OrchestratorInput): ReadonlyArray<string> => {
  const reasons: Array<string> = []

  const roster = new Map(given.roster.map((a) => [a.name, a]))
  const givenTasks = new Map<string, { title: string; paths: ReadonlyArray<{ path: string; new: boolean }> }>()
  for (const phase of given.phases) {
    for (const task of phase.tasks) givenTasks.set(task.id, { title: task.title, paths: task.paths })
  }

  const seen = new Map<string, { paths: ReadonlyArray<{ path: string; new: boolean }> }>()
  const edges = new Map<string, ReadonlyArray<string>>()
  for (const phase of proposed.phases) {
    for (const task of phase.tasks) {
      if (seen.has(task.id)) reasons.push(`Task id "${task.id}" is assigned twice.`)
      seen.set(task.id, { paths: task.paths })

      if (task.assignee.trim() === '') {
        reasons.push(`Task "${task.id}" has no assignee.`)
      } else {
        const agent = roster.get(task.assignee)
        if (agent === undefined) {
          reasons.push(`Task "${task.id}" assigns "${task.assignee}", and the roster holds no such agent.`)
        } else {
          for (const { path } of task.paths) {
            const inside = agent.edit.some((glob) => matchesGlob(path, glob))
            if (!inside) {
              reasons.push(`Task "${task.id}" touches "${path}", outside every edit glob of "${task.assignee}".`)
            }
          }
        }
      }

      if ((task.dependsOn ?? []).length > 0) edges.set(task.id, task.dependsOn!)
      for (const dep of task.dependsOn ?? []) {
        if (!givenTasks.has(dep)) {
          reasons.push(`Task "${task.id}" depends on "${dep}", and the design holds no such task.`)
        }
      }

      for (const claim of task.claims ?? []) {
        if (!given.claimIds.includes(claim)) {
          reasons.push(`Task "${task.id}" claims "${claim}", and the brief holds no such requirement.`)
        }
      }
    }
  }

  for (const [id, task] of givenTasks) {
    const assigned = seen.get(id)
    if (assigned === undefined) {
      reasons.push(`Task "${id}" of the design is not in the assignment.`)
      continue
    }
    if (!samePaths(task.paths, assigned.paths)) {
      reasons.push(`Task "${id}" holds paths the design's task does not: the assignment assigns, it does not redesign.`)
    }
  }
  for (const id of seen.keys()) {
    if (!givenTasks.has(id)) reasons.push(`Task "${id}" is not one of the design's tasks.`)
  }

  const cycle = hasCycle(edges)
  if (cycle !== undefined) reasons.push(`The dependencies cycle: ${cycle}.`)

  return reasons
}

// ---------------------------------------------------------------------------
// orchestrator — the Role
// ---------------------------------------------------------------------------

/**
 * The Orchestrator role (R4–R6). A routine role: given an agreed design and
 * the roster, it assigns every task to a roster agent whose edit globs cover
 * the task's paths, and orders the tasks with dependencies. It invents no
 * task, drops none, and changes no path: the gate refuses a redesign. It
 * never approves anything (R9): the agree verbs are not its to call.
 */
export const orchestrator: Role<OrchestratorInput, OrchestratorOutput> = {
  name: 'orchestrator',
  kind: 'routine',

  instructions: `You are the Orchestrator for a software project that uses krudo.

You have been given a design the user agreed (its goal and its phases, each
with tasks and the paths they touch), the roster of agents, and the claims
the design's brief holds. Assign the work: every task goes to one agent of
the roster, and the tasks are ordered with dependencies.

Rules:
- Assign every task exactly once: assignee is a roster agent's name.
- Assign each task to an agent whose edit globs cover every path the task
  touches; the roster shows each agent's edit globs.
- Order the work: dependsOn lists the task ids a task waits for, when it
  waits for any. Never make a cycle.
- Name the claims a task serves: the ids the design's brief holds, when the
  task serves one.
- You assign; you do not redesign. Keep every task's id, title and paths
  exactly as the design holds them, and keep the phases and their order.

Respond with valid JSON:
{
  "phases": [
    { "name": "<phase name, as given>", "goal": "<phase goal, as given>",
      "tasks": [
        { "id": "<as given>", "title": "<as given>",
          "paths": [ { "path": "<as given>", "new": false } ],
          "assignee": "<roster agent>", "dependsOn": ["<task id>"],
          "claims": ["<claim id>"] }
      ] }
  ]
}`,

  schema: OrchestratorOutput,

  gate: gateAssignment
}

// ---------------------------------------------------------------------------
// renderOrchestratorInput — the input as the prompt shows it
// ---------------------------------------------------------------------------

/** The orchestrator's input as text, after the instructions. */
export const renderOrchestratorInput = (input: OrchestratorInput): string => {
  const lines: Array<string> = ['## The goal', '', input.goal, '']
  lines.push('## The tasks of the agreed design', '')
  for (const phase of input.phases) {
    lines.push(`### ${phase.name}: ${phase.goal}`)
    for (const task of phase.tasks) {
      // The estimate is the one rich field the assignment needs: it orders the
      // tasks. The rest stay out on purpose; the stored design remains the spine.
      const est = task.estimated_minutes !== undefined ? ` (est. ${task.estimated_minutes}m)` : ''
      lines.push(
        `- ${task.id} ${task.title}: ${task.paths.map((p) => `${p.new ? 'new: ' : ''}${p.path}`).join(', ')}${est}`
      )
    }
    lines.push('')
  }
  lines.push('## The roster', '')
  for (const agent of input.roster) {
    lines.push(
      `- ${agent.name}${agent.description !== undefined ? ` — ${agent.description}` : ''} (edits: ${agent.edit.join(', ') || 'nothing'})`
    )
  }
  lines.push(
    '',
    input.claimIds.length > 0
      ? `## The claims of the brief\n\n${input.claimIds.join(', ')}`
      : '## The claims of the brief\n\nNone.'
  )
  return lines.join('\n').trimEnd()
}
