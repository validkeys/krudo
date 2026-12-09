import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { afterEach, describe } from 'vitest'
import { Context, Effect } from 'effect'
import { domain, executor, feature, meta, requirement } from '@krudo/core'
import { type Loader, index } from '../src/claims.js'
import { assignCodes, deriveCode, parseCode } from '../src/codes.js'
import { featureFiles, resolveWorkspace } from '../src/workspace.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-codes-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): string => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

const sources = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((entry) => join(dir, entry))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, 'utf8'))

const serving =
  (modules: Record<string, unknown>): Loader =>
  (file) =>
    Promise.resolve(modules[basename(file)])

class Api extends Context.Service<Api, { readonly base: number }>()('api') {}

const importees = (file: string): ReadonlyArray<string> =>
  [...readFileSync(file, 'utf8').matchAll(/from '(\.\.?\/[^']+)'/g)].map((match) =>
    join(dirname(file), match[1]!.replace(/\.js$/, '.ts'))
  )

describe('parseCode', () => {
  it.effect('reads the namespace, the kind and the slug of a well-formed code', () =>
    Effect.sync(() => {
      expect(parseCode('CART-R.add-to-cart')).toEqual({ namespace: 'CART', kind: 'R', slug: 'add-to-cart' })
      expect(parseCode('SHOP-F.checkout')).toEqual({ namespace: 'SHOP', kind: 'F', slug: 'checkout' })
      expect(parseCode('A1_B-R.x')).toEqual({ namespace: 'A1_B', kind: 'R', slug: 'x' })
    })
  )

  it.effect('rejects a code that is not <NAMESPACE>-<F|R>.<slug>', () =>
    Effect.sync(() => {
      for (const code of ['add-to-cart', 'cart-R.add-to-cart', 'CART-X.add-to-cart', 'CART-R', 'CART-R.']) {
        expect(parseCode(code), code).toBeUndefined()
      }
    })
  )
})

describe('deriveCode', () => {
  it.effect("takes the namespace from the node, then from the node's code, then from its parent", () =>
    Effect.sync(() => {
      expect(deriveCode('R', 'I can add', { namespace: 'CART' }, { namespace: 'SHOP' })).toBe('CART-R.i-can-add')
      expect(deriveCode('R', 'I can add', { code: 'SHOP-F.shop' }, { namespace: 'CART' })).toBe('SHOP-R.i-can-add')
      expect(deriveCode('R', 'I can add', {}, { namespace: 'CART' })).toBe('CART-R.i-can-add')
      expect(deriveCode('R', 'I can add', {}, { code: 'CART-F.shopping-cart' })).toBe('CART-R.i-can-add')
      expect(deriveCode('F', 'Shopping cart', {}, { namespace: 'SHOP' })).toBe('SHOP-F.shopping-cart')
    })
  )

  it.effect('is undefined when no namespace is in reach', () =>
    Effect.sync(() => {
      expect(deriveCode('R', 'I can add', {})).toBeUndefined()
      expect(deriveCode('R', 'I can add', {}, { code: 'not a code' })).toBeUndefined()
    })
  )
})

describe('H1: krudo codes must not replace an existing file when it renames', () => {
  // known failure: H1 is fixed in milestone 1
  it.effect.fails('two nodes that derive one code both keep their source', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const declaration =
        "import { feature } from '@krudo/core'\n\n// MARKER\nexport const Search = feature('Search', { namespace: 'SHOP' })\n"
      const a = write(join(dir, 'a.feature.ts'), declaration.replace('MARKER', 'FILE-A'))
      const b = write(join(dir, 'b.feature.ts'), declaration.replace('MARKER', 'FILE-B'))
      const each: Loader = () => Promise.resolve({ Search: feature('Search', { namespace: 'SHOP' }) })
      const report = yield* assignCodes(dir, [a, b], each)
      const left = sources(dir)
      expect(report.assigned.length).toBeGreaterThan(0)
      expect(left.some((text) => text.includes('FILE-A'))).toBe(true)
      expect(left.some((text) => text.includes('FILE-B'))).toBe(true)
    })
  )
})

describe('H2: krudo codes must not break what imports a file it renames', () => {
  // known failure: H2 is fixed in milestone 1
  it.effect.fails('the files that import a renamed feature file still resolve their import', () =>
    Effect.gen(function* () {
      const krudo = join(scratch(), 'pkg', 'krudo')
      const declaration = write(
        join(krudo, 'cart.feature.ts'),
        "import { feature } from '@krudo/core'\n\nexport const Cart = feature('Shopping cart', { namespace: 'CART' })\n"
      )
      const barrel = write(join(krudo, 'index.ts'), "export { Cart } from './cart.feature.js'\n")
      const sibling = write(
        join(krudo, 'CART-R.add-to-cart.ts'),
        "import { requirement } from '@krudo/core'\nimport { Cart } from './cart.feature.js'\n\nexport const addToCart = requirement('I can add a product', Cart)\n"
      )
      const Cart = feature('Shopping cart', { namespace: 'CART' })
      yield* assignCodes(dirname(krudo), [declaration], serving({ 'cart.feature.ts': { Cart } }))
      for (const importer of [barrel, sibling]) {
        const targets = importees(importer)
        expect(targets.length).toBeGreaterThan(0)
        for (const target of targets) expect(existsSync(target), target).toBe(true)
      }
    })
  )

  // known failure: H2 is fixed in milestone 1
  it.effect.fails('a file with a feature and several requirements keeps a name its importers can find', () =>
    Effect.gen(function* () {
      const dir = join(scratch(), 'features')
      const declaration = write(
        join(dir, 'cart.feature.ts'),
        [
          "import { feature, requirement } from '@krudo/core'",
          '',
          "export const Cart = feature('Shopping cart', { namespace: 'CART' })",
          '',
          "export const addToCart = requirement('I can add', Cart)",
          '',
          "export const cannotAdd = requirement('I cannot add', Cart)",
          ''
        ].join('\n')
      )
      const consumer = write(
        join(dir, 'cart.test.ts'),
        "import { Cart, addToCart, cannotAdd } from './cart.feature.js'\n"
      )
      const Cart = feature('Shopping cart', { namespace: 'CART' })
      const modules = {
        Cart,
        addToCart: requirement('I can add', Cart),
        cannotAdd: requirement('I cannot add', Cart)
      }
      yield* assignCodes(dir, [declaration], serving({ 'cart.feature.ts': modules }))
      const [target] = importees(consumer)
      expect(target !== undefined && existsSync(target), target).toBe(true)
      const text = readFileSync(target!, 'utf8')
      for (const name of ['Cart', 'addToCart', 'cannotAdd']) expect(text).toContain(`export const ${name}`)
    })
  )
})

describe('H3: krudo codes has to see a requirement that lives in its own file', () => {
  // known failure: H3 is fixed in milestone 2
  it.effect.fails('a requirement in its own file under krudo/ is a claim', () =>
    Effect.gen(function* () {
      const pkg = join(scratch(), 'pkg')
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      const own = write(join(pkg, 'krudo', 'CART-R.add-to-cart.ts'), '')
      const Cart = feature('Shopping cart')
      const loader: Loader = (file) =>
        Promise.resolve(file === own ? { addToCart: requirement('I can add', Cart) } : {})
      const indexed = yield* index(yield* resolveWorkspace({ start: pkg, root: pkg }), loader)
      expect(indexed.claims.map((claim) => claim.id)).toEqual(['shopping-cart.i-can-add'])
    })
  )

  // known failure: H3 is fixed in milestone 2
  it.effect.fails('given the files krudo codes scans, a requirement in its own file gets its code', () =>
    Effect.gen(function* () {
      const pkg = join(scratch(), 'pkg')
      const krudo = join(pkg, 'krudo')
      write(join(krudo, 'CART-F.shopping-cart.feature.ts'), '')
      const own = write(
        join(krudo, 'CART-R.add-to-cart.ts'),
        "import { requirement } from '@krudo/core'\nimport { Cart } from './CART-F.shopping-cart.feature.js'\n\nexport const addToCart = requirement('I can add a product', Cart)\n"
      )
      write(
        join(krudo, 'index.ts'),
        "export { Cart } from './CART-F.shopping-cart.feature.js'\nexport { addToCart } from './CART-R.add-to-cart.js'\n"
      )
      const Cart = feature('Shopping cart', { code: 'CART-F.shopping-cart', namespace: 'CART' })
      const modules = { Cart, addToCart: requirement('I can add a product', Cart) }
      const files = yield* featureFiles(pkg)
      const report = yield* assignCodes(
        pkg,
        files,
        serving({ 'CART-F.shopping-cart.feature.ts': { Cart }, 'CART-R.add-to-cart.ts': modules, 'index.ts': modules })
      )
      expect(report.assigned.map((node) => [node.exportName, node.code])).toEqual([
        ['addToCart', 'CART-R.i-can-add-a-product']
      ])
      expect(report.skipped).toEqual([])
      expect(readFileSync(own, 'utf8')).toContain("code: 'CART-R.i-can-add-a-product'")
    })
  )

  // known failure: H3 is fixed in milestone 1
  it.effect.fails('a node reached again through krudo/index.ts is not reported a second time', () =>
    Effect.gen(function* () {
      const krudo = join(scratch(), 'pkg', 'krudo')
      const declaration = write(
        join(krudo, 'cart.feature.ts'),
        "import { feature } from '@krudo/core'\n\nexport const Cart = feature('Shopping cart', { namespace: 'CART' })\n"
      )
      const barrel = write(join(krudo, 'index.ts'), "export { Cart } from './cart.feature.js'\n")
      const Cart = feature('Shopping cart', { namespace: 'CART' })
      const report = yield* assignCodes(
        dirname(krudo),
        [declaration, barrel],
        serving({ 'cart.feature.ts': { Cart }, 'index.ts': { Cart } })
      )
      expect(report.assigned.map((node) => [node.exportName, node.code])).toEqual([['Cart', 'CART-F.shopping-cart']])
      expect(report.skipped).toEqual([])
    })
  )
})

describe('H4: krudo codes must put the code in a meta call, not in an executor', () => {
  // known failure: H4 is fixed in milestone 1
  it.effect.fails('a requirement with a piped executor and no meta gets a meta call with its code', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const file = write(
        join(dir, 'checkout.feature.ts'),
        [
          "import { Context, Effect } from 'effect'",
          "import { executor, feature, requirement } from '@krudo/core'",
          '',
          "export class Api extends Context.Service<Api, { readonly base: number }>()('api') {}",
          '',
          "export const Checkout = feature('Checkout', { namespace: 'SHOP' })",
          '',
          "export const canPay = requirement('I can pay', Checkout).pipe(",
          '  executor(Api, {',
          '    act: Effect.void,',
          '    observe: () => Effect.void',
          '  })',
          ')',
          ''
        ].join('\n')
      )
      const Checkout = feature('Checkout', { namespace: 'SHOP' })
      const canPay = requirement('I can pay', Checkout).pipe(
        executor(Api, { act: Effect.map(Api, () => 1), observe: Effect.void })
      )
      yield* assignCodes(dir, [file], serving({ 'checkout.feature.ts': { Checkout, canPay } }))
      const after = sources(dir).join('\n')
      expect(after).not.toMatch(/executor\(\s*Api\s*,\s*\{\s*code:/)
      expect(after).toMatch(/meta\(\{[^}]*code: 'SHOP-R\.i-can-pay'/)
    })
  )
})

describe('L (namespace): a namespace set on a parent node is inherited', () => {
  // known failure: namespace inheritance is fixed in milestone 1
  it.effect.fails('a feature under a domain with a namespace derives its code from it', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const file = write(
        join(dir, 'cart.feature.ts'),
        "import { feature } from '@krudo/core'\n\nexport const Cart = feature('Shopping cart', Shop)\n"
      )
      const Cart = feature('Shopping cart', domain('Shop').pipe(meta({ namespace: 'SHOP' })))
      const report = yield* assignCodes(dir, [file], serving({ 'cart.feature.ts': { Cart } }))
      expect(report.assigned.map((node) => node.code)).toEqual(['SHOP-F.shopping-cart'])
    })
  )
})
