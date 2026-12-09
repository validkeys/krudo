import { Context, Effect } from 'effect'

export const GivenTypeId: unique symbol = Symbol.for('krudo/core/Given') as GivenTypeId
export type GivenTypeId = typeof GivenTypeId

/**
 * Setup data for a feature: an Effect that builds it, yielded as a service
 * inside `act` and `observe`.
 */
export interface Given<A, E = never, R = never> extends Context.Key<GivenTypeId, A> {
  readonly effect: Effect.Effect<A, E, R>
}

export declare namespace Given {
  /** A `Given` whose data and requirements have been erased, as a feature stores it. */
  export type Any = Given<any, any, any>
}

let givenCount = 0

/** Declares a feature's setup. The Effect's success type is the data. */
export const given = <A, E = never, R = never>(effect: Effect.Effect<A, E, R>): Given<A, E, R> =>
  Object.assign(Context.Service<GivenTypeId, A>(`krudo/Given${++givenCount}`), { effect })
