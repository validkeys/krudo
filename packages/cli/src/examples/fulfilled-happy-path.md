---
id: fulfilled-happy-path
title: Fulfilled claim — happy path
tags: fulfilled, domain, api, browser
description: A shopper adds a product to their cart. Shows the standard shape for a fulfilled claim at all three boundaries.
---

# Fulfilled claim — happy path

A fulfilled claim proves the system does what it promises.
`act` performs the interaction; `observe` checks the result.
Both `act` and `observe` yield the same given values — `act` does not pass data to `observe` through side channels.

```typescript
import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { App } from './executors/app.js'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/** I can add a product to my shopping cart. */
export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper, cart).pipe(
  meta({ code: 'CART-R.add-to-cart', outcome: 'fulfilled' }),

  // Domain: drive through the services directly.
  executor(App, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* App).as(user).addItem(product.id, 1)
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* App
        const { user, product } = yield* cart
        yield* assert.deepEqual(result, { userId: user.id, items: [{ productId: product.id, quantity: 1 }] })
      })
  }),

  // API: drive over HTTP.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      return yield* (yield* Api).as(user).addItem(product.id, 1)
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        const { user, product } = yield* cart
        yield* assert.equal(res.status, 201)
        yield* assert.deepEqual(yield* res.json(), {
          userId: user.id,
          items: [{ productId: product.id, quantity: 1 }]
        })
      })
  }),

  // Browser: drive the real page in Chromium.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user, product } = yield* cart
      const page = yield* web.as(user)
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        yield* assert.text(page.locator('#cart-count'), '1')
      })
  })
)
```

## Key points

- `meta({ outcome: 'fulfilled' })` — the gate expects this test to **pass** once the feature exists.
- Each executor is independent: `act` in the domain executor does not affect the api executor.
- Browser `act` uses `yield* Effect.promise(() => ...)` for every Playwright call. No `await` inside `Effect.gen`.
- No per-action timeouts on clicks. The framework's own timeout handles slow elements.
