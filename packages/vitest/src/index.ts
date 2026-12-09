import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from '@effect/vitest'
import { Exit, Effect } from 'effect'
import { type Evidence, evidence, type Feature, plan, type RegisterOptions, type Test } from '@krudo/core'

export { VacuousPass, type RegisterOptions } from '@krudo/core'

const evidenceDir = process.env.KRUDO_EVIDENCE

// Evidence is best effort: a test must never fail because a record could not be written.
const record = (test: Test, status: Evidence['status']): Effect.Effect<void> =>
  evidenceDir === undefined
    ? Effect.void
    : Effect.try(() =>
        appendFileSync(
          join(evidenceDir, `${process.pid}.jsonl`),
          JSON.stringify(evidence(test, status, process.cwd())) + '\n'
        )
      ).pipe(Effect.ignore)

/**
 * Registers every executor of a feature as its own `it.effect` test. When
 * `KRUDO_EVIDENCE` names a directory, each test appends one line of evidence to it.
 */
export const register = (feature: Feature, options: RegisterOptions): void => {
  for (const t of plan(feature, options)) {
    it.effect(t.name, () => Effect.onExit(t.effect, (exit) => record(t, Exit.isSuccess(exit) ? 'passed' : 'failed')))
  }
}
