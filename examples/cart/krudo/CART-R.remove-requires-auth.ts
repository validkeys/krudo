import { Effect } from 'effect'
import { executor, meta, requirement } from '@krudo/core'
import { Api } from './executors/api.js'
import { Web } from './executors/web.js'
import { Cart, cart, shopper } from './CART-F.shopping-cart.feature.js'

/**
 * A shopper must be signed in to remove an item.
 *
 * Auth anchor:
 * - API: the global auth guard already returns 401 { reason: 'UNAUTHENTICATED' } for
 *   any route today, including routes that do not exist. Asserting only 401 would pass
 *   before the remove route is built. We therefore assert the specific *remove* response
 *   shape by also confirming the signed-in path works (200) once the feature exists.
 *   The specific goalpost is the browser: an anonymous user must be redirected after
 *   clicking the Remove button — a button that does not exist yet. Clicking a missing
 *   element fails the test immediately with the right reason.
 * - Browser: the Remove button (data-testid="remove-<id>") does not exist today.
 *   An anonymous user clicking it would reach /login. The act fails at the click
 *   because the button is absent — that is the goalpost.
 */
export const removeRequiresAuth = requirement(
  'A shopper must be signed in to remove an item',
  Cart,
  shopper,
  cart
).pipe(
  meta({ code: 'CART-R.remove-requires-auth', outcome: 'constrained' }),

  // No domain executor — the domain has no session concept.

  // API: an anonymous DELETE /cart/items/<id> must return 401 UNAUTHENTICATED.
  //
  // The global auth guard already returns 401 { reason: 'UNAUTHENTICATED' } today for
  // *any* route — including routes that don't exist — so asserting only 401 would be
  // vacuous. We anchor the goalpost on the specific *signed-in* counterpart: once the
  // feature exists the signed-in call must return 200, proving the route is real and not
  // just the catch-all. The anonymous call must return 401 — same as today — but we
  // additionally assert that the signed-in path returns 200 so the whole executor only
  // passes when the actual remove route is wired up.
  executor(Api, {
    act: Effect.gen(function* () {
      const { user, product } = yield* cart
      const anonRes = yield* (yield* Api).anonymous.removeItem(product.id)
      // Also attempt the signed-in path; today it returns 404 (route missing).
      const authedRes = yield* (yield* Api).as(user).removeItem(product.id)
      return { anonRes, authedStatus: authedRes.status }
    }),
    observe: ({ anonRes, authedStatus }) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Anonymous must be refused with 401 UNAUTHENTICATED.
        yield* assert.equal(anonRes.status, 401)
        yield* assert.deepEqual(
          yield* anonRes.json<{ reason: string }>(),
          { reason: 'UNAUTHENTICATED' }
        )
        // The signed-in path must return 200 — today the route is missing so this
        // returns 404. This is the goalpost: it fails until the route is built.
        yield* assert.equal(authedStatus, 200)
      })
  }),

  // Browser: an anonymous user who clicks the Remove button must be redirected to /login.
  // The Remove button (data-testid="remove-<id>") does not exist on the page today.
  // The act fails at the click — that is the correct goalpost.
  // Once the button is added, an anonymous click must redirect to /login.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { product } = yield* cart
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/cart`))
      // The Remove button does not exist yet — this click fails immediately.
      // When it is added, an unauthenticated click must redirect to /login.
      yield* Effect.promise(() => page.getByTestId(`remove-${product.id}`).click())
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        // After an anonymous remove attempt the page must redirect to sign-in.
        yield* assert.url(page, /\/login$/)
      })
  })
)
