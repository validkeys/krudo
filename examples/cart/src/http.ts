import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Context, Data, Effect, Layer } from 'effect'
import { Db } from './db.js'
import {
  CartError,
  type Cart,
  type CartRejection,
  Carts,
  type CartsService,
  Products,
  type ProductsService,
  Sessions,
  type SessionsService,
  type User,
  Users,
  type UsersService
} from './domain.js'
import { cartPage, indexPage, loginPage, notFoundPage, productPage } from './pages.js'

/** The cookie that carries a session. */
export const SESSION_COOKIE = 'krudo_session'

interface Reply {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string
}

const json = (status: number, body: unknown): Reply => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
})

const html = (status: number, body: string): Reply => ({
  status,
  headers: { 'content-type': 'text/html' },
  body
})

const redirect = (location: string): Reply => ({ status: 302, headers: { location }, body: '' })

const statusFor: Record<CartRejection, number> = {
  OUT_OF_STOCK: 409,
  UNKNOWN_PRODUCT: 404,
  PRODUCT_NOT_IN_CART: 422,
  INVALID_QUANTITY: 400
}

/** Status codes for the PATCH /cart/items/:id endpoint (quantity update). */
const statusForUpdate: Record<CartRejection, number> = {
  OUT_OF_STOCK: 409,
  UNKNOWN_PRODUCT: 404,
  PRODUCT_NOT_IN_CART: 422,
  INVALID_QUANTITY: 422
}

interface Deps {
  readonly carts: CartsService
  readonly products: ProductsService
  readonly sessions: SessionsService
  readonly users: UsersService
}

/** VAT rate applied to every cart: 20 %. */
const TAX_RATE = 0.2

/** Attaches computed summary figures (in cents) to a cart for HTTP responses. */
const withTotal = (
  cart: Cart,
  deps: Deps
): Effect.Effect<Cart & { readonly subtotal: number; readonly tax: number; readonly total: number }, never, Db> =>
  Effect.gen(function* () {
    const products = yield* deps.products.list
    const priceMap = new Map(products.map((p) => [p.id, p.price]))
    const subtotal = cart.items.reduce((sum, item) => sum + (priceMap.get(item.productId) ?? 0) * item.quantity, 0)
    const tax = Math.round(subtotal * TAX_RATE)
    const total = subtotal + tax
    return { ...cart, subtotal, tax, total }
  })

/** The client went away before its request was complete: nobody is left to answer, and nothing failed. */
class ClientGone extends Data.TaggedError('ClientGone')<{}> {}

const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    let body = ''
    // A client that goes away never ends the body, and its events may already have fired.
    const gone = (): void => reject(new ClientGone())
    if (req.aborted || req.destroyed) {
      gone()
      return
    }
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(body) as Record<string, unknown>)
      } catch (error) {
        reject(error)
      }
    })
    req.on('aborted', gone)
    req.on('close', gone)
  })

const cookie = (req: IncomingMessage, name: string): string | null => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return null
}

const wantsHtml = (req: IncomingMessage): boolean => (req.headers.accept ?? '').includes('text/html')

/** The user a request's session cookie names, or null when it names none. */
const sessionUser = (req: IncomingMessage, deps: Deps): Effect.Effect<User | null, never, Db> => {
  const token = cookie(req, SESSION_COOKIE)
  return token === null ? Effect.succeed(null) : deps.sessions.resolve(token)
}

/** The page a GET asks for, or null when the request is not for a page. */
const getPage = (url: URL, deps: Deps): Effect.Effect<Reply | null, never, Db> =>
  Effect.gen(function* () {
    if (url.pathname === '/') {
      return html(200, indexPage(yield* deps.products.list))
    }
    if (url.pathname === '/login') {
      return html(200, loginPage())
    }
    if (url.pathname.startsWith('/products/')) {
      const product = yield* deps.products.bySlug(url.pathname.slice('/products/'.length))
      return product === null ? html(404, notFoundPage()) : html(200, productPage(product))
    }
    return null
  })

/** Signs a user in by name and sets the session cookie. */
const signIn = (req: IncomingMessage, deps: Deps): Effect.Effect<Reply, never, Db> =>
  Effect.gen(function* () {
    const body = yield* Effect.promise(() => readJson(req))
    const user = yield* deps.users.byName(String(body.name))
    if (user === null) {
      return json(404, { reason: 'UNKNOWN_USER' })
    }
    const session = yield* deps.sessions.create(user.id)
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': `${SESSION_COOKIE}=${session.token}; Path=/; HttpOnly; SameSite=Lax`
      },
      body: JSON.stringify({ userId: user.id })
    }
  })

/** Adds a product to the signed-in user's cart. */
const addToCart = (req: IncomingMessage, userId: string, deps: Deps): Effect.Effect<Reply, CartError, Db> =>
  Effect.gen(function* () {
    const body = yield* Effect.promise(() => readJson(req))
    return json(201, yield* deps.carts.addItem(userId, String(body.productId), Number(body.quantity)))
  })

/** The signed-in user's cart, as a page for a browser or as JSON. */
const showCart = (req: IncomingMessage, userId: string, deps: Deps): Effect.Effect<Reply, never, Db> =>
  Effect.gen(function* () {
    const cart = yield* deps.carts.getCart(userId)
    if (wantsHtml(req)) {
      const cartWithTotal = yield* withTotal(cart, deps)
      return html(200, cartPage(cartWithTotal))
    }
    return json(200, cart)
  })

/** Removes a product from the signed-in user's cart. */
const removeFromCart = (productId: string, userId: string, deps: Deps): Effect.Effect<Reply, CartError, Db> =>
  Effect.flatMap(deps.carts.removeItem(userId, productId), (cart) =>
    Effect.map(withTotal(cart, deps), (cw) => json(200, cw))
  )

/** Updates the quantity of a product in the signed-in user's cart. */
const updateCartItem = (
  req: IncomingMessage,
  productId: string,
  userId: string,
  deps: Deps
): Effect.Effect<Reply, never, Db> =>
  Effect.gen(function* () {
    const body = yield* Effect.promise(() => readJson(req))
    return yield* deps.carts.updateQuantity(userId, productId, Number(body.quantity)).pipe(
      Effect.flatMap((cart) => withTotal(cart, deps).pipe(Effect.map((cw) => json(200, cw)))),
      Effect.catchTag('CartError', (error) =>
        Effect.succeed(json(statusForUpdate[error.reason], { reason: error.reason }))
      )
    )
  })

/**
 * Everything the cart serves. Pages and the session endpoint are public;
 * everything else is for a signed-in user.
 */
const route = (req: IncomingMessage, deps: Deps): Effect.Effect<Reply, CartError, Db> =>
  Effect.gen(function* () {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method

    if (method === 'GET') {
      const page = yield* getPage(url, deps)
      if (page !== null) return page
    }
    if (method === 'POST' && url.pathname === '/session') {
      return yield* signIn(req, deps)
    }

    const user = yield* sessionUser(req, deps)

    // GET /cart is accessible to anonymous users (they see an empty cart).
    if (method === 'GET' && url.pathname === '/cart') {
      if (user === null) {
        return wantsHtml(req)
          ? html(200, cartPage({ userId: '', items: [], subtotal: 0, tax: 0, total: 0 }))
          : json(200, { userId: '', items: [] })
      }
      return yield* showCart(req, user.id, deps)
    }

    if (user === null) {
      return wantsHtml(req) ? redirect('/login') : json(401, { reason: 'UNAUTHENTICATED' })
    }
    if (method === 'POST' && url.pathname === '/cart/items') {
      return yield* addToCart(req, user.id, deps)
    }
    if (method === 'DELETE' && url.pathname.startsWith('/cart/items/')) {
      const productId = url.pathname.slice('/cart/items/'.length)
      return yield* removeFromCart(productId, user.id, deps)
    }
    if (method === 'PATCH' && url.pathname.startsWith('/cart/items/')) {
      const productId = url.pathname.slice('/cart/items/'.length)
      return yield* updateCartItem(req, productId, user.id, deps)
    }
    return json(404, { reason: 'NOT_FOUND' })
  })

const send = (res: ServerResponse) => (reply: Reply) => {
  res.writeHead(reply.status, reply.headers)
  res.end(reply.body)
}

/** What the server does when its scope closes: `begin` starts stopping, and `drain` settles once nothing is left being answered. */
interface Stopping {
  readonly begin: () => void
  readonly drain: () => Promise<void>
}

/**
 * Starts the server on `port` and stops it when the scope closes: nothing
 * new is taken, every request still being answered finishes, and then the
 * rest of the connections are closed.
 */
const listen = (handle: (req: IncomingMessage, res: ServerResponse) => void, stopping: Stopping, port = 0) =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const server = createServer(handle)
      server.once('listening', () => resume(Effect.succeed(server)))
      server.listen(port, '127.0.0.1')
    }),
    (server) =>
      Effect.promise(async () => {
        stopping.begin()
        const closed = new Promise<void>((resolve) => server.close(() => resolve()))
        // The database closes right after this release, and pg ends its connection under a query that is still running.
        await stopping.drain()
        // One turn of the event loop lets the last responses leave.
        await new Promise<void>((resolve) => setImmediate(resolve))
        server.closeAllConnections()
        await closed
      })
  ).pipe(
    Effect.flatMap((server) => {
      const address = server.address()
      return address === null || typeof address === 'string'
        ? Effect.die('the HTTP server has no address')
        : Effect.succeed(address.port)
    })
  )

export interface ServerService {
  readonly origin: string
}

/** The cart's HTTP surface, pages and API, on a random local port. */
export class Server extends Context.Service<Server, ServerService>()('cart/server') {}

/** Builds a Server layer bound to the given port (default: random port 0). */
export const serverLiveOnPort = (port = 0): Layer.Layer<Server, never, Db | Carts | Products | Sessions | Users> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const db = yield* Db
      const deps: Deps = {
        carts: yield* Carts,
        products: yield* Products,
        sessions: yield* Sessions,
        users: yield* Users
      }
      // Every request the server has taken and not finished answering, with
      // the response it will send. The release waits for them.
      const answering = new Map<ServerResponse, Promise<void>>()
      let stopping = false
      const handle = (req: IncomingMessage, res: ServerResponse): void => {
        // A client is told not to send again on a connection the server answers while it is stopping.
        if (stopping) res.shouldKeepAlive = false
        let finished = (): void => {}
        const pending = new Promise<void>((resolve) => {
          finished = resolve
        })
        answering.set(res, pending)
        void Effect.runPromise(
          route(req, deps).pipe(
            Effect.provideService(Db, db),
            Effect.catchTag('CartError', (error) =>
              Effect.succeed(json(statusFor[error.reason], { reason: error.reason }))
            ),
            // A client that went away mid-request is the one defect that is no failure.
            Effect.catchDefect((defect) => (defect instanceof ClientGone ? Effect.succeed(null) : Effect.die(defect))),
            Effect.map((reply) => {
              if (reply !== null) send(res)(reply)
            }),
            // Tells the release the request is answered, however it ended. The
            // promise runPromise returns is left as it was, so a failure is
            // still reported as one.
            Effect.ensuring(
              Effect.sync(() => {
                finished()
                answering.delete(res)
              })
            )
          )
        )
      }
      const boundPort = yield* listen(
        handle,
        {
          begin: () => {
            stopping = true
            for (const res of answering.keys()) res.shouldKeepAlive = false
          },
          drain: async () => {
            // A request taken in the turn after the last one ended is seen too.
            while (answering.size > 0) {
              await Promise.all(answering.values())
              await new Promise<void>((resolve) => setImmediate(resolve))
            }
          }
        },
        port
      )
      return Layer.succeed(Server, { origin: `http://127.0.0.1:${boundPort}` })
    })
  )

/** The cart's HTTP surface on a random local port (used by per-test environments). */
export const ServerLive = serverLiveOnPort()
