import { Context, Effect } from 'effect'

export const TypeId: unique symbol = Symbol.for('krudo/core/Given') as TypeId
export type TypeId = typeof TypeId

/**
 * Setup data for a feature: an Effect that builds it, yielded as a service
 * inside `act` and `observe`.
 */
export interface Given<A, E = never, R = never> extends Context.Tag<TypeId, A> {
  readonly effect: Effect.Effect<A, E, R>
}

export declare namespace Given {
  /** A `Given` whose data and requirements have been erased, as a feature stores it. */
  export type Any = Given<any, any, any>
}

let givenCount = 0

/** Declares a feature's setup. The Effect's success type is the data. */
export const given = <A, E = never, R = never>(effect: Effect.Effect<A, E, R>): Given<A, E, R> =>
  Object.assign(Context.GenericTag<TypeId, A>(`krudo/Given${++givenCount}`), { effect })
