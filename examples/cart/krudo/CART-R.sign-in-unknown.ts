import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'

/** Signing in with an unknown name is rejected. */
export const signInUnknown = requirement(
  'Signing in with an unknown name is rejected',
  Cart,
  shopper
).pipe(
  meta({ code: 'CART-R.sign-in-unknown', outcome: 'constrained' }),

  // API: POST /session with an unknown name returns 404 { reason: 'UNKNOWN_USER' }.
  // The /session endpoint is not under the auth guard, so the response shape is
  // specific to the sign-in handler — not the generic 404 fallthrough.
  executor(Api, {
    act: Effect.gen(function* () {
      const { origin } = yield* Api
      return yield* Effect.promise(() =>
        fetch(`${origin}/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'nobody-xyzzy-unknown-9999' })
        }).then(async (r) => ({
          status: r.status,
          body: (await r.json()) as { reason: string }
        }))
      )
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 404)
        // The sign-in handler returns { reason: 'UNKNOWN_USER' } — not the
        // generic NOT_FOUND that the catch-all returns. These differ: the
        // catch-all would return { reason: 'NOT_FOUND' }.
        yield* assert.deepEqual(res.body, { reason: 'UNKNOWN_USER' })
      })
  }),

  // Browser: the login form shows an inline error for an unknown name.
  // The error element [data-testid="login-error"] does not exist in the
  // success path, so this observe cannot pass by accident.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/login`))
      yield* Effect.promise(() => page.locator('[data-testid="login-name"]').fill('nobody-xyzzy-unknown-9999'))
      yield* Effect.promise(() => page.locator('[data-testid="login-submit"]').click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // The login page must remain at /login and show an inline error.
        yield* assert.url(page, /\/login/)
        yield* assert.text(page.locator('[data-testid="login-error"]'), /unknown/i)
      })
  })
)
