import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type Browser as BrowserType, type BrowserContext, type Page as PageType } from '@playwright/test'

const describe = test.describe
import { Context, Effect, Layer, type Scope } from 'effect'
import {
  type Evidence,
  evidence,
  type Feature,
  type Requirement,
  plan,
  type RegisterOptions,
  type Test
} from '@krudo/core'

/** The Playwright `browser` for the current test. */
export class PlaywrightBrowser extends Context.Service<PlaywrightBrowser, BrowserType>()('playwright/browser') {}

/** The Playwright `context` for the current test. */
export class PlaywrightContext extends Context.Service<PlaywrightContext, BrowserContext>()('playwright/context') {}

/** The Playwright `page` for the current test. */
export class PlaywrightPage extends Context.Service<PlaywrightPage, PageType>()('playwright/page') {}

export { VacuousPass, type RegisterOptions, type Feature, type Requirement } from '@krudo/core'

const fixturesLayer = ({ browser, context, page }: { browser: BrowserType; context: BrowserContext; page: PageType }) =>
  Layer.mergeAll(
    Layer.succeed(PlaywrightBrowser, browser),
    Layer.succeed(PlaywrightContext, context),
    Layer.succeed(PlaywrightPage, page)
  )

const evidenceDir = process.env.KRUDO_EVIDENCE

// Evidence is best effort: a test must never fail because a record could not be written.
const record = (t: Test, status: Evidence['status'], error?: string | undefined): void => {
  if (evidenceDir === undefined) return
  try {
    appendFileSync(join(evidenceDir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, status, error)) + '\n')
  } catch {
    // Ignored: a test must not fail because evidence could not be written.
  }
}

/**
 * Registers a feature's requirements as Playwright tests, nested inside
 * `describe` blocks that reflect the hierarchy (system › domain › feature).
 * When `KRUDO_EVIDENCE` names a directory, each test appends one line of
 * evidence to it.
 *
 * All requirements must share the same parent feature.
 *
 * @example
 * register(Checkout, [canPay, expiredCard], { executors: layer })
 */
export const register = (
  feature: Feature,
  requirements: ReadonlyArray<Requirement>,
  options: RegisterOptions
): void => {
  const domainName = feature.parent?.name
  const systemName = feature.parent?.parent?.name

  const registerAll = () => {
    describe(feature.name, () => {
      for (const req of requirements) {
        for (const t of plan(req, options)) {
          if (t.todo !== undefined) {
            // Emit a fixme test (skipped, shown in output) and record todo evidence.
            // test.fixme(title, body) declares the test as fixme without running it.
            const todoReason = t.todo
            test.fixme(`${t.name} [todo: ${todoReason}]`, async () => {})
            if (evidenceDir !== undefined) {
              try {
                appendFileSync(join(evidenceDir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, 'todo')) + '\n')
              } catch {
                /* best effort */
              }
            }
          } else if (t.skip !== undefined) {
            // Emit a skipped test with the permanent reason and record skipped evidence.
            // test.skip() with a body emits a skipped test entry in Playwright output.
            const skipReason = t.skip
            test.skip(`${t.name} [skipped: ${skipReason}]`, async () => {})
            if (evidenceDir !== undefined) {
              try {
                appendFileSync(join(evidenceDir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, 'skipped')) + '\n')
              } catch {
                /* best effort */
              }
            }
          } else {
            test(t.name, async ({ browser, context, page }) => {
              let status: Evidence['status'] = 'failed'
              let errorMsg: string | undefined
              try {
                const effect = t.effect.pipe(Effect.provide(fixturesLayer({ browser, context, page })))
                // The context is erased, so it is named as a Scope for `scoped` to settle to none before running.
                // The timeout sits below the runner's per-test kill: a hung act
                // must settle and be recorded, not be interrupted with nothing
                // written.
                await Effect.runPromise(
                  Effect.scoped(effect as Effect.Effect<void, any, Scope.Scope>).pipe(Effect.timeout('90 seconds'))
                )
                status = 'passed'
              } catch (e) {
                // Keep the failure's message so the Healer can read it.
                errorMsg = e instanceof Error ? e.message : String(e)
              } finally {
                record(t, status, errorMsg)
              }
            })
          }
        }
      }
    })
  }

  if (systemName !== undefined && domainName !== undefined) {
    describe(systemName, () => describe(domainName, registerAll))
  } else if (domainName !== undefined) {
    describe(domainName, registerAll)
  } else {
    registerAll()
  }
}
