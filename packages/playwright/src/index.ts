import { test, type Browser as BrowserType, type BrowserContext, type Page as PageType } from '@playwright/test'
import { Context, Effect, Layer, type Scope } from 'effect'
import { type Feature, plan, type RegisterOptions } from '@krudo/core'

/** The Playwright `browser` for the current test. */
export class PlaywrightBrowser extends Context.Service<PlaywrightBrowser, BrowserType>()('playwright/browser') {}

/** The Playwright `context` for the current test. */
export class PlaywrightContext extends Context.Service<PlaywrightContext, BrowserContext>()('playwright/context') {}

/** The Playwright `page` for the current test. */
export class PlaywrightPage extends Context.Service<PlaywrightPage, PageType>()('playwright/page') {}

export { VacuousPass, type RegisterOptions } from '@krudo/core'

const fixturesLayer = ({ browser, context, page }: { browser: BrowserType; context: BrowserContext; page: PageType }) =>
  Layer.mergeAll(
    Layer.succeed(PlaywrightBrowser, browser),
    Layer.succeed(PlaywrightContext, context),
    Layer.succeed(PlaywrightPage, page)
  )

/** Registers every executor of a feature as its own Playwright test, on a live clock. */
export const register = (feature: Feature, options: RegisterOptions): void => {
  for (const t of plan(feature, options)) {
    test(t.name, async ({ browser, context, page }) => {
      const effect = t.effect.pipe(Effect.provide(fixturesLayer({ browser, context, page })))
      // The context is erased, so it is named as a Scope for `scoped` to settle to none before running.
      await Effect.runPromise(Effect.scoped(effect as Effect.Effect<void, any, Scope.Scope>))
    })
  }
}
