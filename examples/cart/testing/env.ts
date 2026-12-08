import { Effect, Layer } from 'effect'
import {
  CartsLive,
  type Db,
  DbLive,
  type Product,
  type ProductAttrs,
  Products,
  ProductsLive,
  ServerLive,
  SessionsLive,
  type User,
  Users,
  UsersLive
} from '../src/index.js'
import { ApiLive } from './executors/api.js'
import { AppLive } from './executors/app.js'
import { WebLive } from './executors/web.js'

// Factories. The data model is the example's own; krudo knows nothing about it.

/** A shopper the cart knows about. */
export const createUser = (name: string): Effect.Effect<User, never, Users | Db> =>
  Effect.flatMap(Users, (users) => users.create(name))

/** A product for sale, in stock unless told otherwise. */
export const createProduct = (attrs: ProductAttrs): Effect.Effect<Product, never, Products | Db> =>
  Effect.flatMap(Products, (products) => products.create(attrs))

// Layer graphs, one per runner.

const services = Layer.mergeAll(UsersLive, ProductsLive, CartsLive, SessionsLive).pipe(Layer.provideMerge(DbLive))

/** Everything the `domain` and `api` executors need. */
export const apiEnv = ApiLive.pipe(
  Layer.provideMerge(ServerLive),
  Layer.provideMerge(AppLive),
  Layer.provideMerge(services)
)

/** Everything the `browser` executor needs, on top of the API environment. */
export const webEnv = WebLive.pipe(Layer.provideMerge(apiEnv))
