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
import { assignCodes, declaresExport, deriveCode, insertCode, parseCode, resolveDeclaringFiles } from '../src/codes.js'
import { claimFiles, resolveWorkspace } from '../src/workspace.js'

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
  it.effect('two nodes that derive one code both keep their source', () =>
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
  it.effect('the files that import a renamed feature file still resolve their import', () =>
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

  it.effect('a file with a feature and several requirements keeps a name its importers can find', () =>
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
  it.effect('a requirement in its own file under krudo/ is a claim', () =>
    Effect.gen(function* () {
      const pkg = join(scratch(), 'pkg')
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      // The file must import `requirement` so claimFiles includes it.
      const own = write(join(pkg, 'krudo', 'CART-R.add-to-cart.ts'), "import { requirement } from '@krudo/core'\n")
      const Cart = feature('Shopping cart')
      const loader: Loader = (file) =>
        Promise.resolve(file === own ? { addToCart: requirement('I can add', Cart) } : {})
      const indexed = yield* index(yield* resolveWorkspace({ start: pkg, root: pkg }), loader)
      expect(indexed.claims.map((claim) => claim.id)).toEqual(['shopping-cart.i-can-add'])
    })
  )

  it.effect('given the files krudo codes scans, a requirement in its own file gets its code', () =>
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
      const files = yield* claimFiles(pkg)
      const report = yield* assignCodes(
        pkg,
        files,
        serving({ 'CART-F.shopping-cart.feature.ts': { Cart }, 'CART-R.add-to-cart.ts': modules })
      )
      expect(report.assigned.map((node) => [node.exportName, node.code])).toEqual([
        ['addToCart', 'CART-R.i-can-add-a-product']
      ])
      expect(report.skipped).toEqual([])
      expect(readFileSync(own, 'utf8')).toContain("code: 'CART-R.i-can-add-a-product'")
    })
  )

  it.effect('a node reached again through krudo/index.ts is not reported a second time', () =>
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
  it.effect('a requirement with a piped executor and no meta gets a meta call with its code', () =>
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
  it.effect('a feature under a domain with a namespace derives its code from it', () =>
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

describe('insertCode: AST-based source rewriting', () => {
  it.effect('the code joins a meta call that is already there, whether it comes first or last in the pipe', () =>
    Effect.sync(() => {
      // meta first
      const srcFirst = [
        "import { feature, meta, requirement } from '@krudo/core'",
        "export const canPay = requirement('I can pay', Checkout).pipe(",
        "  meta({ outcome: 'fulfilled' }),",
        '  executor(Api, {})',
        ')'
      ].join('\n')
      const resFirst = insertCode('t.ts', srcFirst, 'canPay', 'SHOP-R.i-can-pay')
      expect('text' in resFirst).toBe(true)
      expect('text' in resFirst && resFirst.text).toContain("code: 'SHOP-R.i-can-pay'")
      expect('text' in resFirst && resFirst.text).toContain("outcome: 'fulfilled'")

      // meta last
      const srcLast = [
        "import { feature, meta, requirement } from '@krudo/core'",
        "export const canPay = requirement('I can pay', Checkout).pipe(",
        '  executor(Api, {}),',
        "  meta({ outcome: 'fulfilled' })",
        ')'
      ].join('\n')
      const resLast = insertCode('t.ts', srcLast, 'canPay', 'SHOP-R.i-can-pay')
      expect('text' in resLast).toBe(true)
      expect('text' in resLast && resLast.text).toContain("code: 'SHOP-R.i-can-pay'")
      expect('text' in resLast && resLast.text).toContain("outcome: 'fulfilled'")
    })
  )

  it.effect(
    'a piped requirement without meta gets a meta call as its first pipe argument, and meta is added to the import',
    () =>
      Effect.sync(() => {
        const src = [
          "import { feature, requirement, executor } from '@krudo/core'",
          "export const canPay = requirement('I can pay', Checkout).pipe(",
          '  executor(Api, {})',
          ')'
        ].join('\n')
        const res = insertCode('t.ts', src, 'canPay', 'SHOP-R.i-can-pay')
        expect('text' in res).toBe(true)
        if (!('text' in res)) return
        // meta must be the first pipe argument
        expect(res.text).toMatch(/\.pipe\(\s*meta\(\{ code: 'SHOP-R\.i-can-pay' \}\),/)
        // meta must be added to the import
        expect(res.text).toMatch(/import \{[^}]*meta[^}]*\} from '@krudo\/core'/)
        // executor must still be there
        expect(res.text).toContain('executor(Api, {})')
      })
  )

  it.effect('a bare feature with an inline object gets the code in that object', () =>
    Effect.sync(() => {
      const src = [
        "import { feature } from '@krudo/core'",
        "export const Cart = feature('Shopping cart', { namespace: 'CART' })"
      ].join('\n')
      const res = insertCode('t.ts', src, 'Cart', 'CART-F.shopping-cart')
      expect('text' in res).toBe(true)
      expect('text' in res && res.text).toContain("code: 'CART-F.shopping-cart'")
      expect('text' in res && res.text).toContain("namespace: 'CART'")
    })
  )

  it.effect('a bare requirement gets a .pipe(meta({ code })) appended', () =>
    Effect.sync(() => {
      const src = [
        "import { requirement } from '@krudo/core'",
        "export const addToCart = requirement('I can add', Cart)"
      ].join('\n')
      const res = insertCode('t.ts', src, 'addToCart', 'CART-R.i-can-add')
      expect('text' in res).toBe(true)
      if (!('text' in res)) return
      expect(res.text).toMatch(/requirement\('I can add', Cart\)\.pipe\(meta\(\{ code: 'CART-R\.i-can-add' \}\)\)/)
      // meta must be inserted into the import
      expect(res.text).toMatch(/import \{[^}]*meta[^}]*\} from '@krudo\/core'/)
    })
  )

  it.effect('a declaration spread over several lines keeps its shape', () =>
    Effect.sync(() => {
      const src = [
        "import { feature, requirement } from '@krudo/core'",
        '',
        "export const addToCart = requirement('I can add a product', Cart).pipe(",
        '  executor(Api, {',
        '    act: Effect.void,',
        '    observe: () => Effect.void',
        '  })',
        ')'
      ].join('\n')
      const res = insertCode('t.ts', src, 'addToCart', 'CART-R.i-can-add-a-product')
      expect('text' in res).toBe(true)
      if (!('text' in res)) return
      // The inserted meta call should precede the executor, keeping the newline structure.
      expect(res.text).toMatch(/\.pipe\(\s*meta\(\{ code: 'CART-R\.i-can-add-a-product' \}\),\n/)
      // The executor still occupies its own lines.
      expect(res.text).toContain('    act: Effect.void,')
    })
  )

  it.effect(
    'nothing is written when the file does not parse, has no export const for that name, or does not import meta from @krudo/core',
    () =>
      Effect.gen(function* () {
        const dir = scratch()
        const Cart = feature('Shopping cart', { namespace: 'CART' })

        // Does not parse
        const badSrc = "export const Cart = feature('Shopping cart', { namespace: 'CART' } <SYNTAX ERROR>"
        expect('reason' in insertCode('t.ts', badSrc, 'Cart', 'CART-F.shopping-cart')).toBe(true)

        // No export const for that name
        const noExportSrc = "import { feature } from '@krudo/core'\nconst Cart = feature('x', {})"
        expect('reason' in insertCode('t.ts', noExportSrc, 'Cart', 'CART-F.shopping-cart')).toBe(true)

        // No import from @krudo/core
        const noImportSrc = "export const addToCart = requirement('I can add', Cart)"
        expect('reason' in insertCode('t.ts', noImportSrc, 'addToCart', 'CART-R.i-can-add')).toBe(true)

        // Through assignCodes: a file that cannot be inserted into is skipped, not written
        const file = write(
          join(dir, 'cart.feature.ts'),
          "import { feature } from '@krudo/core'\nconst Cart = feature('x', {})\n"
        )
        const report = yield* assignCodes(dir, [file], serving({ 'cart.feature.ts': { Cart } }))
        expect(report.assigned).toEqual([])
        expect(report.skipped.length).toBeGreaterThan(0)
        // The file is unchanged.
        expect(readFileSync(file, 'utf8')).not.toContain('code:')
      })
  )

  it.effect('a second run assigns nothing', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const file = write(
        join(dir, 'cart.feature.ts'),
        "import { feature } from '@krudo/core'\n\nexport const Cart = feature('Shopping cart', { namespace: 'CART' })\n"
      )
      const Cart = feature('Shopping cart', { namespace: 'CART' })
      const loader = serving({ 'cart.feature.ts': { Cart } })
      const first = yield* assignCodes(dir, [file], loader)
      expect(first.assigned.length).toBe(1)

      // Reload the in-memory node with the code that was just written to disk,
      // so the second run sees meta.code and skips it.
      const CartWithCode = feature('Shopping cart', { namespace: 'CART', code: first.assigned[0]!.code })
      const second = yield* assignCodes(dir, [file], serving({ 'cart.feature.ts': { CartWithCode } }))
      expect(second.assigned).toEqual([])
    })
  )
})

// ---------------------------------------------------------------------------
// D9: a node is coded in the file that declares it, not in one that re-exports it
// ---------------------------------------------------------------------------

describe('D9: krudo codes assigns into the declaring file, not a re-exporting one', () => {
  it.effect('a node is coded in the file that declares it, not in one that re-exports it', () =>
    Effect.gen(function* () {
      const dir = scratch()
      // krudo/main.ts declares canDo; krudo/aaa.ts re-exports it and also declares Again.
      // aaa.ts sorts before main.ts, so without D9's fix it would be attempted first and skipped.
      const mainFile = write(
        join(dir, 'krudo', 'main.ts'),
        [
          "import { feature, requirement } from '@krudo/core'",
          '',
          "export const F = feature('F', { namespace: 'SHOP' })",
          '',
          "export const canDo = requirement('I can do', F)",
          ''
        ].join('\n')
      )
      const aaaFile = write(
        join(dir, 'krudo', 'aaa.ts'),
        [
          "import { feature, requirement } from '@krudo/core'",
          "export { canDo } from './main.js'",
          '',
          "export const Again = requirement('I can again', feature('G', { namespace: 'SHOP' }))",
          ''
        ].join('\n')
      )
      const F = feature('F', { namespace: 'SHOP' })
      const canDo = requirement('I can do', F)
      const G = feature('G', { namespace: 'SHOP' })
      const Again = requirement('I can again', G)
      const loader = (file: string): Promise<unknown> =>
        Promise.resolve(
          basename(file) === 'main.ts' ? { F, canDo } : basename(file) === 'aaa.ts' ? { canDo, Again } : {}
        )
      const report = yield* assignCodes(dir, [aaaFile, mainFile], loader)
      // canDo must be assigned in main.ts, not skipped because aaa.ts re-exports it.
      const canDoResult = report.assigned.find((a) => a.exportName === 'canDo')
      expect(canDoResult?.file, 'canDo must be assigned').toBeTruthy()
      expect(canDoResult?.file, 'canDo must be in main.ts').toContain('main.ts')
      expect(
        report.skipped.filter((s) => s.exportName === 'canDo'),
        'canDo must not be skipped'
      ).toEqual([])
    })
  )
})

// ---------------------------------------------------------------------------
// declaresExport — pure regex check for whether a source text declares a name
// ---------------------------------------------------------------------------

describe('declaresExport', () => {
  it.effect('returns true when the source declares export const <name>', () =>
    Effect.sync(() => {
      expect(declaresExport("export const Cart = feature('Shopping cart', { namespace: 'CART' })", 'Cart')).toBe(true)
      expect(declaresExport("export const addToCart = requirement('I can add', Cart)", 'addToCart')).toBe(true)
      expect(declaresExport('export const F = feature()', 'F')).toBe(true)
    })
  )

  it.effect('returns false for a re-export (export { Name } from ...)', () =>
    Effect.sync(() => {
      expect(declaresExport("export { Cart } from './cart.js'", 'Cart')).toBe(false)
      expect(declaresExport("export { Cart } from './cart.feature.js'", 'Cart')).toBe(false)
    })
  )

  it.effect('returns false when the name does not appear as a declaration', () =>
    Effect.sync(() => {
      expect(declaresExport("export const Other = feature('x')", 'Cart')).toBe(false)
      expect(declaresExport("const Cart = feature('x')", 'Cart')).toBe(false)
    })
  )
})

// ---------------------------------------------------------------------------
// resolveDeclaringFiles — maps entries to canonical { declaringFile, exportName, value }
// ---------------------------------------------------------------------------

describe('resolveDeclaringFiles', () => {
  it.effect('returns a declaration for a single entry that declares a node', () =>
    Effect.sync(() => {
      const cartRef = {}
      const entries = [
        {
          file: 'cart.ts',
          exports: [['Cart', cartRef]] as ReadonlyArray<readonly [string, unknown]>,
          source: "export const Cart = feature('Shopping cart')"
        }
      ]
      const result = resolveDeclaringFiles(entries)
      expect(result).toHaveLength(1)
      expect(result[0]).toEqual({ declaringFile: 'cart.ts', exportName: 'Cart', value: cartRef })
    })
  )

  it.effect('returns the declaring file when a re-export file appears first', () =>
    Effect.sync(() => {
      const cartRef = {}
      const entries = [
        {
          file: 'index.ts',
          exports: [['Cart', cartRef]] as ReadonlyArray<readonly [string, unknown]>,
          source: "export { Cart } from './cart.js'"
        },
        {
          file: 'cart.ts',
          exports: [['Cart', cartRef]] as ReadonlyArray<readonly [string, unknown]>,
          source: "export const Cart = feature('Shopping cart')"
        }
      ]
      const result = resolveDeclaringFiles(entries)
      expect(result).toHaveLength(1)
      expect(result[0]!.declaringFile).toBe('cart.ts')
      expect(result[0]!.exportName).toBe('Cart')
      expect(result[0]!.value).toBe(cartRef)
    })
  )

  it.effect('omits a node that only appears in re-exporting files (unresolvable)', () =>
    Effect.sync(() => {
      const cartRef = {}
      const entries = [
        {
          file: 'a.ts',
          exports: [['Cart', cartRef]] as ReadonlyArray<readonly [string, unknown]>,
          source: "export { Cart } from './b.js'"
        },
        {
          file: 'b.ts',
          exports: [['Cart', cartRef]] as ReadonlyArray<readonly [string, unknown]>,
          source: "export { Cart } from './a.js'"
        }
      ]
      const result = resolveDeclaringFiles(entries)
      expect(result).toHaveLength(0)
    })
  )
})
