# @krudo/core

The krudo kernel: the `system` › `domain` › `feature` › `requirement` hierarchy, givens and executors, plus what a runner needs to turn them into tests. No runner. The filesystem is read only to load a context file.

```ts
import { Effect } from 'effect'
import { executor, feature, given, requirement } from '@krudo/core'

export const cart = given(
  Effect.gen(function* () {
    const user = yield* createUser('Sam')
    const product = yield* createProduct({ name: 'Coffee', price: 1250 })
    return { user, product }
  })
)

export const Cart = feature('Shopping cart')

export const addToCart = requirement('I can add a product to my shopping cart', Cart, cart).pipe(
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

- `given(effect)` declares a requirement's setup. The Effect's success type is the data, yielded as a service inside `act` and `observe`. Anything the setup must undo is an `Effect.acquireRelease` inside it.
- `system(name, options?)`, `domain(name, parent?, options?)`, `feature(name, parent?, options?)` and `requirement(name, feature, ...givens)` place a business claim: the requirement names it and declares its givens, under a feature, and optionally a domain and a system. `options.applications` declares which application services a subtree depends on (see `application` below).
- `application(key)` is a base-class factory for an external service (database, server, container) that the test runner starts once per run, before any test fires. Extend it to declare a service: `class Postgres extends application('postgres')<{ connectionString: string }>() {}`. The `applications` option on `system`, `domain` and `feature` names which services a subtree depends on.
- `collectApplications(features)` walks a feature hierarchy and returns all unique application tags declared on it and its ancestors, deduplicated by key.
- `context(text)` and `contextFromFile(file)` are pipeable operators for any of those levels: the business background a reader, human or agent, needs in order to understand the node. A file is read when it is named, relative to the file that names it, and the node carries its text. [`krudo lint`](../cli/README.md) recommends context on every system, domain and feature.
- `executor(tag, { act, observe })` is a pipeable operator that registers an executor on a requirement. `observe` receives whatever `act` returned. `act` or `observe` must yield `tag`: registering a spec that drives another handle is a type error.
- `plan(requirement, { executors, vacuity? })` is for runner authors. It returns every test a requirement produces: one per registration, each followed by a vacuity check unless `vacuity` is false. Each test knows its claim, its boundary and whether it is the vacuity check. The `evidence(test, status, error?)` helper records a result; pass the failure message as `error` and it is kept (up to five lines) so the Healer can read it.
- `defineConfig(config)` types a `krudo.config.ts` default export. The config object carries `runners`, `services`, `agents`, `ruleOverrides`, `codeMap` and `skills` (all optional); `runners` binds executors to runners, and a project that binds none yet may leave it out. Services are started before runners and stopped after. `agents` says when each agent runs; `ruleOverrides` loosens a rule with a reason; `codeMap` turns off the code map the roles read (`false`) or sizes it (`{ maxChars }`), and it is on by default; `skills` names a skill for each role slot (`review`, `design`, `planner`, `summarize`, `explain`) and the skill's body is appended to that role's instructions (see [krudo skill](../cli/README.md#krudo-skill)); `designs.languages` narrows `krudo rule lint` to the languages a repository counts, among `go`, `ts`, `js`, `python`, `java` and `kotlin` (see [krudo rule lint](../cli/README.md#krudo-rule-lint)); `designs.sources` names where type-aware evidence comes from, `agentLsp` and `codebaseMemory`, each a `command` krudo starts or a `url` it expects running (see [krudo evidence](../cli/README.md#krudo-evidence)).

Registering the tests is the runners' job: [`@krudo/vitest`](../vitest/README.md) and [`@krudo/playwright`](../playwright/README.md). Reading the claims back, and judging whether they hold, is the [`krudo` command's](../cli/README.md).

## License

MIT
