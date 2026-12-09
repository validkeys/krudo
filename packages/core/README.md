# @krudo/core

The krudo kernel: features, givens and executors, plus what a runner needs to turn them into tests. No runner, no filesystem.

```ts
import { Effect } from 'effect'
import { executor, feature, given } from '@krudo/core'

export const cart = given(
  Effect.gen(function* () {
    const user = yield* createUser('Sam')
    const product = yield* createProduct({ name: 'Coffee', price: 1250 })
    return { user, product }
  })
)

export const addToCart = feature('I can add a product to my shopping cart', cart).pipe(
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* App).as(user).addItem(product.id, 1)
    }),
    observe: (cart) => Effect.sync(() => expect(cart.items).toHaveLength(1))
  })
)
```

`App` is a `Context.Service` whose key, `domain`, becomes the test's suffix. Executors are defined once, as layers, next to the factories; see [the example](../../examples/cart/README.md) for a complete one.

## API

- `given(effect)` declares a feature's setup. The Effect's success type is the data, yielded as a service inside `act` and `observe`. Anything the setup must undo is an `Effect.acquireRelease` inside it.
- `feature(name, ...givens)` names a business claim and declares its givens.
- `executor(tag, { act, observe })` is a pipeable operator that registers an executor on a feature. `observe` receives whatever `act` returned. `act` or `observe` must yield `tag`: registering a spec that drives another handle is a type error.
- `plan(feature, { executors, vacuity? })` is for runner authors. It returns every test a feature produces: one per registration, each followed by a vacuity check unless `vacuity` is false. Each test knows its claim, its boundary and whether it is the vacuity check.

Registering the tests is the runners' job: [`@krudo/vitest`](../vitest/README.md) and [`@krudo/playwright`](../playwright/README.md). Reading the claims back, and judging whether they hold, is the [`krudo` command's](../cli/README.md).

## License

MIT
