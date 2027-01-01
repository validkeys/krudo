import { Data, Effect, Exit, Layer } from 'effect'
import { type Registration, type Requirement, registrationName, requirementPath } from './hierarchy.js'

/**
 * Provides every given of a requirement. A given may yield any given declared before it.
 * The types are erased because a requirement does not carry what its givens need.
 */
export const givensLayer = (req: Requirement): Layer.Layer<any, any, any> =>
  req.givens.reduce(
    (provided, g) => Layer.provideMerge(Layer.effect(g, g.effect), provided),
    // Layer.empty is Layer<never>, which no cast reaches directly because of the contravariant output.
    Layer.empty as unknown as Layer.Layer<any, any, any>
  )

/** Runs one registration: `act`, then `observe` with what `act` returned. */
export const run = (registration: Registration): Effect.Effect<void, any, any> =>
  Effect.gen(function* () {
    const result = yield* registration.spec.act
    const observe = registration.spec.observe
    yield* typeof observe === 'function' ? observe(result) : observe
  }).pipe(Effect.withSpan(registration.tag.key))

/** A registration that still passed with its `act` replaced by a no-op. Runners raise it. */
export class VacuousPass extends Data.TaggedError('VacuousPass')<{
  readonly test: string
  readonly message: string
}> {}

/** The same registration with `act` doing nothing. */
export const vacuous = (registration: Registration): Registration => ({
  ...registration,
  spec: { act: Effect.void, observe: registration.spec.observe }
})

/** Runs a registration with `act` doing nothing, and fails with `VacuousPass` if it still passes. */
export const runVacuityCheck = (
  registration: Registration,
  req: Requirement
): Effect.Effect<void, VacuousPass, any> => {
  const name = registrationName(req, registration)
  return run(vacuous(registration)).pipe(
    Effect.exit,
    Effect.flatMap((exit) =>
      Exit.isSuccess(exit)
        ? Effect.fail(new VacuousPass({ test: name, message: `${name} still passes with act replaced by a no-op` }))
        : Effect.void
    )
  )
}

/** What a runner needs to know to register a feature's requirements as tests. */
export interface RegisterOptions {
  /** Layers that provide the executor handles the registrations yield. */
  readonly executors: Layer.Layer<any, any, any>
  /** Also run each registration with `act` as a no-op and fail if it still passes. Default true. */
  readonly vacuity?: boolean | undefined
  /**
   * When set, only registrations whose tag key is in this set are included.
   * Used by generated shims to prevent cross-runner executor tags from leaking
   * into the wrong runner (e.g. a `Web` executor running under vitest).
   */
  readonly tags?: ReadonlySet<string> | undefined
}

/** One test a requirement produces, ready for a runner to schedule. */
export interface Test {
  readonly name: string
  /**
   * The stable dot-path identity of this requirement, e.g.
   * `"shopping-cart.i-can-add-a-product"`. Used as the evidence key.
   */
  readonly id: string
  /**
   * The frozen global code for this requirement, e.g. `"CART-R.add-to-cart"`.
   * Present only when `meta.code` is set on the requirement.
   */
  readonly code?: string | undefined
  /** The requirement's plain-text name. */
  readonly claim: string
  /** The feature's plain-text name. */
  readonly feature: string
  /** The domain's plain-text name, if any. */
  readonly domain: string | undefined
  /** The system's plain-text name, if any. */
  readonly system: string | undefined
  /** The executor's key: the boundary the claim is proven at. */
  readonly boundary: string
  /**
   * The absolute position of this registration in the requirement's
   * registrations array. Two executors may share a boundary name; this index
   * is their identity.
   */
  readonly executorIndex: number
  /** True for the check that a registration is not vacuous. */
  readonly vacuous: boolean
  /**
   * When set, this test is a todo: the boundary is claimed but the test body
   * should not be run. Runners emit a todo/fixme entry. The string is the reason.
   */
  readonly todo?: string | undefined
  /**
   * When set, this test is permanently skipped: the boundary is acknowledged
   * but will never run. The string is the reason explaining why the boundary
   * structurally cannot prove this claim. Runners emit a skip/xfail entry.
   */
  readonly skip?: string | undefined
  /** The test body, with the requirement's givens and the executors already provided. */
  readonly effect: Effect.Effect<void, any, any>
}

/** What a runner records for one test, so `krudo done` can join claims with results. */
export interface Evidence {
  /**
   * Stable dot-path identity, e.g. `"shopping-cart.i-can-add-a-product"`.
   * Replaces the former `claim` + `cwd` pair.
   */
  readonly id: string
  /**
   * The frozen global code for this requirement, e.g. `"CART-R.add-to-cart"`.
   * Present only when `meta.code` is set on the requirement.
   */
  readonly code?: string | undefined
  readonly boundary: string
  /**
   * The absolute position of this record's registration in the requirement's
   * registrations array. Two executors may share a boundary name; this index
   * is their identity.
   */
  readonly executorIndex: number
  readonly vacuous: boolean
  readonly status: 'passed' | 'failed' | 'todo' | 'skipped'
  /**
   * The failure message the runner reported, kept to its first five lines.
   * Absent for a passing test; the Healer reads it to propose a fix.
   */
  readonly error?: string | undefined
}

/** Keeps only the first five lines of a message. */
const firstFiveLines = (msg: string): string => msg.split('\n').slice(0, 5).join('\n')

/**
 * The evidence for a test's outcome. Runners record one per test when
 * `KRUDO_EVIDENCE` names a directory. Pass an optional `error` message for
 * failed tests; it is kept to its first five lines.
 */
export const evidence = (test: Test, status: Evidence['status'], error?: string | undefined): Evidence => {
  const base: Evidence = {
    id: test.id,
    code: test.code,
    boundary: test.boundary,
    executorIndex: test.executorIndex,
    vacuous: test.vacuous,
    status
  }
  // Only attach the error field when the test failed and a message was given.
  // This keeps the JSON of a passing test exactly as it was before.
  if (status === 'failed' && error !== undefined) {
    return { ...base, error: firstFiveLines(error) }
  }
  return base
}

/**
 * Every test a requirement produces: one per registration, each followed by its
 * vacuity check unless `vacuity` is false. Runners map these onto their own
 * test function.
 */
export const plan = (req: Requirement, options: RegisterOptions): ReadonlyArray<Test> => {
  const env = Layer.provideMerge(givensLayer(req), options.executors)
  const id = requirementPath(req)
  const code = req.meta.code
  const tests: Array<Test> = []
  for (const registration of req.registrations) {
    // Skip registrations whose tag is not in the allowed set, when a set is provided.
    if (options.tags !== undefined && !options.tags.has(registration.tag.key)) continue
    const name = registrationName(req, registration)
    const boundary = registration.tag.key
    const base: Omit<Test, 'name' | 'vacuous' | 'effect' | 'todo'> = {
      id,
      code,
      claim: req.name,
      feature: req.parent.name,
      domain: req.parent.parent?.name,
      system: req.parent.parent?.parent?.name,
      boundary,
      // m0-002 replaces this placeholder with the registration position.
      executorIndex: 0
    }
    // A todo registration: emit a single test flagged as todo. No vacuity check.
    if (registration.todo !== undefined) {
      tests.push({
        ...base,
        name,
        vacuous: false,
        todo: registration.todo,
        effect: Effect.void
      })
      continue
    }
    // A skip registration: emit a single test flagged as skipped. No vacuity check.
    if (registration.skip !== undefined) {
      tests.push({
        ...base,
        name,
        vacuous: false,
        skip: registration.skip,
        effect: Effect.void
      })
      continue
    }
    tests.push({
      ...base,
      name,
      vacuous: false,
      effect: run(registration).pipe(Effect.provide(env))
    })
    if (options.vacuity !== false) {
      tests.push({
        ...base,
        name: `${name} (not vacuous)`,
        vacuous: true,
        effect: runVacuityCheck(registration, req).pipe(Effect.provide(env))
      })
    }
  }
  return tests
}
