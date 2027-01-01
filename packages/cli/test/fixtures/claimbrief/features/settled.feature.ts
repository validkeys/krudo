import { Context, Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Checkout, Cli } from './checkout.feature.js'

// A fulfilled claim that passed the FIRST executor's slot: the model
// `claim brief` should find for a claim failing at that slot.
export const payOnce = requirement('I can pay once at the counter', Checkout).pipe(
  executor(Cli, {
    act: Effect.map(Cli, (c) => c.run()),
    observe: Effect.void
  }),
  meta({ outcome: 'fulfilled' })
)
