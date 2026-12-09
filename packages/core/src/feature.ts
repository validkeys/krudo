import { Context, Effect, Pipeable } from 'effect'
import type { Given } from './given.js'

export const FeatureTypeId: unique symbol = Symbol.for('krudo/core/Feature') as FeatureTypeId
export type FeatureTypeId = typeof FeatureTypeId

/** How one executor drives a feature, and how it checks the result. */
export interface Spec<A, E, R, E2, R2> {
  readonly act: Effect.Effect<A, E, R>
  readonly observe: Effect.Effect<void, E2, R2> | ((result: A) => Effect.Effect<void, E2, R2>)
}

/** A `Spec` whose data and requirements have been erased, as a feature stores it. */
export type AnySpec = Spec<any, any, any, any, any>

/** One executor registered on a feature. */
export interface Registration {
  /** The executor's handle. Its key is the test name's suffix. */
  readonly tag: Context.Key<any, any>
  readonly spec: AnySpec
}

/** A business claim plus its givens. Executors are piped onto it. */
export interface Feature extends Pipeable.Pipeable {
  readonly [FeatureTypeId]: FeatureTypeId
  readonly name: string
  readonly givens: ReadonlyArray<Given.Any>
  readonly registrations: ReadonlyArray<Registration>
}

const make = (name: string, givens: ReadonlyArray<Given.Any>, registrations: ReadonlyArray<Registration>): Feature => ({
  [FeatureTypeId]: FeatureTypeId,
  name,
  givens,
  registrations,
  pipe() {
    return Pipeable.pipeArguments(this, arguments)
  }
})

/** Names a business claim and declares its givens. */
export const feature = (name: string, ...givens: ReadonlyArray<Given.Any>): Feature => make(name, givens, [])

type UsesHandle<Id, R, R2> = Id extends R | R2
  ? unknown
  : { readonly 'act or observe must yield the handle it is registered under': Id }

/**
 * Pipeable operator that registers an executor on a feature. The spec's `act`
 * or `observe` must yield `tag`: an executor drives the feature through its own
 * handle, and registering one that never does is a type error.
 */
export const executor =
  <Id, S, A, E, R, E2, R2>(
    tag: Context.Key<Id, S>,
    spec: Spec<A, E, R, E2, R2> & UsesHandle<Id, R, R2>
  ): ((feature: Feature) => Feature) =>
  (feature) =>
    make(feature.name, feature.givens, [...feature.registrations, { tag, spec }])

/** The test name for one registration. */
export const registrationName = (feature: Feature, registration: Registration): string =>
  `${feature.name} › ${registration.tag.key}`
