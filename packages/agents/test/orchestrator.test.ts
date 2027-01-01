import { describe, expect } from 'vitest'
import { it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ModelPort, ModelRequest } from '../src/role.js'
import { runRole } from '../src/role.js'
import {
  orchestrator,
  renderOrchestratorInput,
  type OrchestratorInput,
  type OrchestratorOutput,
  type OrchestratorTask
} from '../src/roles/orchestrator.js'
import type { PlannerPhase } from '../src/roles/planner.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const phase = (tasks: Array<Record<string, unknown>>): PlannerPhase =>
  ({
    name: 'Ship it',
    goal: 'The cart ships.',
    tasks: tasks.map((t) => ({ id: t['id'], title: t['title'], paths: t['paths'] }))
  }) as unknown as PlannerPhase

const paths = (...p: Array<string>): Array<{ path: string; new: boolean }> => p.map((path) => ({ path, new: false }))

const input = (overrides: Partial<OrchestratorInput> = {}): OrchestratorInput => ({
  goal: 'Let a shopper remove an item',
  phases: [
    phase([
      { id: 'T1', title: 'Remove the item from the model', paths: paths('src/cart/model.ts') },
      { id: 'T2', title: 'Remove the row from the page', paths: paths('src/cart/page.ts') }
    ])
  ],
  roster: [
    { name: 'modeler', edit: ['src/cart/model.ts'] },
    { name: 'shipper', edit: ['src/cart/**'] }
  ],
  claimIds: ['r-1', 'r-2'],
  ...overrides
})

const assigned = (assignee: string, dependsOn?: Array<string>, claims?: Array<string>): OrchestratorTask =>
  ({
    id: 'T1',
    title: 'Remove the item from the model',
    paths: paths('src/cart/model.ts'),
    assignee,
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(claims === undefined ? {} : { claims })
  }) as unknown as OrchestratorTask

const output = (tasks: Array<OrchestratorTask>): OrchestratorOutput =>
  ({ phases: [{ ...input().phases[0]!, tasks }] }) as unknown as OrchestratorOutput

// The scripted port answers with the value; the gate speaks after.
const scriptedPort = (answer: unknown): ModelPort => ({
  ask: (_request: ModelRequest) => Effect.succeed(answer)
})

// ---------------------------------------------------------------------------
// The gate — R6 (decision 106)
// ---------------------------------------------------------------------------

describe('the orchestrator gate', () => {
  it('accepts a clean assignment: every task assigned to an agent whose edit globs cover its paths', () => {
    const reasons = orchestrator.gate(
      output([
        assigned('modeler'),
        {
          ...assigned('shipper'),
          id: 'T2',
          title: 'Remove the row from the page',
          paths: paths('src/cart/page.ts')
        } as unknown as OrchestratorTask
      ]),
      input()
    )
    expect(reasons).toEqual([])
  })

  it('refuses a task with no assignee', () => {
    const reasons = orchestrator.gate(
      output([{ ...assigned('modeler'), assignee: '' } as unknown as OrchestratorTask]),
      input()
    )
    expect(reasons).toContain('Task "T1" has no assignee.')
  })

  it('refuses an assignee the roster does not hold', () => {
    const reasons = orchestrator.gate(output([assigned('ghost')]), input())
    expect(reasons).toContain('Task "T1" assigns "ghost", and the roster holds no such agent.')
  })

  it('refuses a path outside the assignee edit globs', () => {
    const reasons = orchestrator.gate(
      output([{ ...assigned('modeler'), paths: paths('src/web/page.tsx') } as unknown as OrchestratorTask]),
      input()
    )
    expect(reasons).toContain('Task "T1" touches "src/web/page.tsx", outside every edit glob of "modeler".')
  })
  it('accepts a path a glob with a wildcard covers', () => {
    const reasons = orchestrator.gate(
      output([
        assigned('shipper'),
        {
          ...assigned('shipper'),
          id: 'T2',
          title: 'Remove the row from the page',
          paths: paths('src/cart/page.ts')
        } as unknown as OrchestratorTask
      ]),
      input()
    )
    expect(reasons).toEqual([])
  })

  it('refuses a dependency on a task the design does not hold', () => {
    const reasons = orchestrator.gate(output([assigned('modeler', ['T9'])]), input())
    expect(reasons).toContain('Task "T1" depends on "T9", and the design holds no such task.')
  })

  it('refuses a cycle in dependsOn', () => {
    const tasks = [
      assigned('modeler', ['T2']),
      {
        ...assigned('shipper', ['T1']),
        id: 'T2',
        title: 'Remove the row from the page',
        paths: paths('src/cart/page.ts')
      } as unknown as OrchestratorTask
    ]
    const reasons = orchestrator.gate(output(tasks), input())
    expect(reasons.join('\n')).toContain('cycle')
  })

  it('refuses a claim the brief does not hold', () => {
    const reasons = orchestrator.gate(output([assigned('modeler', undefined, ['r-99'])]), input())
    expect(reasons).toContain('Task "T1" claims "r-99", and the brief holds no such requirement.')
  })

  it('refuses an invented task and a missing task: the assignment assigns the agreed tasks, it does not redesign them', () => {
    const invented = orchestrator.gate(
      output([
        assigned('modeler'),
        {
          ...assigned('shipper'),
          id: 'T2',
          title: 'Remove the row from the page',
          paths: paths('src/cart/page.ts')
        } as unknown as OrchestratorTask,
        {
          ...assigned('shipper'),
          id: 'T3',
          title: 'Extra',
          paths: paths('src/cart/extra.ts')
        } as unknown as OrchestratorTask
      ]),
      input()
    )
    expect(invented.join('\n')).toContain('T3')

    const missing = orchestrator.gate(output([assigned('modeler')]), input())
    expect(missing.join('\n')).toContain('T2')
  })

  it('refuses a task whose paths the orchestrator changed', () => {
    const changed = orchestrator.gate(
      output([{ ...assigned('modeler'), paths: paths('src/cart/other.ts') } as unknown as OrchestratorTask]),
      input()
    )
    expect(changed.join('\n')).toContain('src/cart/other.ts')
  })
})

// ---------------------------------------------------------------------------
// runRole on replay — no provider
// ---------------------------------------------------------------------------

describe('the orchestrator role', () => {
  const out = output([
    assigned('modeler'),
    {
      ...assigned('shipper'),
      id: 'T2',
      title: 'Remove the row from the page',
      paths: paths('src/cart/page.ts')
    } as unknown as OrchestratorTask
  ])

  it.effect('proposes a clean assignment and names the role orchestrator', () =>
    Effect.gen(function* () {
      const proposal = yield* runRole(orchestrator, input(), '', scriptedPort(out))
      expect(proposal.status).toBe('proposed')
      expect(orchestrator.name).toBe('orchestrator')
      expect(orchestrator.kind).toBe('routine')
    })
  )

  it.effect('refuses with the gate reasons when the answer drifts', () =>
    Effect.gen(function* () {
      const drifted = output([assigned('ghost')])
      const proposal = yield* runRole(orchestrator, input(), '', scriptedPort(drifted))
      expect(proposal.status).toBe('refused')
      expect(proposal.reasons.join('\n')).toContain('ghost')
    })
  )

  it('renders the input: the goal, the tasks with their paths, the roster and the claims', () => {
    const text = renderOrchestratorInput(input())
    expect(text).toContain('Let a shopper remove an item')
    expect(text).toContain('T1')
    expect(text).toContain('src/cart/model.ts')
    expect(text).toContain('modeler')
    expect(text).toContain('src/cart/**')
    expect(text).toContain('r-1')
  })

  it('renders the estimate of a rich task, and nothing new for a minimal one', () => {
    const richTask = {
      id: 'T1',
      title: 'Remove the item from the model',
      paths: paths('src/cart/model.ts'),
      estimated_minutes: 45
    }
    const rich = renderOrchestratorInput(
      input({ phases: [{ name: 'Ship it', goal: 'The cart ships.', tasks: [richTask] }] as unknown as PlannerPhase[] })
    )
    expect(rich).toContain('- T1 Remove the item from the model: src/cart/model.ts (est. 45m)')
    const minimal = renderOrchestratorInput(input())
    expect(minimal).not.toContain('est.')
  })
})
