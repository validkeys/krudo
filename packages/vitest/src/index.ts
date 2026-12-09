import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from '@effect/vitest'
import { describe } from 'vitest'
import { Exit, Effect } from 'effect'
import {
  type Evidence,
  evidence,
  type Feature,
  type Requirement,
  plan,
  type RegisterOptions,
  type Test
} from '@krudo/core'

export { VacuousPass, type RegisterOptions, type Feature, type Requirement } from '@krudo/core'

const evidenceDir = process.env.KRUDO_EVIDENCE

// Evidence is best effort: a test must never fail because a record could not be written.
const record = (test: Test, status: Evidence['status']): Effect.Effect<void> =>
  evidenceDir === undefined
    ? Effect.void
    : Effect.try(() =>
        appendFileSync(
          join(evidenceDir, `${process.pid}.jsonl`),
          JSON.stringify(evidence(test, status)) + '\n'
        )
      ).pipe(Effect.ignore)

/**
 * Registers a feature's requirements as `it.effect` tests, nested inside
 * `describe` blocks that reflect the hierarchy (system › domain › feature).
 * When `KRUDO_EVIDENCE` names a directory, each test appends one line of
 * evidence to it.
 *
 * All requirements must share the same parent feature.
 *
 * @example
 * register(Checkout, [canPay, expiredCard], { executors: layer })
 */
export const register = (
  feature: Feature,
  requirements: ReadonlyArray<Requirement>,
  options: RegisterOptions
): void => {
  const domainName = feature.parent?.name
  const systemName = feature.parent?.parent?.name

  const registerAll = () => {
    describe(feature.name, () => {
      for (const req of requirements) {
        for (const t of plan(req, options)) {
          it.effect(t.name, () =>
            Effect.onExit(t.effect, (exit) => record(t, Exit.isSuccess(exit) ? 'passed' : 'failed'))
          )
        }
      }
    })
  }

  if (systemName !== undefined && domainName !== undefined) {
    describe(systemName, () => { describe(domainName, registerAll) })
  } else if (domainName !== undefined) {
    describe(domainName, registerAll)
  } else {
    registerAll()
  }
}
