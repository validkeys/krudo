---
id: constrained-auth-only
title: Constrained claim — sign-in guard (api and browser only)
tags: constrained, api, browser, auth, anonymous, error-shape
description: An unauthenticated request is rejected with 401. Shows anonymous API calls, browser redirect assertions, and why the domain executor is omitted for session-scoped claims.
---

# Constrained claim — sign-in guard (api and browser only)

Some claims cannot be proven at the domain boundary because the domain has no session concept.
A sign-in guard is one: the domain does not know what "signed out" means, so the claim is proven at `api` and `browser` only.

```typescript
import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** I must be signed in to add a product. */
export const mustBeSignedIn = requirement('I must be signed in to add a product', Cart, shopper, cart).pipe(
  meta({ code: 'CART-R.must-be-signed-in', outcome: 'constrained' }),

  // No domain executor — the domain has no session concept.

  // API: anonymous call returns 401 with { reason: 'UNAUTHENTICATED' }.
  executor(Api, {
    act: Effect.gen(function* () {
      const { product } = yield* cart
      // `anonymous` makes the call without a session cookie.
      return yield* (yield* Api).anonymous.addItem(product.id, 1)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 401)
        // Error field is always `reason` — not `error`, not `message`.
        yield* assert.deepEqual(yield* res.json<{ reason: string }>(), { reason: 'UNAUTHENTICATED' })
      })
  }),

  // Browser: anonymous visit is redirected to /login.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { product } = yield* cart
      // `web.anonymous` opens a page with no session cookie.
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      // No { timeout: ... } — the framework handles timeouts.
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After an anonymous action the page must redirect to sign-in.
        yield* assert.url(page, /\/login$/)
      })
  })
)
```

## Key points

- **No domain executor** — omit it when the claim is about sessions; the domain has no such concept.
- **`anonymous`** — `Api.anonymous` and `web.anonymous` make calls without a session. `as(user)` creates one.
- **`{ reason: 'UNAUTHENTICATED' }`** — the field is always `reason`, including for 401 auth errors.
- **No per-action timeout** — `.click()` with no options.
- **`observe` checks the redirect URL** — `assert.url(page, /\/login$/)` is the goalpost for the browser case.
