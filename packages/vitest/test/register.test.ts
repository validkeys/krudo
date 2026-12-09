import { Context, Effect, Layer } from 'effect'
import { expect } from 'vitest'
import { executor, feature, given, requirement } from '@krudo/core'
import { register } from '../src/index.js'

interface GreeterService {
  readonly greet: Effect.Effect<string>
}
class Greeter extends Context.Service<Greeter, GreeterService>()('greeter') {}

const who = given(Effect.succeed({ name: 'Sam' }))

const Greetings = feature('Greetings')

const greetsByName = requirement('greets a user by name', Greetings, who).pipe(
  executor(Greeter, {
    act: Effect.gen(function* () {
      const { name } = yield* who
      return `${yield* (yield* Greeter).greet} ${name}`
    }),
    observe: (greeting) => Effect.sync(() => expect(greeting).toBe('hello Sam'))
  })
)

register(Greetings, [greetsByName], {
  executors: Layer.succeed(Greeter, { greet: Effect.succeed('hello') })
})
