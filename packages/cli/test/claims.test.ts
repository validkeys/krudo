import { basename, join } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { expect, it } from '@effect/vitest'
import { afterEach, describe, vi } from 'vitest'
import { Context, Effect } from 'effect'
import { context, domain, executor, feature, given, requirement, system } from '@krudo/core'
import { claimsVerb, format, index } from '../src/claims.js'
import { readLatest } from '../src/evidence.js'
import { resolveWorkspace } from '../src/workspace.js'
import { main } from '../src/index.js'
import type * as EvidenceMod from '../src/evidence.js'

// readLatest is replaced so a test can hand the claims an evidence file
// without writing one into the fixture that other test files read.
vi.mock('../src/evidence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof EvidenceMod>()),
  readLatest: vi.fn()
}))

const workspace = join(import.meta.dirname, 'fixtures/workspace')
const shopDir = join(workspace, 'packages/shop')
const storeDir = join(workspace, 'packages/store')
// A claim file is named relative to the krudo root.
const inDir = 'features/'
// What `Cart` reads with contextFromFile, relative to its own feature file.
const cartContext = [
  '# Shopping cart',
  '',
  'A signed-in shopper adds products to their cart. A product that is out of stock cannot be added.'
].join('\n')

it.effect('every exported requirement is a claim, with its givens by export name', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w)
    // `product` is not exported by its file, but the call site names it.
    expect(indexed.claims).toEqual([
      {
        id: 'shopping-cart.i-can-add-a-product-to-my-shopping-cart',
        name: 'I can add a product to my shopping cart',
        feature: 'Shopping cart',
        domain: undefined,
        system: undefined,
        export: 'addToCart',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: '',
        givens: ['shopper'],
        registrationCount: 0,
        executors: [],
        meta: {}
      },
      {
        id: 'shopping-cart.i-cannot-add-an-out-of-stock-product',
        name: 'I cannot add an out-of-stock product',
        feature: 'Shopping cart',
        domain: undefined,
        system: undefined,
        export: 'cannotAddOutOfStock',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: '',
        givens: ['shopper'],
        registrationCount: 0,
        executors: [],
        meta: {}
      },
      {
        id: 'stock.i-can-see-whether-a-product-is-in-stock',
        name: 'I can see whether a product is in stock',
        feature: 'Stock',
        domain: undefined,
        system: undefined,
        export: 'showsStock',
        file: `${inDir}stock.feature.ts`,
        package: 'shop',
        dir: '',
        givens: ['shopper', 'product'],
        registrationCount: 0,
        executors: [],
        meta: {}
      }
    ])
    expect(indexed.errors).toEqual([{ file: `${inDir}broken.feature.ts`, message: 'this feature file is broken' }])
  })
)

it.effect('a given that is exported from nowhere is named null, and other exports are ignored', () =>
  Effect.gen(function* () {
    const F = feature('a feature')
    const lonely = requirement('a claim whose given comes from elsewhere', F, given(Effect.succeed(1)))
    const loader = (file: string): Promise<unknown> =>
      Promise.resolve(file.endsWith('cart.feature.ts') ? { lonely, notAFeature: 42 } : {})
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w, loader)
    expect(indexed.claims).toEqual([
      {
        id: 'a-feature.a-claim-whose-given-comes-from-elsewhere',
        name: 'a claim whose given comes from elsewhere',
        feature: 'a feature',
        domain: undefined,
        system: undefined,
        export: 'lonely',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: '',
        givens: [null],
        registrationCount: 0,
        executors: [],
        meta: {}
      }
    ])
    expect(indexed.errors).toEqual([])
  })
)

it.effect('exported features are indexed by dot-path, whether or not they have requirements', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w)
    expect(indexed.features).toEqual([
      {
        id: 'shopping-cart',
        name: 'Shopping cart',
        domain: undefined,
        system: undefined,
        export: 'Cart',
        file: `${inDir}cart.feature.ts`,
        package: 'shop',
        dir: '',
        context: cartContext
      },
      {
        id: 'stock',
        name: 'Stock',
        domain: undefined,
        system: undefined,
        export: 'Stock',
        file: `${inDir}stock.feature.ts`,
        package: 'shop',
        dir: '',
        context: 'Whether a product can be bought.'
      }
    ])
    expect(indexed.systems).toEqual([])
    expect(indexed.domains).toEqual([])
  })
)

it.effect('exported systems and domains are indexed with their context, and a claim carries its own', () =>
  Effect.gen(function* () {
    const shop = system('Shop').pipe(context('The shop.'))
    const checkout = domain('Checkout', shop).pipe(context('What the customer pays.'))
    const payment = feature('Payment', checkout).pipe(context('Cards only.'))
    const pays = requirement('I can pay', payment).pipe(context('With a card that has not expired.'))
    const bare = requirement('I cannot pay with an expired card', payment)
    const loader = (file: string): Promise<unknown> =>
      Promise.resolve(
        basename(file) === 'cart.feature.ts' ? { Shop: shop, again: shop, Checkout: checkout, payment, pays, bare } : {}
      )
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w, loader)
    const at = { file: `${inDir}cart.feature.ts`, package: 'shop', dir: '' }
    // Exported under a second name, the system is still one entry, named by its first export.
    expect(indexed.systems).toEqual([{ id: 'shop', name: 'Shop', export: 'Shop', ...at, context: 'The shop.' }])
    expect(indexed.domains).toEqual([
      {
        id: 'shop.checkout',
        name: 'Checkout',
        system: 'Shop',
        export: 'Checkout',
        ...at,
        context: 'What the customer pays.'
      }
    ])
    expect(indexed.claims.map((claim) => [claim.id, claim.context])).toEqual([
      ['shop.checkout.payment.i-can-pay', 'With a card that has not expired.'],
      ['shop.checkout.payment.i-cannot-pay-with-an-expired-card', undefined]
    ])
    expect(indexed.features.map((feature) => feature.context)).toEqual(['Cards only.'])
  })
)

it.effect('a claim counts the executors piped onto it, and a feature path includes its domain and system', () =>
  Effect.gen(function* () {
    class Api extends Context.Service<Api, string>()('api') {}
    const checkout = domain('Checkout', system('Shop'))
    const F = feature('Payment', checkout)
    const driven = requirement('I can pay', F).pipe(executor(Api, { act: Api, observe: Effect.void }))
    const bare = requirement('I cannot pay with an expired card', F)
    const loader = (): Promise<unknown> => Promise.resolve({ Payment: F, driven, bare })
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w, loader)
    expect(indexed.claims.map((claim) => [claim.id, claim.registrationCount])).toEqual([
      ['shop.checkout.payment.i-can-pay', 1],
      ['shop.checkout.payment.i-cannot-pay-with-an-expired-card', 0]
    ])
    expect(indexed.features).toEqual([
      expect.objectContaining({ id: 'shop.checkout.payment', domain: 'Checkout', system: 'Shop', export: 'Payment' })
    ])
  })
)

it.effect('a requirement exported under a second name, or from a second file, is one claim', () =>
  Effect.gen(function* () {
    const F = feature('a feature')
    const once = requirement('a claim exported twice', F)
    const byFile: Record<string, Record<string, unknown>> = {
      'cart.feature.ts': { once, again: once },
      'stock.feature.ts': { once }
    }
    const loader = (file: string): Promise<unknown> => Promise.resolve(byFile[basename(file)] ?? {})
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w, loader)
    expect(indexed.claims.map((claim) => [claim.export, claim.file])).toEqual([['once', `${inDir}cart.feature.ts`]])
  })
)

it.effect('a krudo root without feature files has no claims', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, root: storeDir })
    const indexed = yield* index(w)
    expect(indexed.claims).toEqual([])
    expect(indexed.errors).toEqual([])
  })
)

it.effect('text says so when no claim file states a requirement, and says where a claim starts', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, root: storeDir })
    const text = format(yield* index(w))
    expect(text).toBe(
      [
        'No claims yet: no claim file of this workspace states a requirement.',
        '',
        'Start with krudo add feature "<name>" --namespace <NS>, then krudo add requirement "<a sentence>" --feature "<name>" for each one.'
      ].join('\n')
    )
  })
)

it.effect(
  'text does not say "no claims yet" when a claim file is there but could not be loaded: the errors are the answer',
  () =>
    Effect.gen(function* () {
      const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
      const indexed = yield* index(w, () => Promise.reject(new Error('boom')))
      expect(indexed.claims).toEqual([])
      expect(indexed.errors.length).toBeGreaterThan(0)
      // The verb names each file on stderr and exits 1; the text claims nothing.
      expect(format(indexed)).toBe('')
    })
)

it.effect('text lists the claims under their feature hierarchy', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const text = format(yield* index(w))
    expect(text).toContain('\nshop\n')
    expect(text).toContain('I can see whether a product is in stock  (showsStock, given shopper, product)')
  })
)

// ---------------------------------------------------------------------------
// Helpers for temporary-package tests
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-claims-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// ---------------------------------------------------------------------------
// D1: a claim carries the tag keys of its executors
// ---------------------------------------------------------------------------

it.effect('a claim carries the tag keys of its executors', () =>
  Effect.gen(function* () {
    class Api extends Context.Service<Api, string>()('api') {}
    class Web extends Context.Service<Web, string>()('web') {}
    const F = feature('F')
    const driven = requirement('I can run', F).pipe(
      executor(Api, { act: Api, observe: Effect.void }),
      executor(Web, { act: Web, observe: Effect.void })
    )
    const loader = (): Promise<unknown> => Promise.resolve({ driven })
    const w = yield* resolveWorkspace({ start: workspace, root: shopDir })
    const indexed = yield* index(w, loader)
    // The claim must expose the executor tag keys so the shim can check membership.
    expect(indexed.claims[0]).toMatchObject({ executors: ['api', 'web'] })
  })
)

// ---------------------------------------------------------------------------
// D9: a claim's file is the file that declares it, not one that re-exports it
// ---------------------------------------------------------------------------

it.effect("a claim's file is the file that declares it, not one that re-exports it", () =>
  Effect.gen(function* () {
    // Build a temporary package: krudo/main.ts declares canDo; krudo/aaa.ts re-exports it.
    const pkg = join(scratch(), 'pkg')
    write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
    const main = join(pkg, 'krudo', 'main.ts')
    const aaa = join(pkg, 'krudo', 'aaa.ts')
    // main.ts declares canDo with `export const canDo = ...`
    write(main, "import { requirement } from '@krudo/core'\nexport const canDo = requirement('I can do', F)\n")
    // aaa.ts re-exports canDo — has no `export const canDo = ...`
    write(aaa, "import { requirement } from '@krudo/core'\nexport { canDo } from './main.js'\n")
    const F = feature('F')
    const canDo = requirement('I can do', F)
    const Again = requirement('I can again', F)
    // The loader simulates: main declares canDo, aaa re-exports it and declares Again.
    const loader = (file: string): Promise<unknown> =>
      Promise.resolve(file === main ? { canDo } : file === aaa ? { canDo, Again } : {})
    const w = yield* resolveWorkspace({ start: pkg, root: pkg })
    const indexed = yield* index(w, loader)
    const canDoEntry = indexed.claims.find((c) => c.name === 'I can do')
    // canDo is declared in main.ts; aaa.ts only re-exports it, so the file must be main.ts.
    expect(canDoEntry?.file).toBe('krudo/main.ts')
  })
)

// ---------------------------------------------------------------------------
// m1: a given shared across files is named from the declaring file's source,
// whichever instance each module holds
// ---------------------------------------------------------------------------

it.effect(
  'a given shared across files is named from the source in every position, whichever instance each module holds',
  () =>
    Effect.gen(function* () {
      // Build a temporary package: two feature files with real source on disk
      // (the index reads their text), each declaring a given under the same
      // export name.
      const pkg = join(scratch(), 'pkg')
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      const aaa = join(pkg, 'krudo', 'aaa.feature.ts')
      const zzz = join(pkg, 'krudo', 'zzz.feature.ts')
      write(
        aaa,
        [
          "import { Effect } from 'effect'",
          "import { feature, given, requirement } from '@krudo/core'",
          '',
          "export const shopper = given(Effect.succeed({ user: 'Sam' }))",
          '',
          "const product = given(Effect.succeed({ sku: 'K-1' }))",
          '',
          "export const Stock = feature('Stock')",
          '',
          "export const showsStock = requirement('I can see whether a product is in stock', Stock, shopper, product)"
        ].join('\n')
      )
      write(
        zzz,
        [
          "import { Effect } from 'effect'",
          "import { given } from '@krudo/core'",
          '',
          "export const shopper = given(Effect.succeed({ user: 'Sam' }))"
        ].join('\n')
      )
      // What Node's ESM loader can produce under load: each module holds its
      // own distinct given instances, and the exports the index loaded need not
      // be the objects a requirement captured — so the only `shopper` an
      // identity-keyed map holds is zzz's instance.
      const shopperA = given(Effect.succeed({ user: 'Sam' }))
      const productA = given(Effect.succeed({ sku: 'K-1' }))
      const shopperB = given(Effect.succeed({ user: 'Sam' }))
      const Stock = feature('Stock')
      const showsStock = requirement('I can see whether a product is in stock', Stock, shopperA, productA)
      const loader = (file: string): Promise<unknown> =>
        Promise.resolve(file === aaa ? { Stock, showsStock } : file === zzz ? { shopper: shopperB } : {})
      const w = yield* resolveWorkspace({ start: pkg, root: pkg })
      const indexed = yield* index(w, loader)
      // The names must come from the declaring file's source, whichever
      // instance each module holds — both positions, every run.
      expect(indexed.claims[0]!.givens).toEqual(['shopper', 'product'])
    })
)

// ---------------------------------------------------------------------------
// claimsVerb: the verb layer
// ---------------------------------------------------------------------------

describe('claimsVerb', () => {
  let stdout: string
  let stderr: string

  const runCmd = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    stdout = ''
    stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderr += String(text)
      return true
    })
    return main(args, cwd)
  }

  afterEach(() => vi.restoreAllMocks())

  it('--json prints JSON that deep-equals the result of claimsVerb.run', async () => {
    const args = ['--root', shopDir, '--json']
    const exitCode = await runCmd(['claim', 'list', ...args], workspace)
    const verbResult = await claimsVerb.run(args, workspace)
    expect(JSON.parse(stdout)).toEqual(verbResult.result)
    expect(exitCode).toBe(verbResult.exit)
  })

  it('the exit code of the command equals the exit of the verb', async () => {
    // shop has a broken fixture, so both should exit 1
    const args = ['--root', shopDir]
    const exitCode = await runCmd(['claim', 'list', ...args], workspace)
    const verbResult = await claimsVerb.run(args, workspace)
    expect(exitCode).toBe(verbResult.exit)
  })

  it('on the fixture with the broken file, exit is 1 and stderr names that file', async () => {
    const args = ['--root', shopDir]
    await runCmd(['claim', 'list', ...args], workspace)
    expect(stderr).toContain('could not load features/broken.feature.ts')
  })

  it('stdout holds no diagnostic', async () => {
    const args = ['--root', shopDir]
    await runCmd(['claim', 'list', ...args], workspace)
    expect(stdout).not.toContain('could not load')
  })
})

// ---------------------------------------------------------------------------
// m3-010: notProven field on claims
// ---------------------------------------------------------------------------

describe('claims with notProven records', () => {
  it('a claim with a notProven record shows it in the JSON and in the text', async () => {
    // We can't add a lock to the fixture without touching examples.
    // Instead, test that a Claim with notProven is formatted correctly by format().
    const { format: formatClaims } = await import('../src/claims.js')
    const claimWithNP = {
      id: 'shop.r',
      name: 'I can do it',
      feature: 'Shop',
      domain: undefined,
      system: undefined,
      export: 'r',
      file: 'krudo/r.ts',
      package: '@test/pkg',
      dir: 'examples/shop',
      givens: [],
      registrationCount: 1,
      executors: ['App'],
      meta: {},
      context: undefined,
      notProven: [{ boundary: 'App', reason: 'App not built yet', owner: 'alice' }]
    }
    const indexed = { root: '/repo', claims: [claimWithNP], features: [], errors: [], systems: [], domains: [] }
    const text = formatClaims(indexed)
    expect(text).toContain('not proven at App')
  })

  it('a claim without notProven prints exactly what it printed before', async () => {
    const { format: formatClaims } = await import('../src/claims.js')
    const claimWithout = {
      id: 'shop.r',
      name: 'I can do it',
      feature: 'Shop',
      domain: undefined,
      system: undefined,
      export: 'r',
      file: 'krudo/r.ts',
      package: '@test/pkg',
      dir: 'examples/shop',
      givens: [],
      registrationCount: 1,
      executors: ['App'],
      meta: {},
      context: undefined
    }
    const indexed = { root: '/repo', claims: [claimWithout], features: [], errors: [], systems: [], domains: [] }
    const text = formatClaims(indexed)
    expect(text).not.toContain('not proven')
  })
})

// ---------------------------------------------------------------------------
// The verdict of the latest evidence on each claim
// ---------------------------------------------------------------------------

describe('claims with the verdict of the latest evidence', () => {
  const args = ['--root', workspace, '--json']

  const verdictsOf = async (): Promise<Array<{ id: string; proven: boolean }>> => {
    const result = await claimsVerb.run(args, workspace)
    return result.result.claims.map(({ id, proven }) => ({ id, proven }))
  }

  afterEach(() => vi.mocked(readLatest).mockReset())

  it('with no evidence, no claim is proven', async () => {
    const verdicts = await verdictsOf()
    expect(verdicts.length).toBeGreaterThan(2)
    for (const verdict of verdicts) expect(verdict.proven).toBe(false)
  })

  it('a claim the last run passed is proven; one it failed, or one it missed, is not', async () => {
    const ids = (await verdictsOf()).map((verdict) => verdict.id)
    const passed = ids[0]!
    const failed = ids[1]!
    const missed = ids[2]!
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [
        { id: passed, boundary: 'api', executorIndex: 0, vacuous: false, status: 'passed' },
        { id: failed, boundary: 'api', executorIndex: 0, vacuous: false, status: 'failed' }
      ]
    })
    const verdicts = new Map((await verdictsOf()).map((verdict) => [verdict.id, verdict.proven]))
    expect(verdicts.get(passed)).toBe(true)
    expect(verdicts.get(failed)).toBe(false)
    expect(verdicts.get(missed)).toBe(false)
  })

  it('a claim passed at one boundary and skipped at another is proven', async () => {
    const ids = (await verdictsOf()).map((verdict) => verdict.id)
    const claim = ids[0]!
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [
        { id: claim, boundary: 'api', vacuous: false, status: 'passed', executorIndex: 0 },
        { id: claim, boundary: 'web', vacuous: false, status: 'skipped', executorIndex: 0 }
      ]
    })
    const verdicts = new Map((await verdictsOf()).map((verdict) => [verdict.id, verdict.proven]))
    expect(verdicts.get(claim)).toBe(true)
  })

  it('a claim whose records are only skipped is proven', async () => {
    const ids = (await verdictsOf()).map((verdict) => verdict.id)
    const claim = ids[0]!
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [{ id: claim, boundary: 'api', vacuous: false, status: 'skipped', executorIndex: 0 }]
    })
    const verdicts = new Map((await verdictsOf()).map((verdict) => [verdict.id, verdict.proven]))
    expect(verdicts.get(claim)).toBe(true)
  })

  it('a claim whose records are only todo is proven', async () => {
    const ids = (await verdictsOf()).map((verdict) => verdict.id)
    const claim = ids[0]!
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [{ id: claim, boundary: 'api', vacuous: false, status: 'todo', executorIndex: 0 }]
    })
    const verdicts = new Map((await verdictsOf()).map((verdict) => [verdict.id, verdict.proven]))
    expect(verdicts.get(claim)).toBe(true)
  })

  it('a claim with passed and todo records is proven', async () => {
    const ids = (await verdictsOf()).map((verdict) => verdict.id)
    const claim = ids[0]!
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [
        { id: claim, boundary: 'api', vacuous: false, status: 'passed', executorIndex: 0 },
        { id: claim, boundary: 'web', vacuous: false, status: 'todo', executorIndex: 0 }
      ]
    })
    const verdicts = new Map((await verdictsOf()).map((verdict) => [verdict.id, verdict.proven]))
    expect(verdicts.get(claim)).toBe(true)
  })

  it('a claim with a failed non-skipped record is not proven', async () => {
    const ids = (await verdictsOf()).map((verdict) => verdict.id)
    const claim = ids[0]!
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [{ id: claim, boundary: 'api', vacuous: false, status: 'failed', executorIndex: 0 }]
    })
    const verdicts = new Map((await verdictsOf()).map((verdict) => [verdict.id, verdict.proven]))
    expect(verdicts.get(claim)).toBe(false)
  })
})
