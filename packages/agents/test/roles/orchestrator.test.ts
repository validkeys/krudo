import { expect, it } from '@effect/vitest'
import { renderOrchestratorInput, type OrchestratorInput } from '../../src/roles/orchestrator.js'
import type { PlannerPhase, PlannerTask } from '../../src/roles/planner.js'

// ---------------------------------------------------------------------------
// An agreed design, once with the rich fields and once without
// ---------------------------------------------------------------------------

const task: PlannerTask = {
  id: 'T1',
  title: 'Remove the item from the model',
  paths: [{ path: 'src/cart/model.ts', new: false }]
}

const input = (tasks: Array<PlannerTask>): OrchestratorInput => ({
  goal: 'Let a shopper remove an item',
  phases: [{ name: 'Ship it', goal: 'The cart ships.', tasks } as PlannerPhase],
  roster: [{ name: 'modeler', edit: ['src/cart/**'] }],
  claimIds: ['r-1']
})

it('renderOrchestratorInput shows the estimate of a rich task, and nothing new for a minimal one', () => {
  const rich = renderOrchestratorInput(input([{ ...task, estimated_minutes: 45 }]))
  expect(rich).toContain('- T1 Remove the item from the model: src/cart/model.ts (est. 45m)')
  const minimal = renderOrchestratorInput(input([task]))
  expect(minimal).toContain('- T1 Remove the item from the model: src/cart/model.ts')
  expect(minimal).not.toContain('est.')
})
