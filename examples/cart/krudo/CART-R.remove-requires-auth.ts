import { Effect } from 'effect'
import { executor, meta, requirement, skip } from '@krudo/core'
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
 * - Browser: an anonymous user is redirected to /login before the cart page loads,
 *   so there is no DOM action to exercise. Auth is proven at the API boundary above.
 *   See skip() below.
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
      // Add the item so the signed-in remove has something to delete.
      yield* (yield* Api).as(user).addItem(product.id, 1)
      const authedRes = yield* (yield* Api).as(user).removeItem(product.id)
      return { anonRes, authedStatus: authedRes.status }
    }),
    observe: ({ anonRes, authedStatus }) =>
      Effect.gen(function* () {
        const { assert } = yield* Api
        // Anonymous must be refused with 401 UNAUTHENTICATED.
        yield* assert.equal(anonRes.status, 401)
        yield* assert.deepEqual(yield* anonRes.json<{ reason: string }>(), { reason: 'UNAUTHENTICATED' })
        // The signed-in path must return 200 — today the route is missing so this
        // returns 404. This is the goalpost: it fails until the route is built.
        yield* assert.equal(authedStatus, 200)
      })
  }),

  // Browser: an anonymous user is redirected to /login before the cart page loads.
  // There is no Remove button to click and no cart page to reach — there is no
  // meaningful browser action to drive. The API executor above is sufficient to
  // prove the auth rule. Do not replace this with executor(Web, ...) without first
  // confirming that an anonymous user can reach a cart page with a Remove button.
  skip(
    Web,
    'anonymous users are redirected to /login before the cart page loads — no browser action to exercise; auth is proven at the API boundary'
  )
)
