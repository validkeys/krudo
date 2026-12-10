import type { Locator, Page as PageType } from '@playwright/test'
import { expect } from '@playwright/test'
import { Context, Effect, Layer, type Scope } from 'effect'
import { PlaywrightBrowser } from '@krudo/playwright'
import { Db } from '../../src/db.js'
import { Sessions, type User } from '../../src/domain.js'
import { Server, SESSION_COOKIE } from '../../src/http.js'
import { type ValueAssert } from './app.js'

// ---------------------------------------------------------------------------
// Assertion interface (defined here, not in @krudo/core)
// ---------------------------------------------------------------------------

/** DOM assertions backed by Playwright's async locator matchers. */
export interface WebAssert extends ValueAssert {
  /** Assert that a locator's text matches the given string or regex. */
  readonly text: (locator: Locator, text: string | RegExp) => Effect.Effect<void>
  /** Assert that the page URL matches the given string or regex. */
  readonly url: (page: PageType, pattern: string | RegExp) => Effect.Effect<void>
}

const webAssert: WebAssert = {
  equal: (actual, expected) =>
    Effect.promise(async () => {
      expect(actual).toStrictEqual(expected)
    }),
  deepEqual: (actual, expected) =>
    Effect.promise(async () => {
      expect(actual).toStrictEqual(expected)
    }),
  deepInclude: (actual, subset) =>
    Effect.promise(async () => {
      expect(actual).toMatchObject(subset as Record<string, unknown>)
    }),
  text: (locator, text) => Effect.promise(() => expect(locator).toHaveText(text)),
  url: (page, pattern) => Effect.promise(() => expect(page).toHaveURL(pattern))
}

// ---------------------------------------------------------------------------
// Web executor
// ---------------------------------------------------------------------------

/** Drives the cart's pages in a real browser, one context per actor. */
export interface WebHandle {
  readonly origin: string
  readonly as: (user: User) => Effect.Effect<PageType, never, Db | Scope.Scope>
  readonly anonymous: Effect.Effect<PageType, never, Scope.Scope>
  readonly assert: WebAssert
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
      anonymous: open([]),
      assert: webAssert
    }
  })
)
