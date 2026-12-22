import { Effect } from 'effect'
import { executor, given, meta, requirement } from '@krudo/core'
import { Web } from './executors/web.js'
import { Cart, shopper } from './CART-F.shopping-cart.feature.js'
import { createProduct } from './env.js'

/** A product to view. */
const viewable = given(
  Effect.gen(function* () {
    const product = yield* createProduct({ name: 'Cappuccino', price: 1050, inStock: true })
    return { product }
  })
)

/** A shopper can view an individual product page. */
export const productPage = requirement(
  'A shopper can view an individual product page',
  Cart,
  shopper,
  viewable
).pipe(
  meta({ code: 'CART-R.product-page', outcome: 'fulfilled' }),

  // Browser: /products/<slug> shows name, price, and Add to cart button.
  executor(Web, {
    act: Effect.gen(function* () {
      const web = yield* Web
      const { product } = yield* viewable
      const page = yield* web.anonymous
      yield* Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))
      return page
    }),
    observe: (page) =>
      Effect.gen(function* () {
        const { assert } = yield* Web
        const { product } = yield* viewable
        yield* assert.text(page.locator(`[data-testid="product-name"]`), product.name)
        yield* assert.text(page.locator(`[data-testid="product-price"]`), '£10.50')
        yield* assert.text(page.getByRole('button', { name: 'Add to cart' }), 'Add to cart')
      })
  })
)
