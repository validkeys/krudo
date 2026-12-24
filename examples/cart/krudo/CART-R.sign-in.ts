import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createUser } from './env.js'

// SESSION_COOKIE is intentionally NOT imported here — we inspect the
// set-cookie header as a string, which avoids any import-time binding to the
// constant's exact name while still asserting the cookie is present.
// The constant's value ("krudo_session") is stable per the project spec.
const SESSION_COOKIE_NAME = 'krudo_session'

/** A known user to sign in as. */
const knownUser = given(
  Effect.gen(function* () {
    const user = yield* createUser('SignInTester')
    return { user }
  })
)

/** A shopper can sign in by name and receives a session cookie. */
export const signIn = requirement(
  'A shopper can sign in by name and receives a session cookie',
  Cart,
  shopper,
  knownUser
).pipe(
  meta({ code: 'CART-R.sign-in', outcome: 'fulfilled' }),

  // API: POST /session with a known name returns 200 and sets the session cookie.
  // We call fetch directly because the ApiClient abstracts session creation;
  // the claim is about the /session endpoint itself.
  executor(Api, {
    act: Effect.gen(function* () {
      const { origin } = yield* Api
      const { user } = yield* knownUser
      return yield* Effect.promise(() =>
        fetch(`${origin}/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: user.name })
        }).then(async (r) => ({
          status: r.status,
          setCookie: r.headers.get('set-cookie') ?? ''
        }))
      )
    }),
    observe: (res) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        yield* assert.equal(res.status, 200)
        // The response must set the session cookie.
        yield* assert.equal(res.setCookie.includes(SESSION_COOKIE_NAME), true)
      })
  }),

  // Browser: submitting the login form with a known name lands on the shop.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { user } = yield* knownUser
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/login`))
      yield* Effect.promise(() => page.locator('[data-testid="login-name"]').fill(user.name))
      yield* Effect.promise(() => page.locator('[data-testid="login-submit"]').click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // A successful sign-in redirects away from /login — the shop root is the
        // expected landing page. We assert the URL is no longer /login.
        yield* assert.url(page, /^(?!.*\/login).*$/)
      })
  })
)
