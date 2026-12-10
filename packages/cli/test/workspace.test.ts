import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect as vitestExpect, it as vitestIt } from 'vitest'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { claimBelongsToPackage, claimFiles, relativeTo, resolveWorkspace } from '../src/workspace.js'

const fixtures = join(import.meta.dirname, 'fixtures')
const workspace = join(fixtures, 'workspace')
const shop = join(workspace, 'packages/shop')

it.effect('the root is found upward, with every package that matches its globs', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace })
    expect(w.root).toBe(workspace)
    expect(w.packages.map((p) => [p.name, p.dir])).toEqual([
      ['shop', 'packages/shop'],
      ['store', 'packages/store']
    ])
  })
)

it.effect('started inside a package, the scope is that package', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: join(shop, 'features') })
    expect(w.root).toBe(workspace)
    expect(w.packages.map((p) => p.name)).toEqual(['shop'])
  })
)

it.effect('an explicit root widens the scope to every package', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: shop, root: workspace })
    expect(w.packages.map((p) => p.name)).toEqual(['shop', 'store'])
  })
)

it.effect('a target scopes by package name or by path', () =>
  Effect.gen(function* () {
    const byName = yield* resolveWorkspace({ start: workspace, target: 'store' })
    const byPath = yield* resolveWorkspace({ start: workspace, target: 'packages/shop/features' })
    expect(byName.packages.map((p) => p.name)).toEqual(['store'])
    expect(byPath.packages.map((p) => p.name)).toEqual(['shop'])
  })
)

it.effect('a target that is not a package is refused', () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(resolveWorkspace({ start: workspace, target: 'nowhere' }))
    expect(error.message).toBe(`nowhere is not a package of ${workspace}`)
  })
)

it.effect('a directory with no package.json above it is refused', () =>
  Effect.gen(function* () {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-')))
    const error = yield* Effect.flip(resolveWorkspace({ start: outside }))
    expect(error.message).toBe(`${outside} is not inside a Node project: no package.json was found above it`)
  })
)

it.effect('an explicit root is taken as given, even inside another workspace', () =>
  Effect.gen(function* () {
    const single = join(fixtures, 'single')
    const w = yield* resolveWorkspace({ start: join(single, 'features'), root: single })
    expect(w.root).toBe(single)
    expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['single', '']])
  })
)

it.effect('an explicit root with no package.json is refused', () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(resolveWorkspace({ start: workspace, root: join(shop, 'features') }))
    expect(error.message).toBe(`${join(shop, 'features')} is not a package: it has no package.json`)
  })
)

it.effect('feature files are found under a package, but not under fixtures', () =>
  Effect.gen(function* () {
    const files = yield* claimFiles(shop)
    expect(files.map((f) => relativeTo(workspace, f))).toEqual([
      'packages/shop/features/broken.feature.ts',
      'packages/shop/features/cart.feature.ts',
      'packages/shop/features/stock.feature.ts'
    ])
  })
)

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-ws-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): void => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

describe('claimBelongsToPackage', () => {
  const pkg = { name: 'cart', path: '/root/packages/cart', dir: 'packages/cart' }

  vitestIt('matches when claimDir equals the package dir relative to workspace root', () => {
    vitestExpect(claimBelongsToPackage('packages/cart', pkg, '/root')).toBe(true)
  })

  vitestIt('matches when claimDir is empty (root / single-package workspace)', () => {
    vitestExpect(claimBelongsToPackage('', pkg, '/root')).toBe(true)
  })

  vitestIt('does not match a different package dir', () => {
    vitestExpect(claimBelongsToPackage('packages/other', pkg, '/root')).toBe(false)
  })
})

describe('claimFiles: inclusion and exclusion rules', () => {
  it.effect('a .ts file that imports requirement from @krudo/core is included', () =>
    Effect.gen(function* () {
      const pkg = scratch()
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      write(join(pkg, 'src', 'claims', 'checkout.ts'), "import { requirement } from '@krudo/core'\n")
      const files = yield* claimFiles(pkg)
      expect(files.map((f) => relativeTo(pkg, f))).toEqual(['src/claims/checkout.ts'])
    })
  )

  it.effect('a .ts file that imports only slug from @krudo/core is not included', () =>
    Effect.gen(function* () {
      const pkg = scratch()
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      write(join(pkg, 'scripts', 'report.ts'), "import { slug } from '@krudo/core'\n")
      const files = yield* claimFiles(pkg)
      expect(files).toEqual([])
    })
  )

  it.effect('*.test.ts and *.spec.ts files are not included even if they import from @krudo/core', () =>
    Effect.gen(function* () {
      const pkg = scratch()
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      // Both files import a node constructor, but are test files and must be excluded.
      write(join(pkg, 'krudo', 'a.test.ts'), "import { requirement } from '@krudo/core'\n")
      write(join(pkg, 'krudo', 'b.spec.ts'), "import { feature } from '@krudo/core'\n")
      const files = yield* claimFiles(pkg)
      expect(files).toEqual([])
    })
  )
})
