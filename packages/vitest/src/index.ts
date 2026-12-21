import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from '@effect/vitest'
import { describe, it as vitestIt } from 'vitest'
import { Exit, Effect, Cause } from 'effect'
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
const record = (test: Test, exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> => {
  if (evidenceDir === undefined) return Effect.void
  const status: Evidence['status'] = Exit.isSuccess(exit) ? 'passed' : 'failed'
  // Keep the failure's message so the Healer can read it.
  const error = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined
  return Effect.try(() =>
    appendFileSync(join(evidenceDir, `${process.pid}.jsonl`), JSON.stringify(evidence(test, status, error)) + '\n')
  ).pipe(Effect.ignore)
}

const recordTodo = (test: Test): void => {
  if (evidenceDir === undefined) return
  try {
    appendFileSync(join(evidenceDir, `${process.pid}.jsonl`), JSON.stringify(evidence(test, 'todo')) + '\n')
  } catch {
    // Best effort.
  }
}

const recordSkipped = (test: Test): void => {
  if (evidenceDir === undefined) return
  try {
    appendFileSync(join(evidenceDir, `${process.pid}.jsonl`), JSON.stringify(evidence(test, 'skipped')) + '\n')
  } catch {
    // Best effort.
  }
}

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
          if (t.todo !== undefined) {
            // Emit a vitest todo test (skipped, shown in output).
            // Record todo evidence immediately so krudo done knows this boundary is claimed.
            vitestIt.todo(`${t.name} [todo: ${t.todo}]`)
            recordTodo(t)
          } else if (t.skip !== undefined) {
            // Emit a vitest skipped test with the permanent reason.
            // Record skipped evidence immediately so krudo done knows this boundary is acknowledged.
            vitestIt.skip(`${t.name} [skipped: ${t.skip}]`)
            recordSkipped(t)
          } else {
            // The timeout sits below the runner's per-test kill: a hung act must
            // settle and be recorded, not be interrupted with nothing written.
            it.effect(t.name, () => Effect.onExit(Effect.timeout('60 seconds')(t.effect), (exit) => record(t, exit)))
          }
        }
      }
    })
  }

  if (systemName !== undefined && domainName !== undefined) {
    describe(systemName, () => {
      describe(domainName, registerAll)
    })
  } else if (domainName !== undefined) {
    describe(domainName, registerAll)
  } else {
    registerAll()
  }
}
