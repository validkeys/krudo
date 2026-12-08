import { Context, Effect } from 'effect'
import { executor, feature } from '../src/index.js'

interface DoublerService {
  readonly double: (n: number) => number
}
class Doubler extends Context.Tag('doubler')<Doubler, DoublerService>() {}
class Other extends Context.Tag('other')<Other, DoublerService>() {}

// An executor drives the feature through the handle it is registered under, so a
// spec that never yields that handle must not compile. `tsc` enforces these.

feature('yields another handle').pipe(
  // @ts-expect-error
  executor(Doubler, { act: Effect.map(Other, (d) => d.double(3)), observe: Effect.void })
)

feature('yields no handle').pipe(
  // @ts-expect-error
  executor(Doubler, { act: Effect.void, observe: Effect.void })
)

feature('yields the handle in observe only').pipe(
  executor(Doubler, { act: Effect.void, observe: Effect.map(Doubler, () => undefined) })
)
