import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { readClaimSource } from './source.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The DOM snapshot returned by the discovery subprocess. */
export interface DiscoveryReport {
  /** The final URL after navigation. */
  readonly url: string
  /** Every `data-testid` attribute value found on the page. */
  readonly selectors: ReadonlyArray<string>
  /** Visible button and link text. */
  readonly roles: ReadonlyArray<string>
  /** Visible heading and label text. */
  readonly text: ReadonlyArray<string>
  /** Set when navigation failed or the subprocess errored. */
  readonly error?: string
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** True when the workspace uses pnpm. */
const usesPnpm = (root: string): boolean => {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return true
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { packageManager?: unknown }
    return typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm')
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Public API: inferRoutes
// ---------------------------------------------------------------------------

/**
 * Derives candidate URL paths to visit during discovery for a given claim.
 *
 * Uses three evidence sources in priority order:
 * 1. page.goto() calls extracted from the claim's act source text
 * 2. Given names (cart → /cart, shopper/viewable → /, product → /products/discovery-probe)
 * 3. Requirement name keyword scan (login/sign-in → /login, cart → /cart, product → /products/discovery-probe)
 *
 * Always includes '/' as a fallback. Deduplicates the result.
 * Returns bare paths (e.g. '/cart'), not full URLs.
 */
export const inferRoutes = (opts: {
  claimCode: string
  requirementName: string
  givenNames: ReadonlyArray<string>
  actSource: string
}): ReadonlyArray<string> => {
  const paths: Array<string> = []

  // --- Evidence source 1: page.goto() calls in actSource ---
  const gotoPattern = /page\.goto\(\s*['`]([^'`]+)['`]/g
  let match: RegExpExecArray | null
  while ((match = gotoPattern.exec(opts.actSource)) !== null) {
    const raw = match[1]!
    // Strip the ${web.origin} or ${origin} prefix if present.
    const withoutOrigin = raw.replace(/^\$\{[^}]+\}/, '')
    // Substitute template expressions like ${product.slug} with 'discovery-probe'.
    const path = withoutOrigin.replace(/\$\{[^}]+\}/g, 'discovery-probe')
    if (path && !paths.includes(path)) paths.push(path)
  }

  // --- Evidence source 2: given names ---
  for (const given of opts.givenNames) {
    const g = given.toLowerCase()
    if (g.includes('cart')) {
      if (!paths.includes('/cart')) paths.push('/cart')
    } else if (g.includes('product') || g.includes('viewable')) {
      if (!paths.includes('/products/discovery-probe')) paths.push('/products/discovery-probe')
    } else if (
      g.includes('login') ||
      g.includes('signin') ||
      g.includes('sign-in') ||
      g.includes('signIn') ||
      g.includes('knownuser') ||
      g.includes('knownUser')
    ) {
      if (!paths.includes('/login')) paths.push('/login')
    } else if (g.includes('shopper')) {
      if (!paths.includes('/')) paths.push('/')
    }
  }

  // --- Evidence source 3: requirement name keywords ---
  const rn = opts.requirementName.toLowerCase()
  if (rn.includes('login') || rn.includes('sign in') || rn.includes('sign-in') || rn.includes('signing')) {
    if (!paths.includes('/login')) paths.push('/login')
  }
  if (rn.includes('cart')) {
    if (!paths.includes('/cart')) paths.push('/cart')
  }
  if (
    rn.includes('product') ||
    rn.includes('out of stock') ||
    rn.includes('added to cart') ||
    rn.includes('add to cart')
  ) {
    if (!paths.includes('/products/discovery-probe')) paths.push('/products/discovery-probe')
  }

  // Always include '/' as a fallback.
  if (!paths.includes('/')) paths.push('/')

  return paths
}

/**
 * Find the claim file for a given code inside `<pkgPath>/krudo/`.
 * Returns the absolute path, or undefined if not found.
 */
const findClaimFile = (claimCode: string, pkgPath: string): string | undefined => {
  const krudoDir = join(pkgPath, 'krudo')
  // Try the direct path first.
  const direct = join(krudoDir, `${claimCode}.ts`)
  if (existsSync(direct)) return direct
  // Scan for a file whose basename starts with the claim code.
  try {
    const entries = readdirSync(krudoDir)
    const match = entries.find((e) => e.startsWith(claimCode) && e.endsWith('.ts'))
    if (match) return join(krudoDir, match)
  } catch {
    // krudoDir may not exist yet.
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Discovery shim template
// ---------------------------------------------------------------------------

/**
 * Returns the TypeScript source for the discovery Playwright spec.
 * Written as a template so the whole shim lives in this file, as required.
 *
 * @param outputPath    Absolute path where the shim writes its JSON report.
 * @param paths         Bare URL paths to visit (e.g. ['/cart', '/']).
 * @param envRelPath    Relative path from the shim dir to `krudo/env.js` (may be empty string to skip).
 * @param webRelPath    Relative path from the shim dir to `krudo/executors/web.js` (may be empty string to skip).
 * @param claimRelPath  Relative path from the shim dir to the compiled claim `.js` file (may be empty string to skip).
 */
const discoveryShimSource = (
  outputPath: string,
  paths: ReadonlyArray<string>,
  envRelPath: string,
  webRelPath: string,
  claimRelPath: string
): string => {
  const pathsJson = JSON.stringify(paths)
  const outputJson = JSON.stringify(outputPath)
  const envRelJson = JSON.stringify(envRelPath)
  const webRelJson = JSON.stringify(webRelPath)
  const claimRelJson = JSON.stringify(claimRelPath)
  return `// AUTO-GENERATED by krudo discover — do not edit
import { test } from '@playwright/test'
import { writeFileSync } from 'node:fs'

const OUTPUT = process.env['KRUDO_DISCOVER_OUTPUT'] ?? ${outputJson}
const RAW_PATHS: string[] = process.env['KRUDO_DISCOVER_PATHS']
  ? process.env['KRUDO_DISCOVER_PATHS'].split(',').filter(Boolean)
  : ${pathsJson}
const ENV_REL_PATH: string = ${envRelJson}
const WEB_REL_PATH: string = ${webRelJson}
const CLAIM_REL_PATH: string = ${claimRelJson}

interface DiscoveryReport {
  url: string
  selectors: string[]
  roles: string[]
  text: string[]
  error?: string
}

test('krudo:discover', async ({ browser }) => {
  const report: DiscoveryReport = { url: '', selectors: [], roles: [], text: [] }

  // 1. Try to bootstrap the app layer stack to get a live origin.
  let origin = process.env['KRUDO_DISCOVER_ORIGIN'] ?? 'http://localhost:3000'
  let runtime: { runPromise: <A>(e: unknown) => Promise<A>; dispose: () => Promise<void> } | undefined
  let fullLayer: unknown

  if (ENV_REL_PATH && WEB_REL_PATH) {
    try {
      const { Effect, Layer, ManagedRuntime } = await import('effect')
      const { PlaywrightBrowser } = await import('@krudo/playwright')
      const { webEnv } = await import(ENV_REL_PATH)
      const { Web } = await import(WEB_REL_PATH)

      const browserLayer = Layer.succeed(PlaywrightBrowser, browser)
      fullLayer = (webEnv as ReturnType<typeof Layer.effect<typeof Web, never, never>>).pipe(
        Layer.provide(browserLayer as any)
      ) as any

      runtime = ManagedRuntime.make(fullLayer as any)
      origin = await (runtime as any).runPromise(
        Effect.flatMap(Web, (w: { origin: string }) => Effect.succeed(w.origin))
      )
    } catch (e: unknown) {
      // Fallback: app stack import failed, proceed with the env-var origin.
      report.error = 'App stack start failed (using fallback origin): ' + (e instanceof Error ? e.message : String(e))
    }
  }

  // 2. If a claim file is available, run its givens to seed state and obtain a signed-in page.
  // This allows navigating as an authenticated user to see pages that require auth or seeded data.
  let signedInPage: import('@playwright/test').Page | undefined
  let signedInCtx: import('@playwright/test').BrowserContext | undefined

  if (CLAIM_REL_PATH && runtime !== undefined) {
    try {
      const { Effect } = await import('effect')
      const { givensLayer } = await import('@krudo/core')

      // Import the claim module and find the first exported Requirement.
      const claimModule = await import(CLAIM_REL_PATH) as Record<string, unknown>
      const req = Object.values(claimModule).find(
        (v) => v != null && typeof v === 'object' && 'givens' in v && 'registrations' in v
      ) as { givens: Array<{ effect: unknown }>; registrations: unknown[] } | undefined

      if (req && req.givens.length > 0) {
        // Run all givens through the MAIN runtime so seeded data lands in the same DB
        // schema as the app server. Using a separate runtime would create a fresh DbLive
        // with a different schema, making the seeded rows invisible to the running app.
        const givenValues: Record<string, unknown> = await (runtime as any).runPromise(
          Effect.gen(function* () {
            const vals: Record<string, unknown> = {}
            for (const g of req.givens) {
              // Each given is a Context.Key — yielding it retrieves its value from the layer.
              const val = yield* (g as any)
              Object.assign(vals, val)
            }
            return vals
          }).pipe(Effect.provide(givensLayer(req as any) as any))
        )

        // If the given values include a user, create a session and navigate as that user.
        const user = (givenValues as { user?: { id: string; name: string } }).user
        const product = (givenValues as { product?: { id: string } }).product
        if (user && 'name' in user) {
          const sessionRes = await fetch(origin + '/session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: user.name })
          })
          if (sessionRes.ok) {
            const setCookie = sessionRes.headers.get('set-cookie') ?? ''
            const cookieMatch = setCookie.match(/([^=;]+)=([^;]+)/)
            if (cookieMatch) {
              const cookieName = cookieMatch[1]!
              const cookieValue = cookieMatch[2]!

              // If a product was seeded, add it to the user's cart so the cart page
              // shows items (and therefore any item-scoped selectors like remove buttons).
              if (product && 'id' in product) {
                await fetch(origin + '/cart/items', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    cookie: \`\${cookieName}=\${cookieValue}\`
                  },
                  body: JSON.stringify({ productId: product.id, quantity: 1 })
                })
              }

              signedInCtx = await browser.newContext({
                storageState: {
                  cookies: [{ name: cookieName, value: cookieValue, domain: '127.0.0.1', path: '/' }],
                  origins: []
                }
              })
              signedInPage = await signedInCtx.newPage()
            }
          }
        }
      }
    } catch (e: unknown) {
      // Seeding failed — proceed with anonymous navigation.
      report.error = (report.error ? report.error + '; ' : '') + 'Seeding failed: ' + (e instanceof Error ? e.message : String(e))
    }
  }

  // 3. Navigate each candidate path and collect DOM facts.
  for (const path of RAW_PATHS) {
    const url = origin + path
    // Use the signed-in page if available, otherwise create an anonymous context.
    const anonCtx = signedInPage === undefined ? await browser.newContext() : undefined
    const page = signedInPage ?? await anonCtx!.newPage()
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' })
      report.url = page.url()

      // Collect data-testid attribute values.
      const testIdEls = await page.locator('[data-testid]').all()
      for (const el of testIdEls) {
        const val = await el.getAttribute('data-testid')
        if (val && !report.selectors.includes(val)) report.selectors.push(val)
      }

      // Collect visible button text.
      const buttonTexts = await page.locator('button:visible').allTextContents()
      for (const t of buttonTexts) {
        const trimmed = t.trim()
        if (trimmed && !report.roles.includes(trimmed)) report.roles.push(trimmed)
      }

      // Collect visible link text.
      const linkTexts = await page.locator('a:visible').allTextContents()
      for (const t of linkTexts) {
        const trimmed = t.trim()
        if (trimmed && !report.roles.includes(trimmed)) report.roles.push(trimmed)
      }

      // Collect heading text.
      const headingTexts = await page.locator('h1,h2,h3').allTextContents()
      for (const t of headingTexts) {
        const trimmed = t.trim()
        if (trimmed && !report.text.includes(trimmed)) report.text.push(trimmed)
      }
    } catch (e: unknown) {
      report.error = e instanceof Error ? e.message : String(e)
    } finally {
      // Only close the anonymous context — the signed-in context is closed below.
      if (anonCtx !== undefined) await anonCtx.close()
    }
  }

  writeFileSync(OUTPUT, JSON.stringify(report, null, 2), 'utf8')

  // 4. Tear down the signed-in context if we created one.
  if (signedInCtx !== undefined) {
    try {
      await signedInCtx.close()
    } catch {
      // Best-effort teardown.
    }
  }

  // 5. Tear down the app stack if we started it.
  if (runtime !== undefined) {
    try {
      await runtime.dispose()
    } catch {
      // Best-effort teardown.
    }
  }
})
`
}

/** Returns the Playwright config source for the discovery run. */
const discoveryConfigSource = (shimDir: string): string =>
  `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: ${JSON.stringify(shimDir)},
  testMatch: 'krudo-discovery.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  timeout: 30_000,
  use: { headless: true, actionTimeout: 3_000 }
})
`

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Runs a Playwright discovery shim against a live application and returns
 * a {@link DiscoveryReport} describing the DOM of the claim's page(s).
 *
 * The shim will attempt to start the project's own layer stack (`webEnv`
 * from `krudo/env.js`) to get a live origin. If that import fails it falls
 * back to `KRUDO_DISCOVER_ORIGIN` (default `http://localhost:3000`).
 *
 * @param claimCode  The claim's stable code, e.g. `CART-R.001`.
 * @param pkgPath    Absolute path to the package directory (the krudo root for the example).
 * @param wsRoot     Absolute path to the workspace/repository root (used to detect pnpm).
 */
export const discover = async (claimCode: string, pkgPath: string, wsRoot: string): Promise<DiscoveryReport> => {
  const empty: DiscoveryReport = { url: '', selectors: [], roles: [], text: [] }

  // 1. Locate the claim file.
  const claimFile = findClaimFile(claimCode, pkgPath)

  // 2. Parse the claim source to extract executor tags and route evidence.
  let requirementName = ''
  let givenNames: ReadonlyArray<string> = []
  let actSource = ''

  if (claimFile !== undefined) {
    try {
      const claimText = readFileSync(claimFile, 'utf8')
      const parsed = readClaimSource(claimFile, claimText)
      if ('claims' in parsed && parsed.claims.length > 0) {
        const first = parsed.claims[0]!
        requirementName = first.name
        givenNames = first.givens.filter((g): g is string => g !== null)
        // Find the first browser executor (one whose act contains 'page.' calls).
        const browserExecutor = first.executors.find((e) => e.act.includes('page.'))
        actSource = browserExecutor?.act ?? ''
      }
    } catch {
      // Non-fatal: continue with URL inference even if parsing fails.
    }
  }

  // 3. Derive candidate paths using the three evidence sources.
  const paths = inferRoutes({ claimCode, requirementName, givenNames, actSource })

  // 4. Write temp files to <pkgPath>/.krudo/
  const shimDir = join(pkgPath, '.krudo')
  const shimFile = join(shimDir, 'krudo-discovery.spec.ts')
  const configFile = join(shimDir, 'playwright-discovery.config.ts')
  const outputFile = join(shimDir, 'discovery-result.json')

  // Compute relative paths from shimDir to the project's layer stack files.
  // Use forward slashes so the import works on all platforms.
  const envAbsPath = join(pkgPath, 'krudo', 'env.js')
  const webAbsPath = join(pkgPath, 'krudo', 'executors', 'web.js')
  const envRelPath = existsSync(envAbsPath.replace(/\.js$/, '.ts'))
    ? relative(shimDir, envAbsPath).replace(/\\/g, '/')
    : ''
  const webRelPath = existsSync(webAbsPath.replace(/\.js$/, '.ts'))
    ? relative(shimDir, webAbsPath).replace(/\\/g, '/')
    : ''

  try {
    mkdirSync(shimDir, { recursive: true })
    const claimRelPath =
      claimFile !== undefined ? relative(shimDir, claimFile.replace(/\.ts$/, '.js')).replace(/\\/g, '/') : ''
    writeFileSync(shimFile, discoveryShimSource(outputFile, paths, envRelPath, webRelPath, claimRelPath), 'utf8')
    writeFileSync(configFile, discoveryConfigSource(shimDir), 'utf8')

    // 5. Spawn Playwright — same pattern as runner.ts.
    const command: ReadonlyArray<string> = usesPnpm(wsRoot)
      ? ['pnpm', 'playwright', 'test', '--config', configFile]
      : ['npx', 'playwright', 'test', '--config', configFile]

    await new Promise<void>((resolve) => {
      const child = spawn(command[0]!, command.slice(1) as string[], {
        cwd: pkgPath,
        env: {
          ...process.env,
          KRUDO_DISCOVER_OUTPUT: outputFile,
          KRUDO_DISCOVER_PATHS: paths.join(',')
        },
        timeout: 60_000
      })

      // Stream child output to process.stderr so the caller sees progress.
      child.stdout.on('data', (chunk: Buffer) => process.stderr.write(chunk))
      child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))

      child.on('error', (error) => {
        process.stderr.write(`krudo discover: could not start playwright: ${error.message}\n`)
        resolve()
      })

      child.on('close', () => {
        resolve()
      })
    })

    // 6. Read the result file.
    if (!existsSync(outputFile)) {
      return { ...empty, error: 'discovery subprocess produced no output' }
    }

    const raw = readFileSync(outputFile, 'utf8')
    const report = JSON.parse(raw) as DiscoveryReport
    return report
  } catch (e: unknown) {
    return { ...empty, error: e instanceof Error ? e.message : String(e) }
  } finally {
    // 7. Clean up temp files (best-effort).
    try {
      rmSync(shimFile, { force: true })
      rmSync(configFile, { force: true })
      rmSync(outputFile, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
  }
}
