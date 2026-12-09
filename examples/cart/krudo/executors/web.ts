import type { Page as PageType } from '@playwright/test'
import { Context, Effect, Layer, type Scope } from 'effect'
import { PlaywrightBrowser } from '@krudo/playwright'
import { Db } from '../../src/db.js'
import { Sessions, type User } from '../../src/domain.js'
import { Server, SESSION_COOKIE } from '../../src/http.js'

/** Drives the cart's pages in a real browser, one context per actor. */
export interface WebHandle {
  readonly origin: string
  readonly as: (user: User) => Effect.Effect<PageType, never, Db | Scope.Scope>
  readonly anonymous: Effect.Effect<PageType, never, Scope.Scope>
}

/** The `browser` executor: the cart's pages in a real browser. */
export class Web extends Context.Service<Web, WebHandle>()('browser') {}

/** Provides `Web`. Needs `PlaywrightBrowser`, `Server` and `Sessions`. */
export const WebLive = Layer.effect(
  Web,
  Effect.gen(function* () {
    const browser = yield* PlaywrightBrowser
    const { origin } = yield* Server
    const sessions = yield* Sessions
    const open = (cookies: ReadonlyArray<{ readonly name: string; readonly value: string }>) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          const context = await browser.newContext()
          const page = await context.newPage()
          await context.addCookies(cookies.map((c) => ({ ...c, domain: '127.0.0.1', path: '/' })))
          await page.goto(`${origin}/`)
          return page
        }),
        (page) => Effect.promise(() => page.context().close())
      )
    return {
      origin,
      as: (user) => Effect.flatMap(sessions.create(user.id), (s) => open([{ name: SESSION_COOKIE, value: s.token }])),
      anonymous: open([])
    }
  })
)
