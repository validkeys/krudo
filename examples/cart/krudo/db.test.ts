import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { Db, DbLive } from '../src/index.js'

// A test of the example's own code, not a claim.

it.effect('a failed query names the statement it was running', () =>
  Effect.gen(function* () {
    const db = yield* Db
    const error = yield* Effect.promise(() =>
      db.query('1 / 0').then(
        () => null,
        (e: unknown) => e
      )
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('while running: 1 / 0')
  }).pipe(Effect.provide(DbLive))
)
