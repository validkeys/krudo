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

// ---------------------------------------------------------------------------
// Spec and Registration (unchanged from original feature.ts)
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
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

/** A top-level product or service boundary. Optional; omitting it shortens the dot-path. */
export interface System extends Pipeable.Pipeable {
  readonly [SystemTypeId]: SystemTypeId
  readonly name: string
  readonly slug: string
  readonly meta: Meta
}

const makeSystem = (name: string, meta: Meta): System => ({
  [SystemTypeId]: SystemTypeId,
  name,
  slug: slug(name),
  meta,
  pipe() { return Pipeable.pipeArguments(this, arguments) }
})

/** Declares a top-level system boundary. */
export const system = (name: string): System => makeSystem(name, {})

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
}

const makeDomain = (name: string, parent: System | undefined, meta: Meta): Domain => ({
  [DomainTypeId]: DomainTypeId,
  name,
  slug: slug(name),
  parent,
  meta,
  pipe() { return Pipeable.pipeArguments(this, arguments) }
})

/** Declares a business subdomain. Optionally anchored to a system. */
export const domain = (name: string, parent?: System): Domain => makeDomain(name, parent, {})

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
}

const makeFeature = (name: string, parent: Domain | undefined, meta: Meta): Feature => ({
  [FeatureTypeId]: FeatureTypeId,
  name,
  slug: slug(name),
  parent,
  meta,
  pipe() { return Pipeable.pipeArguments(this, arguments) }
})

/** Declares a business capability. Optionally anchored to a domain. */
export const feature = (name: string, parent?: Domain): Feature => makeFeature(name, parent, {})

// ---------------------------------------------------------------------------
// Requirement
// ---------------------------------------------------------------------------

/** A specific, testable claim under a feature. This is what runs. */
export interface Requirement extends Pipeable.Pipeable {
  readonly [RequirementTypeId]: RequirementTypeId
  readonly name: string
  readonly slug: string
  readonly parent: Feature
  readonly givens: ReadonlyArray<Given.Any>
  readonly registrations: ReadonlyArray<Registration>
  readonly meta: Meta
}

const makeRequirement = (
  name: string,
  parent: Feature,
  givens: ReadonlyArray<Given.Any>,
  registrations: ReadonlyArray<Registration>,
  meta: Meta
): Requirement => ({
  [RequirementTypeId]: RequirementTypeId,
  name,
  slug: slug(name),
  parent,
  givens,
  registrations,
  meta,
  pipe() { return Pipeable.pipeArguments(this, arguments) }
})

/** Declares a specific, testable claim under a feature. */
export const requirement = (name: string, parent: Feature, ...givens: ReadonlyArray<Given.Any>): Requirement =>
  makeRequirement(name, parent, givens, [], {})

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
    makeRequirement(req.name, req.parent, req.givens, [...req.registrations, { tag, spec }], req.meta)

/** The test name for one registration on a requirement. */
export const registrationName = (req: Requirement, registration: Registration): string =>
  `${req.name} › ${registration.tag.key}`
