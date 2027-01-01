import { Context, Effect } from 'effect'
import { executor, feature, requirement } from '@krudo/core'

// Two executors on one boundary: the shape that broke `claim brief`, which read
// the boundary's last record instead of each executor's own slot.
export class Cli extends Context.Service<Cli, { readonly run: () => string }>()('cli') {}

export class Api extends Context.Service<Api, { readonly call: () => string }>()('api') {}

export const Checkout = feature('Checkout')

export const payTwice = requirement('I can pay twice at the counter', Checkout).pipe(
  executor(Cli, {
    act: Effect.map(Cli, (c) => c.run()),
    observe: Effect.void
  }),
  executor(Cli, {
    act: Effect.map(Cli, (c) => c.run()),
    observe: Effect.void
  })
)
