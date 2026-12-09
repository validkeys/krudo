# @krudo/example-cart

A shopping cart used to prove the krudo API: three requirements, three executors, a real database and a real browser.

## Setup

```sh
pnpm install
pnpm --filter @krudo/example-cart db:setup        # creates the krudo_example database
pnpm --filter @krudo/example-cart exec playwright install chromium
pnpm --filter @krudo/example-cart test
```

The example expects Postgres on `127.0.0.1:5432`. Set `KRUDO_DATABASE_URL` to point elsewhere. Set `KRUDO_SLOWMO` to a number of milliseconds to slow each browser action down.

## Layout

| Path                            | What it holds                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------- |
| `src/`                          | The cart: `db`, `domain`, `http` and `pages`. It knows nothing about krudo        |
| `testing/executors/`            | The three executors: `app` drives the domain, `api` the HTTP API, `web` the pages |
| `testing/env.ts`                | Factories, and the layer graphs `apiEnv` and `webEnv`                             |
| `features/cart.feature.ts`      | The claims and their givens. No executor, no runner                               |
| `features/cart.test.ts`         | The `domain` and `api` registrations, under vitest                                |
| `features/cart.browser.spec.ts` | The `browser` registrations, under Playwright                                     |

## With the krudo command

From the root of this repository, the `krudo` command reads the claims, checks them for completeness, runs their tests with evidence on, and says whether they hold:

```sh
pnpm krudo claims                 # the three claims, from features/cart.feature.ts
pnpm krudo lint examples/cart     # the claims, checked for completeness
pnpm krudo run examples/cart      # vitest and Playwright, with every result recorded
pnpm krudo done examples/cart     # each claim, at each executor
```

## What it proves

- Givens and handles are services, so nothing in the pipe needs a type annotation.
- One requirement runs through three executors, and each brings its own assertions: a typed result in process, a status code and JSON over HTTP, and what the page shows in the browser.
- Two runners. The `domain` and `api` executors run under vitest; the `browser` executor runs under Playwright, from its own spec file.
- A given can build on an earlier one (`outOfStock` yields `cart`).
- Actors are real. `as(user)` mints a session; `anonymous` has none. The API answers 401, the pages redirect to `/login`.
- Each registration gets a fresh schema in Postgres, a fresh server on a random port and a fresh browser context. Nothing is shared, and the schema is dropped afterwards.
- An `act` replaced by a no-op fails the registration.
