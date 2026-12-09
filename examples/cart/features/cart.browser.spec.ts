import { expect, type Page as PageType } from '@playwright/test'
import { Effect } from 'effect'
import { executor } from '@krudo/core'
import { register } from '@krudo/playwright'
import { Web, type WebHandle } from '../testing/executors/web.js'
import { webEnv } from '../testing/env.js'
import {
  Cart,
  addToCart,
  cannotAddOutOfStock,
  cart,
  mustBeSignedIn,
  outOfStock
} from './cart.feature.js'

type Role = Parameters<PageType['getByRole']>[0]

const goto = (page: PageType, path: string) => Effect.promise(() => page.goto(path))
const click = (page: PageType, name: string) => Effect.promise(() => page.getByRole('button', { name }).click())
const sees = (page: PageType, role: Role, text: string) =>
  Effect.promise(() => expect(page.getByRole(role)).toHaveText(text))
const cartCount = (page: PageType, count: string) =>
  Effect.promise(() => expect(page.locator('#cart-count')).toHaveText(count))

const openProduct = (page: PageType, web: WebHandle, slug: string) => goto(page, `${web.origin}/products/${slug}`)
const addToCartViaUi = (page: PageType) => click(page, 'Add to cart')

register(
  Cart,
  [
    addToCart.pipe(
      executor(Web, {
        act: Effect.gen(function* () {
          const web = yield* Web
          const { user, product } = yield* cart
          const page = yield* web.as(user)
          yield* openProduct(page, web, product.slug)
          yield* addToCartViaUi(page)
          return page
        }),
        observe: (page) =>
          Effect.gen(function* () {
            yield* sees(page, 'status', 'Added to cart')
            yield* cartCount(page, '1')
          })
      })
    ),

    cannotAddOutOfStock.pipe(
      executor(Web, {
        act: Effect.gen(function* () {
          const web = yield* Web
          const { user, product } = yield* outOfStock
          const page = yield* web.as(user)
          yield* openProduct(page, web, product.slug)
          yield* addToCartViaUi(page)
          return page
        }),
        observe: (page) =>
          Effect.gen(function* () {
            yield* sees(page, 'status', 'Out of stock')
            yield* cartCount(page, '0')
          })
      })
    ),

    mustBeSignedIn.pipe(
      executor(Web, {
        act: Effect.gen(function* () {
          const web = yield* Web
          const { product } = yield* cart
          const page = yield* web.anonymous
          yield* openProduct(page, web, product.slug)
          yield* addToCartViaUi(page)
          return page
        }),
        observe: (page) => Effect.promise(() => expect(page).toHaveURL(/\/login$/))
      })
    )
  ],
  { executors: webEnv }
)
