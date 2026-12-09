# @krudo/playwright

Registers a feature's requirements as Playwright tests, on a live clock, one test per executor.

```ts
import { register } from '@krudo/playwright'

register(Cart, [addToCart.pipe(executor(Web, { act, observe }))], { executors: webLayer })
```

It takes the same options as [`@krudo/vitest`](../vitest/README.md): `executors`, and `vacuity` on by default. It records evidence the same way too, when `KRUDO_EVIDENCE` names a directory.

Playwright's fixtures are provided as services, so an executor's layer can yield them:

- `PlaywrightBrowser`: the test's `browser`
- `PlaywrightContext`: the test's `context`
- `PlaywrightPage`: the test's `page`

The requirements and their executors come from [`@krudo/core`](../core/README.md).

## License

MIT
