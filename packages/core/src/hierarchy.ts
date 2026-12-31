import { Context, Effect, Pipeable } from 'effect'
import type { Given } from './given.js'
import type { Meta } from './meta.js'
import { slug } from './slug.js'

// ---------------------------------------------------------------------------
// Type IDs
// ---------------------------------------------------------------------------

export const SystemTypeId: unique symbol = Symbol.for('krudo/core/System') as SystemTypeId
export type SystemTypeId = typeof SystemTypeId

export const DomainTypeId: unique symbol = Symbol.for('krudo/core/Domain') as DomainTypeId
export type DomainTypeId = typeof DomainTypeId

export const FeatureTypeId: unique symbol = Symbol.for('krudo/core/Feature') as FeatureTypeId
export type FeatureTypeId = typeof FeatureTypeId

export const RequirementTypeId: unique symbol = Symbol.for('krudo/core/Requirement') as RequirementTypeId
export type RequirementTypeId = typeof RequirementTypeId

export const ApplicationTypeId: unique symbol = Symbol.for('krudo/core/Application') as ApplicationTypeId
export type ApplicationTypeId = typeof ApplicationTypeId

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

/**
 * A branded `Context.Key` that identifies a tag created by `application()`.
 * The brand lets `collectApplications` recognise application tags without an
 * instanceof check, surviving ESM module duplication in monorepos.
 */
export interface ApplicationKey<Id, A> extends Context.Key<Id, A> {
  readonly [ApplicationTypeId]: ApplicationTypeId
}

/**
 * Base class factory for a krudo application (database, HTTP server, container, etc.).
 * Applications are started once before any runner fires, shared across features,
 * and stopped cleanly after all runners exit.
 *
 * @example
 * export class Postgres extends application('postgres')<{ readonly connectionString: string }>() {
 *   static readonly Live = Layer.effect(Postgres, Effect.acquireRelease(...))
 * }
 */
export const application =
  (key: string) =>
  // The generic parameter A is the shape of the service value.
  <A = object>() => {
    // Build a Context.Service base class. We use `any` casts here deliberately:
    // the two-stage generic form Context.Service<Self, Shape>()("key") requires
    // the concrete Self class, which is impossible to express before the class
    // body exists. Callers get correct types via their own class declaration.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const Base = class extends (Context.Service<any, any>()(key) as any) {}
    // Brand the static tag so collectApplications can recognise it at runtime.
    Object.defineProperty(Base, ApplicationTypeId, { value: ApplicationTypeId, enumerable: false })
    // Return typed as the result of Context.Service<any, A>()() so callers
    // extending the class inherit the full static Key interface.
    return Base as unknown as ReturnType<ReturnType<typeof Context.Service<any, A>>>
  }

// ---------------------------------------------------------------------------
// Spec and Registration
// ---------------------------------------------------------------------------

/** How one executor drives a requirement, and how it checks the result. */
export interface Spec<A, E, R, E2, R2> {
  readonly act: Effect.Effect<A, E, R>
  readonly observe: Effect.Effect<void, E2, R2> | ((result: A) => Effect.Effect<void, E2, R2>)
}

/** A `Spec` whose data and requirements have been erased, as a requirement stores it. */
export type AnySpec = Spec<any, any, any, any, any>

/** One executor registered on a requirement. */
export interface Registration {
  /** The executor's handle. Its key is the test name's suffix. */
  readonly tag: Context.Key<any, any>
  readonly spec: AnySpec
  /**
   * When set, this registration is a todo: the boundary is claimed but the test
   * is not run. The string is the reason (e.g. "remove button not built yet").
   * Runners emit a todo/fixme test; evidence records status 'todo'.
   */
  readonly todo?: string | undefined
  /**
   * When set, this registration is permanently skipped: the boundary is
   * acknowledged but the test will never run because the boundary structurally
   * cannot prove this claim. The string is the reason explaining why.
   *
   * Use this — not removal — when a boundary is inapplicable by design, so the
   * reason is preserved for future contributors who might otherwise re-add the
   * test expecting it to work.
   *
   * Unlike `todo`, `skip` is not expected to be implemented later. It appears
   * in `krudo done` as acknowledged and does not block claim coverage.
   *
   * @example
   * // An anonymous user is redirected before they reach the page, so there is
   * // no DOM action to exercise in a browser test.
   * skip(Web, 'anonymous users are redirected to /login before the cart page loads — no browser action to exercise')
   */
  readonly skip?: string | undefined
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

/** Options common to system, domain, and feature factories. */
export interface HierarchyOptions {
  /**
   * Application tags to declare on this node. Services are started once per run and shared.
   * Pass the class created by `application()` directly (e.g. `[Postgres, Redis]`).
   */
  readonly applications?: ReadonlyArray<Context.Key<any, any>> | undefined
}

/** A top-level product or service boundary. Optional; omitting it shortens the dot-path. */
export interface System extends Pipeable.Pipeable {
  readonly [SystemTypeId]: SystemTypeId
  readonly name: string
  readonly slug: string
  readonly meta: Meta
  /** The business background a reader needs to understand this node. See `context` and `contextFromFile`. */
  readonly context: string | undefined
  /** Application services declared on this node. */
  readonly applications: ReadonlyArray<Context.Key<any, any>>
}

const makeSystem = (
  name: string,
  meta: Meta,
  context: string | undefined,
  applications: ReadonlyArray<Context.Key<any, any>>
): System => ({
  [SystemTypeId]: SystemTypeId,
  name,
  slug: slug(name),
  meta,
  context,
  applications,
  pipe() {
    return Pipeable.pipeArguments(this, arguments)
  }
})

/** Declares a top-level system boundary. */
export function system(name: string, options?: HierarchyOptions): System {
  return makeSystem(name, {}, undefined, options?.applications ?? [])
}

// ---------------------------------------------------------------------------
// Domain
// ---------------------------------------------------------------------------

/** A business subdomain, optionally anchored to a system. */
export interface Domain extends Pipeable.Pipeable {
  readonly [DomainTypeId]: DomainTypeId
  readonly name: string
  readonly slug: string
  readonly parent: System | undefined
  readonly meta: Meta
  /** The business background a reader needs to understand this node. See `context` and `contextFromFile`. */
  readonly context: string | undefined
  /** Application services declared on this node. */
  readonly applications: ReadonlyArray<Context.Key<any, any>>
}

const makeDomain = (
  name: string,
  parent: System | undefined,
  meta: Meta,
  context: string | undefined,
  applications: ReadonlyArray<Context.Key<any, any>>
): Domain => ({
  [DomainTypeId]: DomainTypeId,
  name,
  slug: slug(name),
  parent,
  meta,
  context,
  applications,
  pipe() {
    return Pipeable.pipeArguments(this, arguments)
  }
})

/** Declares a business subdomain. Optionally anchored to a system. */
export function domain(name: string, options?: HierarchyOptions): Domain
export function domain(name: string, parent: System, options?: HierarchyOptions): Domain
export function domain(name: string, parentOrOptions?: System | HierarchyOptions, options?: HierarchyOptions): Domain {
  if (parentOrOptions === undefined || SystemTypeId in parentOrOptions) {
    const apps = options?.applications ?? []
    return makeDomain(name, parentOrOptions as System | undefined, {}, undefined, apps)
  }
  return makeDomain(name, undefined, {}, undefined, (parentOrOptions as HierarchyOptions).applications ?? [])
}

// ---------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------

/** A capability within a domain, grouping related requirements. */
export interface Feature extends Pipeable.Pipeable {
  readonly [FeatureTypeId]: FeatureTypeId
  readonly name: string
  readonly slug: string
  readonly parent: Domain | undefined
  readonly meta: Meta
  /** The business background a reader needs to understand this node. See `context` and `contextFromFile`. */
  readonly context: string | undefined
  /** Application services declared on this node. */
  readonly applications: ReadonlyArray<Context.Key<any, any>>
}

const makeFeature = (
  name: string,
  parent: Domain | undefined,
  meta: Meta,
  context: string | undefined,
  applications: ReadonlyArray<Context.Key<any, any>>
): Feature => ({
  [FeatureTypeId]: FeatureTypeId,
  name,
  slug: slug(name),
  parent,
  meta,
  context,
  applications,
  pipe() {
    return Pipeable.pipeArguments(this, arguments)
  }
})

/** Declares a business capability. Optionally anchored to a domain. */
export function feature(name: string, meta?: Meta & HierarchyOptions): Feature
export function feature(name: string, parent: Domain, meta?: Meta & HierarchyOptions): Feature
export function feature(
  name: string,
  parentOrMeta?: Domain | (Meta & HierarchyOptions),
  meta?: Meta & HierarchyOptions
): Feature {
  if (parentOrMeta === undefined || DomainTypeId in parentOrMeta) {
    const apps = meta?.applications ?? []
    return makeFeature(name, parentOrMeta as Domain | undefined, meta ?? {}, undefined, apps)
  }
  const apps = (parentOrMeta as HierarchyOptions).applications ?? []
  return makeFeature(name, undefined, parentOrMeta as Meta, undefined, apps)
}

// ---------------------------------------------------------------------------
// Requirement
// ---------------------------------------------------------------------------

/** A specific, testable claim under a feature. This is what runs. */
export interface Requirement extends Pipeable.Pipeable {
  readonly [RequirementTypeId]: RequirementTypeId
  readonly name: string
  readonly slug: string
  readonly parent: Feature
  /**
   * The givens of this requirement: the rest arguments of the
   * `requirement(name, parent, ...givens)` call, in declaration order,
   * exactly as written at the call site. Nothing reorders them.
   */
  readonly givens: ReadonlyArray<Given.Any>
  readonly registrations: ReadonlyArray<Registration>
  readonly meta: Meta
  /** The business background a reader needs to understand this node. See `context` and `contextFromFile`. */
  readonly context: string | undefined
}

const makeRequirement = (
  name: string,
  parent: Feature,
  givens: ReadonlyArray<Given.Any>,
  registrations: ReadonlyArray<Registration>,
  meta: Meta,
  context: string | undefined
): Requirement => ({
  [RequirementTypeId]: RequirementTypeId,
  name,
  slug: slug(name),
  parent,
  givens,
  registrations,
  meta,
  context,
  pipe() {
    return Pipeable.pipeArguments(this, arguments)
  }
})

/** Declares a specific, testable claim under a feature. */
export const requirement = (name: string, parent: Feature, ...givens: ReadonlyArray<Given.Any>): Requirement =>
  makeRequirement(name, parent, givens, [], {}, undefined)

// ---------------------------------------------------------------------------
// Dot-path
// ---------------------------------------------------------------------------

/**
 * The stable dot-separated identity path for a requirement.
 * Only declared levels are included; omitted levels are skipped.
 *
 * @example
 * // system + domain + feature + requirement
 * "ecommerce-platform.payments-billing.checkout.i-can-pay-with-a-credit-card"
 *
 * // feature + requirement only
 * "shopping-cart.i-can-add-a-product"
 */
export const requirementPath = (req: Requirement): string => {
  const segments: Array<string> = []
  const feature = req.parent
  const domain = feature.parent
  const sys = domain?.parent
  if (sys) segments.push(sys.slug)
  if (domain) segments.push(domain.slug)
  segments.push(feature.slug)
  segments.push(req.slug)
  return segments.join('.')
}

// ---------------------------------------------------------------------------
// executor — pipeable operator on Requirement
// ---------------------------------------------------------------------------

type UsesHandle<Id, R, R2> = Id extends R | R2
  ? unknown
  : { readonly 'act or observe must yield the handle it is registered under': Id }

/**
 * Pipeable operator that registers an executor on a requirement. The spec's
 * `act` or `observe` must yield `tag`: an executor drives the requirement
 * through its own handle, and registering one that never does is a type error.
 */
export const executor =
  <Id, S, A, E, R, E2, R2>(
    tag: Context.Key<Id, S>,
    spec: Spec<A, E, R, E2, R2> & UsesHandle<Id, R, R2>
  ): ((req: Requirement) => Requirement) =>
  (req) =>
    makeRequirement(req.name, req.parent, req.givens, [...req.registrations, { tag, spec }], req.meta, req.context)

/**
 * Pipeable operator that declares a todo executor on a requirement.
 * The boundary is claimed — it appears in `krudo done` and `krudo claim next` —
 * but the test is not run. Runners emit a todo/fixme test entry.
 *
 * Use this when the application code for a boundary does not exist yet:
 * the act cannot be written until the UI element, route, or domain method ships.
 *
 * When you are ready to implement, replace `todo(Tag, reason)` with
 * `executor(Tag, { act, observe })`.
 *
 * @example
 * executor(App, { act: ..., observe: ... }),
 * todo(Web, 'remove button not built yet')
 */
export const todo =
  <Id>(tag: Context.Key<Id, any>, reason: string): ((req: Requirement) => Requirement) =>
  (req) =>
    makeRequirement(
      req.name,
      req.parent,
      req.givens,
      [...req.registrations, { tag, spec: { act: Effect.void, observe: Effect.void }, todo: reason }],
      req.meta,
      req.context
    )

/**
 * Pipeable operator that permanently skips an executor on a requirement.
 * The boundary is acknowledged — it appears in `krudo done` as skipped — but
 * the test will never run. Unlike `todo`, `skip` is not expected to be
 * implemented later: use it when the boundary structurally cannot prove this
 * claim by design.
 *
 * Recording the reason here prevents future contributors from re-adding the
 * test, learning the same lesson, and removing it again.
 *
 * @example
 * executor(Api, { act: ..., observe: ... }),
 * skip(Web, 'anonymous users are redirected to /login before the cart page loads — no browser action to exercise')
 */
export const skip =
  <Id>(tag: Context.Key<Id, any>, reason: string): ((req: Requirement) => Requirement) =>
  (req) =>
    makeRequirement(
      req.name,
      req.parent,
      req.givens,
      [...req.registrations, { tag, spec: { act: Effect.void, observe: Effect.void }, skip: reason }],
      req.meta,
      req.context
    )

/** The test name for one registration on a requirement. */
export const registrationName = (req: Requirement, registration: Registration): string =>
  `${req.name} › ${registration.tag.key}`

// ---------------------------------------------------------------------------
// collectApplications — hierarchy walker
// ---------------------------------------------------------------------------

/**
 * Walks an array of features (and their ancestors) and returns all unique
 * application tags declared on them, deduplicated by `.key` string.
 * Deduplication by string key survives ESM module duplication in monorepos.
 */
export const collectApplications = (features: ReadonlyArray<Feature>): ReadonlyArray<Context.Key<any, any>> => {
  const seen = new Set<string>()
  const result: Array<Context.Key<any, any>> = []
  for (const feature of features) {
    const nodes: Array<{ readonly applications?: ReadonlyArray<Context.Key<any, any>> }> = [
      feature,
      ...(feature.parent ? [feature.parent] : []),
      ...(feature.parent?.parent ? [feature.parent.parent] : [])
    ]
    for (const node of nodes) {
      for (const tag of node.applications ?? []) {
        if (!seen.has(tag.key)) {
          seen.add(tag.key)
          result.push(tag)
        }
      }
    }
  }
  return result
}
