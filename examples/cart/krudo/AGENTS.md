# How @krudo/example-cart tests

This page is how the project tests. Every agent reads it before writing or judging a claim.

## Your job when asked to implement a claim

When asked to implement a claim, your job is to write the **executor** (`act`) only. Do not modify `src/` application code, do not change `observe` (the goalpost), and do not add or remove executors.

Start with:

```
krudo claim brief <claim-code>
```

This shows the failing boundaries, the `observe` block for each (the exact goalpost), and a fulfilled claim at the same boundary as a model. Write your `act` to make `observe` pass. Run `krudo run` to check. That is the full scope of the work.

When `observe` times out waiting for a UI element and the claim file's comments say that element does not exist yet, that is an application code gap — the executor is correct as written. Leave the act as-is and move on to the next claim.

## Boundaries

Three executors, all defined in `krudo/executors/`:

- `domain` (App, key `domain`) — drives the cart through its own services in process. Proves business rules.
- `api` (Api, key `api`) — drives the cart over real HTTP against the app's server. Proves endpoints, status codes and session handling.
- `browser` (Web, key `browser`) — drives the real pages in Chromium through Playwright. Proves what a shopper sees.

Prove a claim at every boundary that can observe it. A pure domain rule (for example, an out-of-stock rejection) may skip `browser`. A claim about sessions or status codes may skip `domain`: the domain has no session concept, so the signed-in guard is proven at `api` and `browser` only. Every executor piped onto a claim must be one of these three; a claim with no executor never runs.

## Real and stubbed

Nothing is stubbed. The domain runs against real Postgres, the API executor speaks to the app's real HTTP server on a random local port, and the browser executor drives real Chromium. Never stub the domain, the database or the server; if a claim seems to need a stub, it is a claim about the wrong thing.

## Driving the app

- Factories live in `krudo/env.ts`: `createUser(name)` and `createProduct(attrs)` seed real rows.
- Shared givens live in `krudo/CART-F.shopping-cart.feature.ts`: `shopper` (a signed-in user) and `cart` (that user plus a product named Coffee at 1250). A requirement attaches to the `Cart` feature and takes the givens it needs.
- Signing in is automatic: `as(user)` on the Api or Web handle creates a session and sets the cookie. `anonymous` exists for signed-out claims.
- Pages: `/` is the shop, `/products/<slug>` has an `#add` button labelled "Add to cart" and a `#status` element with `role="status"`, `/cart` lists items as `<li>productId × quantity</li>` inside a `ul`. The header carries `#cart-count`.
- API: `POST /cart/items` with `{productId, quantity}` answers 201 and the cart; `GET /cart` answers the cart as JSON, or 401 `UNAUTHENTICATED` when signed out.
- All error responses use `{ reason: string }` — never `{ error: string }`. Auth errors, validation errors, and business rejections all use the same field.
- Removal seam (declared, not built): `Carts.removeItem(userId, productId)` in `src/domain.ts`, `DomainClient.removeItem`, and `ApiClient.removeItem` (`DELETE /cart/items/<productId>`) all exist but the domain method dies, the API route does not exist (404) and no page has a remove control. Claims written against this seam run and fail — that is the goalpost.

## Environment

Postgres is expected on `127.0.0.1:5432`; set `KRUDO_DATABASE_URL` to override. Create the database with `pnpm --filter @krudo/example-cart db:setup` and install Chromium with `pnpm --filter @krudo/example-cart exec playwright install chromium`. If a run fails to connect, check Postgres is up before anything else.

## House rules

- One requirement per file at the `krudo/` root, named `<NAMESPACE>-R.<slug>.ts`, exporting the requirement under a short camelCase name.
- Features live in `<NAMESPACE>-F.<slug>.feature.ts`; a requirement attaches to the feature object it imports.
- `act` returns what `observe` consumes; `observe` holds every assertion. An `observe` that passes without `act` doing anything is refused as vacuous.
- The claim's stable id is the feature slug plus the requirement's plain-text name, so the name in `requirement(...)` must be the agreed claim wording, word for word.
- Any call that creates or resets shared state — including `createProduct`, `createUser`, and similar factories — must appear inside a `given`, never inline in `act` or `observe`.

## Feature files

Feature files live at `krudo/<NAMESPACE>-F.<slug>.feature.ts` and export the feature object that requirements attach to.

### Call signature

`feature()` takes a **name string** and an **options object** — not two strings:

```ts
import { context, feature } from '@krudo/core'
import { Postgres } from './applications.js'

export const Cart = feature('Shopping cart', {
  code: 'CART-F.shopping-cart',   // <NAMESPACE>-F.<slug> — matches the filename
  namespace: 'CART',              // uppercase prefix shared by all claim codes in this feature
  applications: [Postgres as any] // array of application classes this feature runs against
}).pipe(context('A shopper signs in and adds products to their cart.'))
```

This is taken directly from `CART-F.shopping-cart.feature.ts`.

### Options

| Field | Type | Meaning |
|---|---|---|
| `code` | `string` | Stable identifier in the form `<NAMESPACE>-F.<slug>`. Must match the filename. |
| `namespace` | `string` | Uppercase prefix for all claim codes under this feature (e.g. `"CART"` → codes like `CART-R.001`). |
| `applications` | `ApplicationClass[]` | Application classes (e.g. `[Postgres as any]`) that executors declared on this feature may target. |

After construction, pipe a one-sentence description with `.pipe(context('...'))`.

### Invalid form

`feature('Name', 'some-string')` is **not** a valid overload. The second argument must be the options object shown above. TypeScript will raise `TS2769` if a string is passed instead.

## Approval

The project owner approves requirements, claims and `observe` changes. Agreements are recorded through krudo itself: `krudo agree <brief> requirements` for the claim list, `krudo agree <brief> tests` to freeze the goalposts, after which `krudo guard` raises `observe-changed` on any quiet edit.
