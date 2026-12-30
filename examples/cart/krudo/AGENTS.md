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

The example's own unit tests, `krudo/*.test.ts`, are not claims, and `krudo run` does not run them. They test `src/` itself, and one of them holds the database still, because what it tests is the server's waiting when it stops: a database that answered at once would leave nothing to wait for. That is the one place a stand-in is allowed.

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

## Selector rules

**Selector priority order — follow this, do not deviate:**

1. **Role + accessible name** — always first: `page.getByRole('button', { name: 'Add to cart' })`, `page.getByRole('textbox', { name: 'Quantity' })`. Every standard control (button, input, link, heading, dialog) has a role. Use it.
2. **`data-testid`** — only when no semantic role exists. Product-scoped cart items (`[data-testid="remove-${product.id}"]`), status banners, chart containers. Never for buttons, inputs, or links.
3. **CSS class or element type selectors** — never. `page.locator('.submit-btn')` or `page.locator('button')` is always wrong.

**Locators are defined once, not reconstructed inline:**

A locator string that appears more than once across `act` and `observe` belongs in a named constant at the top of the claim file.

```ts
// ❌ Wrong — same string in two places
act: ...page.locator(`[data-testid="quantity-input-${product.id}"]`).fill('3')
observe: ...page.locator(`[data-testid="quantity-input-${product.id}"]`).inputValue()

// ✅ Correct — one definition, referenced twice
const quantityInput = (productId: string) => `[data-testid="quantity-input-${productId}"]`
act: ...page.locator(quantityInput(product.id)).fill('3')
observe: ...page.locator(quantityInput(product.id)).inputValue()
```

For static selectors (no product ID), define as a plain string constant, not a function.

## Interaction helpers

**Extract repeated navigation and setup steps into named helpers in `krudo/helpers/`.**

The same "navigate to product page → click Add to cart → navigate to cart" sequence appears across multiple claims. It belongs in a helper, not duplicated inline.

```ts
// krudo/helpers/browser.ts
export const addProductToCart = (page: Page, origin: string, product: { slug: string }) =>
  Effect.promise(async () => {
    await page.goto(`${origin}/products/${product.slug}`)
    await page.getByRole('button', { name: 'Add to cart' }).click()
  })

export const navigateToCart = (page: Page, origin: string) => Effect.promise(() => page.goto(`${origin}/cart`))
```

**Name helpers after user intent, not implementation:**

- `addProductToCart` ✅ — describes what the user is doing
- `clickAddButton` ❌ — describes a click, not the intent

**When a helper is needed:**

- The same 2+ steps appear in more than one claim's `act`
- A sequence has a clear business name ("add item to cart", "sign in as user")

**When inline is fine:**

- A single `page.goto()` call
- A step that only appears once

## One proof per boundary

Each claim proves one thing at the boundary best suited to observe it. Do not duplicate assertions across boundaries within the same claim.

- A pure business rule (stock check, quantity validation) → `domain` only. The browser cannot observe a typed domain error; the domain cannot observe a page URL.
- An HTTP contract (status code, response shape) → `api` only. Proving 401 at the browser and again at the API is redundant.
- A visual outcome (element appears, counter updates) → `browser` only.

The test that proves the rule at the right layer is the whole proof. A claim that proves the same thing twice, once at `api` and once at `browser`, is a maintenance burden — when the behaviour changes, two tests break.

## Factory and given hygiene

**Every value a claim asserts on must be set explicitly in the given that creates it.**

The shared `cart` given seeds Coffee at 1250 (price in pence). A claim that asserts on the subtotal `£12.50` relies on that price. That is intentional — the given is the contract. Do not create a new product inline in `act` and then assert on its price.

```ts
// ❌ Wrong — price implicitly whatever createProduct defaults to
act: ...const p = yield* createProduct({ name: 'Tea' })
observe: ...assert.text(page.locator('[data-testid="subtotal"]'), /some price/)

// ✅ Correct — given controls the value; claim asserts the known value
// The claim uses the shared `cart` given (Coffee at 1250)
observe: ...assert.text(page.locator('[data-testid="subtotal"]'), '£12.50')
```

If a claim needs a different price or stock status, declare a new `given` that sets it explicitly. Never read from a default and assert on an implicit value.

## `data-testid` naming convention

**Format:** `{semantic-role}-{product-or-entity-id}` for entity-scoped elements, `{semantic-role}` for singletons.

| Element                      | Correct testid                                       | Wrong                           |
| ---------------------------- | ---------------------------------------------------- | ------------------------------- |
| Remove button for a product  | `remove-${product.id}`                               | `remove-btn`, `remove-button-1` |
| Quantity input for a product | `quantity-input-${product.id}`                       | `qty`, `input-1`                |
| Update form for a product    | `update-form-${product.id}`                          | `form`, `update`                |
| Cart subtotal                | `cart-subtotal`                                      | `subtotal-value`, `price`       |
| Cart item count in header    | _(use `#cart-count` id — already has a stable role)_ | `header-count`                  |

**A `data-testid` must match exactly one element per page.** A testid that matches multiple elements (e.g. `remove-button` on every cart row) is a bug — scope it to the entity.

**Add testids only when no semantic role exists.** The `#add` button on the product page is found by `getByRole('button', { name: 'Add to cart' })` — it needs no testid. The Remove button on a cart row has no accessible name tied to the specific product, so a scoped testid is correct.

## House rules

- One requirement per file at the `krudo/` root, named `<NAMESPACE>-R.<slug>.ts`, exporting the requirement under a short camelCase name.
- The example's own unit tests are `krudo/*.test.ts`; `vitest run` runs them before the claims, and no claim file is named that way.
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
  code: 'CART-F.shopping-cart', // <NAMESPACE>-F.<slug> — matches the filename
  namespace: 'CART', // uppercase prefix shared by all claim codes in this feature
  applications: [Postgres as any] // array of application classes this feature runs against
}).pipe(context('A shopper signs in and adds products to their cart.'))
```

This is taken directly from `CART-F.shopping-cart.feature.ts`.

### Options

| Field          | Type                 | Meaning                                                                                            |
| -------------- | -------------------- | -------------------------------------------------------------------------------------------------- |
| `code`         | `string`             | Stable identifier in the form `<NAMESPACE>-F.<slug>`. Must match the filename.                     |
| `namespace`    | `string`             | Uppercase prefix for all claim codes under this feature (e.g. `"CART"` → codes like `CART-R.001`). |
| `applications` | `ApplicationClass[]` | Application classes (e.g. `[Postgres as any]`) that executors declared on this feature may target. |

After construction, pipe a one-sentence description with `.pipe(context('...'))`.

### Invalid form

`feature('Name', 'some-string')` is **not** a valid overload. The second argument must be the options object shown above. TypeScript will raise `TS2769` if a string is passed instead.

## Approval

The project owner approves requirements, claims and `observe` changes. Agreements are recorded through krudo itself: `krudo agree <brief> requirements` for the claim list, `krudo agree <brief> tests` to freeze the goalposts, after which `krudo guard` raises `observe-changed` on any quiet edit.

## Design integrity (guidance — not yet a gate)

An agent assigned a task from an agreed design must not edit `krudo/designs/*/tasks.md`, `shape.md` or `rules.yaml`. Those files record what the project owner agreed; they are the contract, not the workspace. If a task's scope is wrong, stop and ask the owner rather than widening it.

When a gate item is passed over with `--pass <n> --reason "<why>"`, the reason must name the finding and explain why it is safe to proceed. "ok", "minor" or "acknowledged" is not a reason. A pass-over is on the ledger with your name on it.

## Architecture rules (guidance — not yet a gate)

Never remove or weaken a rule in `krudo/architecture/rules.yaml` as part of implementing a feature. A rule that genuinely must change gets its own brief and its own agreed change, so the owner sees the weakening on its own rather than buried in a feature diff.

## Rules a linter cannot check

Some rules are worth agreeing on even though no gate enforces them yet: every new export carries a JSDoc, no new `any`, relative imports end in `.js`. These belong in `krudo/plan-rules.yaml` once it exists (issue #115), so the Reviewer can check each one against the diff with a cited `path:line`. Keep the list short: scope, contracts, claims and layer boundaries are already enforced by gates, and a rule that repeats them only adds noise.
