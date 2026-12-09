import { Context, Effect } from 'effect'
import { executor, feature, requirement } from '../src/index.js'

interface DoublerService {
  readonly double: (n: number) => number
}
class Doubler extends Context.Service<Doubler, DoublerService>()('doubler') {}
class Other extends Context.Service<Other, DoublerService>()('other') {}

const F = feature('test feature')

// An executor drives the requirement through the handle it is registered under, so a
// spec that never yields that handle must not compile. `tsc` enforces these.

requirement('yields another handle', F).pipe(
  // @ts-expect-error
  executor(Doubler, { act: Effect.map(Other, (d) => d.double(3)), observe: Effect.void })
)

requirement('yields no handle', F).pipe(
  // @ts-expect-error
  executor(Doubler, { act: Effect.void, observe: Effect.void })
)

requirement('yields the handle in observe only', F).pipe(
  executor(Doubler, { act: Effect.void, observe: Effect.map(Doubler, () => undefined) })
)
