# @krudo/vitest

Registers a feature's requirements as vitest tests, one `it.effect` per executor.

```ts
import { register } from '@krudo/vitest'

register(Cart, [addToCart.pipe(executor(App, { act, observe }))], { executors: appLayer })
```

- Each registration becomes one `it.effect` test named `<requirement> › <executor>`, inside `describe` blocks for the system, domain and feature.
- `executors` is the layer that provides the executor handles the registrations yield.
- With `vacuity` on, the default, each test is followed by a `(not vacuous)` test that reruns the registration with `act` replaced by a no-op. One that still passes fails with `VacuousPass`.
- When `KRUDO_EVIDENCE` names a directory, each test appends one line there with its result. `krudo run` sets it; see [`@krudo/cli`](../cli/README.md).

The requirements and their executors come from [`@krudo/core`](../core/README.md).

## License

MIT
