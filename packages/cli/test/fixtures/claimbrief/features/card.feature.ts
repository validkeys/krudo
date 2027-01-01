import { Context, Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Checkout, Cli } from './checkout.feature.js'

// A fulfilled claim that passed only the SECOND executor's slot: a search by
// boundary name would wrongly offer it as the model for a failing first slot.
export const payCard = requirement('I can pay by card at the counter', Checkout).pipe(
  executor(Cli, {
    act: Effect.map(Cli, (c) => c.run()),
    observe: Effect.void
  }),
  meta({ outcome: 'fulfilled' })
)
