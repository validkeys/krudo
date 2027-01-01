# @krudo/example-cart

A shopping cart used to prove the krudo API: three requirements, three executors, a real database and a real browser.

## Setup

```sh
pnpm install
npm install --prefix examples/cart/krudo/ts6 typescript@6   # TS 6 tsserver for the evidence language server
pnpm --filter @krudo/example-cart db:setup        # creates the krudo_example database
pnpm --filter @krudo/example-cart exec playwright install chromium
pnpm --filter @krudo/example-cart test
```

The evidence source (krudo evidence callers/implementations/search) drives typescript-language-server, which needs TS 6's tsserver.js: TypeScript 7 in this repo ships none, so the server reads its path from krudo/agent-lsp.json, pointing at the local TS 6 install above.

The example expects Postgres on `127.0.0.1:5432`. Set `KRUDO_DATABASE_URL` to point elsewhere. Set `KRUDO_SLOWMO` to a number of milliseconds to slow each browser action down.

## Layout

| Path                                      | What it holds                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/`                                    | The cart: `db`, `domain`, `http` and `pages`. It knows nothing about krudo                           |
| `krudo/CART-F.shopping-cart.feature.ts`   | The feature, and the givens its requirements share                                                   |
| `krudo/CART-R.add-to-cart.ts`             | The requirement: I can add a product to my shopping cart                                             |
| `krudo/CART-R.cannot-add-out-of-stock.ts` | The requirement: I cannot add an out-of-stock product                                                |
| `krudo/CART-R.must-be-signed-in.ts`       | The requirement: I must be signed in to add a product                                                |
| `krudo/applications.ts`                   | The `Postgres` application: started once per run, provides `KRUDO_DATABASE_URL`                      |
| `krudo/executors/`                        | The three executors: `app` drives the domain, `api` the HTTP API, `web` the pages                    |
| `krudo/env.ts`                            | Factories, and the layer graphs `apiEnv` and `webEnv`                                                |
| `krudo/index.ts`                          | Re-exports the feature, its givens and the requirements                                              |
| `krudo/server.test.ts`                    | What the server does when it stops, tested before the claims: it waits for the requests it has taken |
| `krudo/db.test.ts`                        | What a failed query says, tested before the claims: it names its statement                           |
| `krudo/architecture/rules.yaml`           | The architecture rules `krudo rule lint` and `krudo change open` hold the cart to                    |
| `krudo.config.ts`                         | Binds services and executors to runners                                                              |

The codes of the example (`CART-F`, `CART-R`) are shortened by hand and differ from what
`krudo codes` derives from the feature name.

## Dev server

A standalone HTTP server for UAT and manual testing:

```sh
pnpm --filter @krudo/example-cart dev
```

This starts the full cart API on `http://127.0.0.1:3000` with a persistent `public` schema.
It seeds Alice, Bob, Coffee, Tea and Unicorn Dust on first start.

```sh
# Sign in
curl -c /tmp/jar -X POST http://localhost:3000/session \
     -H 'content-type: application/json' -d '{"name":"Alice"}'

# View cart (empty)
curl -b /tmp/jar http://localhost:3000/cart

# Browse products to find a product ID, then add it
curl -b /tmp/jar -X POST http://localhost:3000/cart/items \
     -H 'content-type: application/json' \
     -d '{"productId":"<id>","quantity":1}'
```

Browse `http://localhost:3000/` for the HTML product listing and `http://localhost:3000/products/coffee` for the product page with an add-to-cart button.

## With the krudo command

From the root of this repository, the `krudo` command reads the claims, checks them for completeness, runs their tests with evidence on, and says whether they hold:

```sh
pnpm krudo claims                 # the three claims, one per krudo/CART-R.*.ts file
pnpm krudo lint examples/cart     # the claims, checked for completeness
pnpm krudo run examples/cart      # vitest and Playwright, with every result recorded
pnpm krudo done examples/cart     # each claim, at each executor
```

## What it proves

- Givens and handles are services, so nothing in the pipe needs a type annotation.
- One requirement runs through three executors, and each brings its own assertions: a typed result in process, a status code and JSON over HTTP, and what the page shows in the browser.
- Two runners. The `domain` and `api` executors run under vitest; the `browser` executor runs under Playwright.
- A given can build on an earlier one (`outOfStock` yields `cart`).
- Actors are real. `as(user)` mints a session; `anonymous` has none. The API answers 401, the pages redirect to `/login`.
- Each registration gets a fresh schema in Postgres, a fresh server on a random port and a fresh browser context. Nothing is shared, and the schema is dropped afterwards.
- An `act` replaced by a no-op fails the registration.
