import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { Api, Checkout, Cli } from './checkout.feature.js'

// Unique boundary names, recorded before executorIndex existed: the labels
// `claim brief` prints must stay bare, exactly as they always were.
export const payAnywhere = requirement('I can pay anywhere at the counter', Checkout).pipe(
  executor(Cli, {
    act: Effect.map(Cli, (c) => c.run()),
    observe: Effect.void
  }),
  executor(Api, {
    act: Effect.map(Api, (a) => a.call()),
    observe: Effect.void
  })
)
