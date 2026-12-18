---
id: constrained-auth-and-error-shape
title: Constrained claim — auth guard and error shape
tags: constrained, api, browser, auth, error-shape, given
description: An unauthenticated request is rejected. Shows the { reason } error envelope, anonymous API calls, browser redirect checks, and a factory call inside a given.
---

# Constrained claim — auth guard and error shape

A constrained claim proves the system refuses what it must refuse.
This example covers three patterns that go wrong without an explicit anchor:

1. **Error envelope** — all API errors use `{ reason: string }`, never `{ error: string }`. Auth errors (401), validation errors (422), and business rejections all use the same field.
2. **Auth at the right boundaries** — the domain has no session concept; sign-in guards are proven at `api` and `browser` only.
3. **Factory calls in a given** — `createProduct`, `createUser`, and similar factories must appear inside a `given`, never inline in `act` or `observe`.

```typescript
import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createProduct } from './env.js'

// ---------------------------------------------------------------------------
// Private given — a second product seeded once, shared by act and observe.
// Every factory call (createProduct, createUser) must be inside a given.
// Never call a factory inline in act or observe — the rows must be seeded
// exactly once per test, and given guarantees that.
// ---------------------------------------------------------------------------

/** An out-of-stock product, seeded once per test run. */
const outOfStock = given(
  Effect.gen(function* () {
    const { user } = yield* cart
    // Factory call is here — not in act, not in observe.
    const product = yield* createProduct({ name: 'Decaf', price: 1100, inStock: false })
    return { user, product }
  })
)

/** I cannot add an out-of-stock product. */
export const cannotAddOutOfStock = requirement(
  'I cannot add an out-of-stock product',
  Cart,
  shopper,
  cart,
  outOfStock
).pipe(
  meta({ code: 'CART-R.cannot-add-out-of-stock', outcome: 'constrained' }),

  // Domain: the error surfaces as a typed Effect failure.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* outOfStock
      // Effect.flip turns a failure into a success so observe can inspect it.
      return yield* Effect.flip((yield* App).as(user).addItem(product.id, 1))
    }),
    observe: (error) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        // Domain errors carry a `reason` field — same name as the API field.
        yield* assert.equal(error.reason, 'OUT_OF_STOCK')
      })
  }),

  // API: the error surfaces as an HTTP response.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* outOfStock
      return yield* (yield* Api).as(user).addItem(product.id, 1)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 409)
        // ALL API errors use { reason: string }. Never { error: string }.
        // Auth (401), validation (422), business rejections — all use `reason`.
        yield* assert.deepInclude(yield* res.json<{ reason: string }>(), { reason: 'OUT_OF_STOCK' })
      })
  }),

  // Browser: check what the user sees on screen.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* outOfStock
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      // No { timeout: ... } on this click — the framework handles timeouts.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        yield* assert.text(page.getByRole('status'), 'Out of stock')
        yield* assert.text(page.locator('#cart-count'), '0')
      })
  })
)
```

## Key points

- **`{ reason }` not `{ error }`** — the field is `reason` for every error response in this project.
- **Given for factories** — `createProduct` is called once, inside `outOfStock`. Both `act` and `observe` yield `outOfStock` to get the same row.
- **No per-action timeouts** — `.click()` with no options. The framework timeout applies.
- **Domain skips the auth boundary** — if the claim were about sign-in (not out-of-stock), `domain` would be omitted since the domain has no session concept.
