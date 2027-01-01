# krudo

A testing library for the agentic era, written in Effect. A **requirement** names a business claim and declares its **givens**, under a **feature**, and optionally a **domain** and a **system**. **Executors** are piped onto it; each says how to drive the requirement through one boundary (`act`) and how to check the result (`observe`).

```ts
export const Cart = feature('Shopping cart')

export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper, cart)

addToCart.pipe(
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* App).as(user).addItem(product.id, 1)
    }),
    observe: (result) => Effect.sync(() => expect(result.items).toHaveLength(1))
  }),
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* Api).as(user).addItem(product.id, 1)
    }),
    observe: (res) => Effect.sync(() => expect(res.status).toBe(201))
  })
)
```

The same requirement runs again in a real browser, from a Playwright spec file, with its own `act` and `observe`.

Three rules:

- The requirement owns its name and its givens. It never names an executor or a runner.
- An executor owns `act` and `observe`. It never defines data.
- Givens and executor handles are services. `act` and `observe` `yield*` what they need.

The data model belongs to you. There is no step DSL and nothing to declare: a product, a factory or a rejection reason is yours to define.

Status: prototype. The API is being proven against a real example before anything is built further. Nothing is published yet.

## Layout

| Package                                                | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/core`](packages/core/README.md)             | The hierarchy (`system`, `domain`, `feature`, `requirement`), `given`, `executor` and `plan`, which runners turn into tests. No runner; the filesystem is read only for context files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| [`packages/ai`](packages/ai/README.md)                 | AI provider configuration and OS keychain credential management                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| [`packages/agents`](packages/agents/README.md)         | The method krudo ships: the rules, the roles and their gates. Skills and the MCP server instructions render the rules word for word                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`packages/mcp`](packages/mcp/README.md)               | The second door: the krudo commands as tools over stdio, with one prompt per skill. Transport and schemas; no krudo package dependency                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| [`packages/vitest`](packages/vitest/README.md)         | `register`: turns a feature's requirements into `it.effect` tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [`packages/playwright`](packages/playwright/README.md) | `register`: turns them into Playwright tests, with the browser fixtures as services                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`packages/cli`](packages/cli/README.md)               | `krudo run`, `krudo done`, `krudo brief`, `krudo brief list`, `krudo brief from-code`, `krudo brief answer`, `krudo brief agree`, `krudo brief generate`, `krudo brief review`, `krudo claim list`, `krudo claim lint`, `krudo claim guard`, `krudo claim gaps`, `krudo claim heal`, `krudo claim analyse`, `krudo claim brief`, `krudo claim next`, `krudo claim codes`, `krudo claim agree`, `krudo add domain`, `krudo add feature`, `krudo add requirement`, `krudo setup init`, `krudo setup scaffold`, `krudo setup config`, `krudo setup ai`, `krudo setup examples`, `krudo daemon up`, `krudo daemon mcp`, `krudo daemon restart`, `krudo rule lint`, `krudo skill list`, `krudo skill show`, `krudo skill lint`, `krudo evidence imports`, `krudo evidence callers`, `krudo evidence implementations`, `krudo evidence search`, `krudo recall search`, `krudo feature plan`, `krudo feature list`, `krudo feature lint`, `krudo feature agree`, `krudo feature review`, `krudo feature import`, `krudo feature assign`, `krudo agents list`, `krudo agents lint`, `krudo change open`, `krudo change list`, `krudo change lint`, `krudo change review`, `krudo change ask`, `krudo change agree`, `krudo change reject` and `krudo inbox list`: the claims a workspace makes, whether they hold, whether the architecture rules are kept, which skills an agent can be told, what a file imports, who calls what, what was decided before, and whether a change may be agreed |
| [`examples/cart`](examples/cart/README.md)             | A shopping cart with a database, cookie sessions, a UI, and three executors: in process, HTTP and browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Develop

Node 26 (see `.nvmrc`) and pnpm 9.

```sh
pnpm install
pnpm check
```

`pnpm check` typechecks, lints, checks formatting and runs every test. The example needs a local Postgres and Chromium:

```sh
pnpm --filter @krudo/example-cart db:setup        # creates the krudo_example database
pnpm --filter @krudo/example-cart exec playwright install chromium
```

It expects Postgres on `127.0.0.1:5432`. Set `KRUDO_DATABASE_URL` to point elsewhere.

The `krudo` command runs against this repo like it would against any other. krudo treats a repository as one unit and keeps one `krudo/` folder, at its root or at the one directory that uses krudo. Here that is `examples/cart`, the only project that uses krudo, so a command run at the root works on the example whether or not `examples/cart` is named, and a command run inside `examples/cart` writes there. Every folder directly under `examples/` is its own krudo root, before or after it has krudo: `krudo setup init` inside a new example writes there, never at the top of the repository:

```sh
pnpm krudo claim list                 # the claims, read from the claim files
pnpm krudo rule lint                  # imports against krudo/architecture/rules.yaml; only new violations fail
pnpm krudo skill list                 # every skill: the copy that resolves, and the copies it shadows
pnpm krudo evidence imports <path>    # the imports of one file, and where each resolves
pnpm krudo evidence callers <symbol>  # who calls a symbol, per the sources in designs.sources
pnpm krudo evidence search "<query>"   # symbols by name from the sources and read in process, files by path; a call site still needs one
pnpm krudo recall search "<query>"     # what was decided before, and why; no model
pnpm krudo feature plan "<goal>"     # the Planner proposes the shape of the work; the code gates check it
pnpm krudo feature list                # every design, with its state and its next step
pnpm krudo change open <target>     # gather a diff and run the blocking checks; no model
pnpm krudo change list                 # every change, with its state and its next step
pnpm krudo change lint <id>            # the blocking checks again at the head; no model
pnpm krudo change review <id>          # what the change does, and where the risks are
pnpm krudo change ask <id> "<q>" --at path:3-9   # a question about a passage, with citations
pnpm krudo change agree <id>           # the user agrees the change (user only)
pnpm krudo change reject <id> --reason "<why>"   # the user rejects the change (user only)
pnpm krudo inbox list                  # what is waiting on the user, and the first-pass rate
pnpm krudo claim lint examples/cart     # check the claims for completeness
pnpm krudo run examples/cart      # the example's tests, with evidence on
pnpm krudo done examples/cart     # are the example's claims done?
pnpm krudo brief "Let a shopper remove an item"  # open a brief and get requirements
pnpm krudo brief answer <brief> "<your answer>"        # answer the Analyst's questions
pnpm krudo brief agree <brief> requirements            # agree the requirements list
pnpm krudo brief generate <brief>                      # run the gap check and write the claims
pnpm krudo add domain "Payments" --namespace CART      # generate one complete domain file
pnpm krudo add feature "Checkout" --domain "Payments"  # generate one complete feature file
pnpm krudo add requirement "I can pay with a credit card" --feature "Checkout" # one complete requirement
pnpm krudo done examples/cart                    # check whether the new claim holds
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

[MIT](LICENSE)
