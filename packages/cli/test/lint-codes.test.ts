import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { afterEach, describe } from 'vitest'
import { Context, Effect } from 'effect'
import { executor, feature, type Meta, meta, requirement, slug } from '@krudo/core'
import { type Claim, type FeatureExport, index, type Index, type Loader } from '../src/claims.js'
import { assess, type Report } from '../src/lint.js'
import { resolveWorkspace } from '../src/workspace.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-lint-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const own = 'packages/shop/krudo/'

const featureRow = (file: string): FeatureExport => ({
  id: 'shopping-cart',
  code: 'CART-F.shopping-cart',
  name: 'Shopping cart',
  domain: undefined,
  system: undefined,
  export: 'Cart',
  file,
  package: 'shop',
  dir: 'packages/shop',
  context: 'What the cart is for.'
})

const claimRow = (
  name: string,
  code: string,
  file: string,
  outcome: 'fulfilled' | 'constrained' = 'fulfilled'
): Claim => ({
  id: `shopping-cart.${slug(name)}`,
  code,
  name,
  feature: 'Shopping cart',
  domain: undefined,
  system: undefined,
  export: name,
  file,
  package: 'shop',
  dir: 'packages/shop',
  givens: [],
  registrationCount: 1,
  executors: [],
  meta: { outcome, code },
  context: undefined
})

const clean: Index = {
  root: '/repo',
  claims: [
    claimRow('I can add', 'CART-R.i-can-add', `${own}CART-R.i-can-add.ts`),
    claimRow('I cannot add', 'CART-R.i-cannot-add', `${own}CART-R.i-cannot-add.ts`, 'constrained')
  ],
  features: [featureRow(`${own}CART-F.shopping-cart.feature.ts`)],
  errors: [],
  systems: [],
  domains: []
}

const rules = (report: Report): ReadonlyArray<string> => report.results.map((result) => result.rule)

class Api extends Context.Service<Api, { readonly base: number }>()('api') {}

const perFile = (
  requirementFile: string,
  featureMeta: Pick<Meta, 'code' | 'namespace'> = { code: 'SHOP-F.search', namespace: 'SHOP' },
  code = 'SHOP-R.i-can-search'
) =>
  Effect.gen(function* () {
    const pkg = join(scratch(), 'pkg')
    write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
    write(join(pkg, 'krudo', 'SHOP-F.search.feature.ts'), '')
    // The requirement file must import `requirement` so claimFiles includes it.
    write(join(pkg, 'krudo', requirementFile), "import { requirement } from '@krudo/core'\n")
    write(join(pkg, 'krudo', 'index.ts'), '')
    const Search = feature('Search', featureMeta)
    const canSearch = requirement('I can search', Search).pipe(
      meta({ code, outcome: 'fulfilled' }),
      executor(Api, { act: Effect.map(Api, (api) => api.base), observe: Effect.void })
    )
    const modules = { Search, canSearch }
    const loader: Loader = (file) =>
      Promise.resolve(file.endsWith('index.ts') ? modules : file.endsWith('.feature.ts') ? { Search } : { canSearch })
    const workspace = yield* resolveWorkspace({ start: pkg, root: pkg })
    return assess(yield* index(workspace, loader))
  })

describe('M6: the filename rule in the two layouts', () => {
  it.effect('a workspace where every node is named after its code is clean', () =>
    Effect.sync(() => {
      expect(assess(clean)).toEqual({ results: [], warnings: 0, errors: 0 })
    })
  )

  it.effect('requirements that share their feature file are not asked to rename it', () =>
    Effect.sync(() => {
      const shared = 'packages/shop/features/cart.feature.ts'
      const report = assess({
        ...clean,
        claims: [
          claimRow('I can add', 'CART-R.i-can-add', shared),
          claimRow('I cannot add', 'CART-R.i-cannot-add', shared, 'constrained')
        ],
        features: [featureRow(shared)]
      })
      expect(rules(report)).not.toContain('filename-code-mismatch')
    })
  )

  it.effect('a per-file requirement named after its code is clean', () =>
    Effect.gen(function* () {
      expect(rules(yield* perFile('SHOP-R.i-can-search.ts'))).not.toContain('filename-code-mismatch')
    })
  )

  it.effect('a requirement file that is not named after its code is flagged, at that file', () =>
    Effect.gen(function* () {
      const report = yield* perFile('misnamed.ts')
      expect(report.results.filter((r) => r.rule === 'filename-code-mismatch').map((r) => [r.id, r.file])).toEqual([
        ['search.i-can-search', 'krudo/misnamed.ts']
      ])
    })
  )
})

describe('L (lint): the shape of a code', () => {
  const reportFor = (claim: Claim): Report => assess({ ...clean, claims: [claim, clean.claims[1]!] })

  it.effect('a code that is not <NAMESPACE>-<F|R>.<slug> is reported', () =>
    Effect.sync(() => {
      const report = reportFor(claimRow('I can add', 'add-to-cart', `${own}add-to-cart.ts`))
      expect(report.results.map((result) => result.message)).toContainEqual(expect.stringContaining('add-to-cart'))
    })
  )

  it.effect('a requirement that carries a feature code is reported', () =>
    Effect.sync(() => {
      const report = reportFor(claimRow('I can add', 'CART-F.i-can-add', `${own}CART-F.i-can-add.feature.ts`))
      expect(report.results.map((result) => result.message)).toContainEqual(expect.stringContaining('CART-F.i-can-add'))
    })
  )

  // A feature that says its namespace and has no code for it to be read from.
  const underNamespaceOnly = (claim: Claim): Report =>
    assess({
      ...clean,
      claims: [claim, clean.claims[1]!],
      features: [{ ...featureRow(`${own}shopping-cart.feature.ts`), code: undefined, namespace: 'CART' }]
    })

  it.effect("a requirement whose namespace differs from its feature's namespace is reported", () =>
    Effect.sync(() => {
      const report = underNamespaceOnly(claimRow('I can add', 'SHOP-R.i-can-add', `${own}SHOP-R.i-can-add.ts`))
      expect(rules(report)).toContain('code-namespace-mismatch')
    })
  )

  it.effect("a requirement that matches its feature's namespace is not reported", () =>
    Effect.sync(() => {
      const report = underNamespaceOnly(claimRow('I can add', 'CART-R.i-can-add', `${own}CART-R.i-can-add.ts`))
      expect(rules(report)).not.toContain('code-namespace-mismatch')
    })
  )

  it.effect('a feature that has a namespace and no code is compared with, through the index', () =>
    Effect.gen(function* () {
      const report = yield* perFile('CART-R.i-can-search.ts', { namespace: 'SHOP' }, 'CART-R.i-can-search')
      expect(rules(report)).toContain('code-namespace-mismatch')
    })
  )
})
