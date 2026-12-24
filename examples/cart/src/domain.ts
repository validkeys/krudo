import { randomUUID } from 'node:crypto'
import { Context, Data, Effect, Layer } from 'effect'
import { Db, type DbRow } from './db.js'

export interface User {
  readonly id: string
  readonly name: string
}

export interface Product {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly price: number
  readonly inStock: boolean
}

export interface Item {
  readonly productId: string
  readonly quantity: number
}

export interface Cart {
  readonly userId: string
  readonly items: ReadonlyArray<Item>
}

export type CartRejection = 'OUT_OF_STOCK' | 'UNKNOWN_PRODUCT' | 'PRODUCT_NOT_IN_CART' | 'INVALID_QUANTITY'

export class CartError extends Data.TaggedError('CartError')<{
  readonly reason: CartRejection
  readonly message: string
}> {}

const sql = <T extends DbRow>(text: string, values?: ReadonlyArray<unknown>) =>
  Effect.flatMap(Db, (db) => Effect.promise(() => db.query<T>(text, values)))

/** Runs a statement that must return a row, such as `INSERT ... RETURNING`. No row is a defect. */
const one = <T extends DbRow>(text: string, values?: ReadonlyArray<unknown>): Effect.Effect<T, never, Db> =>
  Effect.flatMap(sql<T>(text, values), (result) => {
    const row = result.rows[0]
    return row === undefined ? Effect.die(`no row returned by ${text}`) : Effect.succeed(row)
  })

/** Runs a statement that returns at most one row. */
const maybe = <T extends DbRow>(text: string, values?: ReadonlyArray<unknown>): Effect.Effect<T | null, never, Db> =>
  Effect.map(sql<T>(text, values), (result) => result.rows[0] ?? null)

/** Runs a statement and returns every row it selects. */
const many = <T extends DbRow>(
  text: string,
  values?: ReadonlyArray<unknown>
): Effect.Effect<ReadonlyArray<T>, never, Db> => Effect.map(sql<T>(text, values), (result) => result.rows)

export interface Session {
  readonly token: string
  readonly userId: string
}

export interface UsersService {
  readonly create: (name: string) => Effect.Effect<User, never, Db>
  readonly byName: (name: string) => Effect.Effect<User | null, never, Db>
}

export class Users extends Context.Service<Users, UsersService>()('cart/Users') {}

type UserRow = { readonly id: string; readonly name: string }

export const UsersLive = Layer.succeed(Users, {
  create: (name) =>
    one<UserRow>('INSERT INTO users (id, name) VALUES ($1, $2) RETURNING id, name', [randomUUID(), name]),
  byName: (name) => maybe<UserRow>('SELECT id, name FROM users WHERE name = $1', [name])
})

export interface ProductAttrs {
  readonly name: string
  readonly price: number
  readonly inStock?: boolean | undefined
}

export interface ProductsService {
  readonly create: (attrs: ProductAttrs) => Effect.Effect<Product, never, Db>
  readonly bySlug: (slug: string) => Effect.Effect<Product | null, never, Db>
  readonly list: Effect.Effect<ReadonlyArray<Product>, never, Db>
}

export class Products extends Context.Service<Products, ProductsService>()('cart/Products') {}

type ProductRow = {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly price_cents: number
  readonly in_stock: boolean
}

const toProduct = (row: ProductRow): Product => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  price: row.price_cents,
  inStock: row.in_stock
})

export const ProductsLive = Layer.succeed(Products, {
  create: (attrs) =>
    Effect.map(
      one<ProductRow>(
        'INSERT INTO products (id, slug, name, price_cents, in_stock) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [randomUUID(), attrs.name.toLowerCase(), attrs.name, attrs.price, attrs.inStock ?? true]
      ),
      toProduct
    ),
  bySlug: (slug) =>
    Effect.map(maybe<ProductRow>('SELECT * FROM products WHERE slug = $1', [slug]), (row) =>
      row === null ? null : toProduct(row)
    ),
  list: Effect.map(many<ProductRow>('SELECT * FROM products ORDER BY name'), (rows) => rows.map(toProduct))
})

export interface CartsService {
  readonly addItem: (userId: string, productId: string, quantity: number) => Effect.Effect<Cart, CartError, Db>
  readonly getCart: (userId: string) => Effect.Effect<Cart, never, Db>
  readonly removeItem: (userId: string, productId: string) => Effect.Effect<Cart, CartError, Db>
  readonly updateQuantity: (userId: string, productId: string, quantity: number) => Effect.Effect<Cart, CartError, Db>
}

export class Carts extends Context.Service<Carts, CartsService>()('cart/Carts') {}

type ItemRow = { readonly product_id: string; readonly quantity: number }

/** A user's cart, its items in a stable order. */
const cartOf = (userId: string): Effect.Effect<Cart, never, Db> =>
  Effect.map(
    many<ItemRow>('SELECT product_id, quantity FROM cart_items WHERE cart_user_id = $1 ORDER BY product_id', [userId]),
    (rows) => ({ userId, items: rows.map((row) => ({ productId: row.product_id, quantity: row.quantity })) })
  )

export const CartsLive = Layer.succeed(Carts, {
  getCart: cartOf,
  addItem: (userId, productId, quantity) =>
    Effect.gen(function* () {
      if (quantity <= 0) {
        return yield* new CartError({ reason: 'INVALID_QUANTITY', message: `Quantity must be greater than zero` })
      }
      const product = yield* maybe<ProductRow>('SELECT * FROM products WHERE id = $1', [productId])
      if (product === null) {
        return yield* new CartError({ reason: 'UNKNOWN_PRODUCT', message: `No product ${productId}` })
      }
      if (!product.in_stock) {
        return yield* new CartError({ reason: 'OUT_OF_STOCK', message: `${product.name} is out of stock` })
      }
      yield* sql('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId])
      yield* sql(
        'INSERT INTO cart_items (cart_user_id, product_id, quantity) VALUES ($1, $2, $3) ' +
          'ON CONFLICT (cart_user_id, product_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity',
        [userId, productId, quantity]
      )
      return yield* cartOf(userId)
    }),
  removeItem: (userId, productId) =>
    Effect.gen(function* () {
      const result = yield* Effect.flatMap(Db, (db) =>
        Effect.promise(() =>
          db.query('DELETE FROM cart_items WHERE cart_user_id = $1 AND product_id = $2', [userId, productId])
        )
      )
      if ((result.rowCount ?? 0) === 0) {
        return yield* new CartError({ reason: 'PRODUCT_NOT_IN_CART', message: `Product ${productId} is not in cart` })
      }
      return yield* cartOf(userId)
    }),
  updateQuantity: (userId, productId, quantity) =>
    Effect.gen(function* () {
      if (quantity <= 0) {
        return yield* new CartError({ reason: 'INVALID_QUANTITY', message: `Quantity must be greater than zero` })
      }
      const result = yield* Effect.flatMap(Db, (db) =>
        Effect.promise(() =>
          db.query('UPDATE cart_items SET quantity = $3 WHERE cart_user_id = $1 AND product_id = $2', [
            userId,
            productId,
            quantity
          ])
        )
      )
      if ((result.rowCount ?? 0) === 0) {
        // Distinguish between unknown product and product not in cart.
        const product = yield* maybe<ProductRow>('SELECT id FROM products WHERE id = $1', [productId])
        if (product === null) {
          return yield* new CartError({ reason: 'UNKNOWN_PRODUCT', message: `No product ${productId}` })
        }
        return yield* new CartError({ reason: 'PRODUCT_NOT_IN_CART', message: `Product ${productId} is not in cart` })
      }
      return yield* cartOf(userId)
    })
})

export interface SessionsService {
  readonly create: (userId: string) => Effect.Effect<Session, never, Db>
  readonly resolve: (token: string) => Effect.Effect<User | null, never, Db>
}

export class Sessions extends Context.Service<Sessions, SessionsService>()('cart/Sessions') {}

type SessionRow = { readonly token: string; readonly user_id: string }

const toSession = (row: SessionRow): Session => ({ token: row.token, userId: row.user_id })

export const SessionsLive = Layer.succeed(Sessions, {
  create: (userId) =>
    Effect.map(
      one<SessionRow>('INSERT INTO sessions (token, user_id) VALUES ($1, $2) RETURNING token, user_id', [
        randomUUID(),
        userId
      ]),
      toSession
    ),
  resolve: (token) =>
    maybe<UserRow>('SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1', [token])
})
