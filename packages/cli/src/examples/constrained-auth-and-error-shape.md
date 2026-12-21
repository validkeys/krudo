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

---

## Pitfall: a missing route already returns a plausible status

**This is the most common cause of gate refusals.** The server has a catch-all at the bottom:

```
return json(404, { reason: 'NOT_FOUND' })
```

This means: a `DELETE /cart/items/<id>` route that does not exist yet **already** responds `404 { reason: 'NOT_FOUND' }` today. If the designed endpoint error is also `404`, writing:

```typescript
yield * assert.equal(res.status, 404)
yield * assert.deepEqual(yield * res.json<{ reason: string }>(), { reason: 'NOT_FOUND' })
```

**will pass today, before the feature exists.** That is a fake green — it proves nothing.

Similarly, the auth guard runs before the route check. An anonymous `DELETE` to any route **already** returns `401 { reason: 'UNAUTHENTICATED' }` today. Asserting `401` for a remove-auth claim passes today, before the remove route exists.

### The fix: assert the designed endpoint's specific behavior

When the new route is built it will return a **specific, semantic** reason code — not the generic fallthrough. Assert that exact code. For a "not in cart" rejection:

```typescript
// WRONG — matches the today's fallthrough; passes before the feature exists
yield * assert.equal(res.status, 404)
yield * assert.deepEqual(yield * res.json<{ reason: string }>(), { reason: 'NOT_FOUND' })

// RIGHT — the new endpoint returns 422 with a semantic reason once it exists
yield * assert.equal(res.status, 422)
yield * assert.deepEqual(yield * res.json<{ reason: string }>(), { reason: 'PRODUCT_NOT_IN_CART' })
```

For an auth claim on a route that does not exist yet:

```typescript
// WRONG — the global auth guard already returns 401 for any route today
yield * assert.equal(res.status, 401)
yield * assert.deepEqual(yield * res.json<{ reason: string }>(), { reason: 'UNAUTHENTICATED' })

// RIGHT — scope the browser test to the specific new UI control that does not exist
// (clicking the Remove button that the feature will add, not just visiting /cart)
yield *
  Effect.promise(() =>
    page.locator(`li[data-product-id="${product.id}"]`).getByRole('button', { name: 'Remove' }).click()
  )
// The Remove button does not exist yet — the click fails. That is the correct goalpost.
// When the button is added, clicking it without a session must redirect to /login.
```

### Rule of thumb

Before writing an observe block, ask: **does this assertion already pass today?**
If the answer is yes, the observe is testing the wrong thing. Find the **specific new behavior** the design requires — a new status code, a new reason string, a new UI element — and assert that instead.
