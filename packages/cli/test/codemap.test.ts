import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { codeMap } from '../src/codemap.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A scratch krudo root with the given files written under it, by path. */
const root = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-cm-'))
  dirs.push(dir)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

/** The text lines are compared one by one, so a difference says which line it is in. */
const text = (...lines: ReadonlyArray<string>): string => lines.join('\n')

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('codeMap', () => {
  it('shows every kind of export, the exported name of a rename, and a default export', () => {
    const map = codeMap(
      root({
        'src/kinds.ts': `export const answer = 42
export const one = 1, two = 2
export const { x, y: z, ...rest } = obj
export function run() {}
export class Widget {}
export type Id = string
export interface Shape {
  sides: number
}
export enum Colour {
  Red
}
export { run as go, Widget }
export * as pages from './pages.js'
export default class Main {}
`
      })
    )
    const names = [
      'answer',
      'one',
      'two',
      'x',
      'z',
      'rest',
      'run',
      'Widget',
      'Id',
      'Shape',
      'Colour',
      'go',
      'pages',
      'default'
    ]
    // A name the file exports twice over is shown once.
    expect(map.text).toBe(text('src/kinds.ts', ...names.map((name) => `  ${name}`)))
    expect(map.files[0]?.parsed).toBe(true)
    expect(map.files[0]?.exports?.map((entry) => entry.name)).toEqual(names)
    expect(map.files[0]?.exports?.every((entry) => entry.doc === undefined)).toBe(true)
  })

  it('shows the first line of the doc comment above an export, from a block or from line comments', () => {
    const long = 'Long. '.repeat(30).trim().slice(0, 120)
    const map = codeMap(
      root({
        'src/docs.ts': `/** From a JSDoc block. */
export const fromBlock = 1

/**
 * From a block over many lines: only the first is shown.
 * The rest is left out.
 */
export const fromManyLines = 2

// From line comments:
// the second line is not shown.
export const fromLines = 3

/** One blank line above is still above. */

export const oneBlankLine = 4

/** Three lines above is not above. */


export const tooFarAbove = 5

export const withoutDoc = 6

const before = 7 // A trailing comment is not above what comes after it.
export const afterTrailing = 8

/** The doc of the class, which stands between it and what follows. */
class Before {}
export const afterAnotherStatement = 9

/* A plain block comment is not a doc comment. */
export const afterPlainBlock = 10

/** ${'Long. '.repeat(30)}*/
export const cutAt120 = 11
`
      })
    )
    expect(map.text).toBe(
      text(
        'src/docs.ts',
        '  fromBlock — From a JSDoc block.',
        '  fromManyLines — From a block over many lines: only the first is shown.',
        '  fromLines — From line comments:',
        '  oneBlankLine — One blank line above is still above.',
        '  tooFarAbove',
        '  withoutDoc',
        '  afterTrailing',
        '  afterAnotherStatement',
        '  afterPlainBlock',
        `  cutAt120 — ${long}`
      )
    )
    expect(map.files[0]?.exports?.[3]?.doc).toBe('One blank line above is still above.')
    expect(map.files[0]?.exports?.[4]?.doc).toBeUndefined()
    expect(map.files[0]?.exports?.[9]?.doc).toBe(long)
  })

  it('takes a doc only from the comment above that export, and shows an overloaded function once', () => {
    const map = codeMap(
      root({
        'src/list.ts': `export {
  /** The index page. */
  indexPage,
  productPage
}

/** Adds an item. */
export function add(item: string): void
export function add(item: number): void
export function add(item: string | number): void {}
`
      })
    )
    expect(map.text).toBe(
      text('src/list.ts', '  indexPage — The index page.', '  productPage', '  add — Adds an item.')
    )
  })

  it('shows a route, a command and a decorator route, and not a get with one argument', () => {
    const map = codeMap(
      root({
        'src/http.ts': `app.get('/cart', list)
map.get('key')
router.post('/cart/items', add, more)
program.command(name)
cli.command('migrate')
app['put']('/cart', replace)
`,
        'src/users.controller.ts': `@Controller('/users')
export class UsersController {
  @Get('/:id')
  one() {}

  @Post()
  two() {}

  @Command('sync')
  sync() {}
}
`
      })
    )
    expect(map.text).toBe(
      text(
        'src/http.ts',
        '  get /cart',
        '  post /cart/items',
        '  command migrate',
        '  put /cart',
        'src/users.controller.ts',
        '  @Controller /users',
        '  @Get /:id',
        '  @Command sync',
        '  UsersController'
      )
    )
    expect(map.files.map((file) => file.endpoints)).toEqual([
      ['get /cart', 'post /cart/items', 'command migrate', 'put /cart'],
      ['@Controller /users', '@Get /:id', '@Command sync']
    ])
  })

  it('marks a page by its name or its type, and lists a file krudo cannot read by its path alone', () => {
    const map = codeMap(
      root({
        'src/page.cart.ts': 'export const cartPage = 1\n',
        'src/views/Product.vue': '<template>Product</template>\n',
        'src/app.py': 'def app():\n    pass\n',
        'src/routes.ts': 'export const routes = []\n'
      })
    )
    expect(map.text).toBe(
      text(
        'src/app.py',
        'src/page.cart.ts (page)',
        '  cartPage',
        'src/routes.ts',
        '  routes',
        'src/views/Product.vue (page)'
      )
    )
    expect(map.files.map((file) => [file.path, file.parsed])).toEqual([
      ['src/app.py', false],
      ['src/page.cart.ts', true],
      ['src/routes.ts', true],
      ['src/views/Product.vue', false]
    ])
  })

  it('leaves out dependencies, builds, tests, declarations, the claims and anything that is not source', () => {
    const map = codeMap(
      root({
        'node_modules/pkg/index.js': 'export const dependency = 1\n',
        'dist/bundle.js': 'export const built = 1\n',
        'tests/helpers.ts': 'export const helper = 1\n',
        '.krudo/shim.ts': 'export const shim = 1\n',
        'krudo/features/cart.feature.ts': 'export const claim = 1\n',
        'src/thing.test.ts': 'export const tested = 1\n',
        'src/thing.spec.ts': 'export const specified = 1\n',
        'src/types.d.ts': 'export declare const declared: number\n',
        'src/style.css': 'body {\n  color: red;\n}\n',
        'src/real.ts': 'export const real = 1\n'
      })
    )
    expect(map.text).toBe(text('src/real.ts', '  real'))
    expect([map.total, map.shown]).toEqual([1, 1])
  })

  it('lists a file that does not parse, and says so', () => {
    const map = codeMap(root({ 'src/broken.ts': 'export const = ;\n' }))
    expect(map.text).toBe(text('src/broken.ts', '  (could not be parsed)'))
    expect(map.files[0]).toEqual({ path: 'src/broken.ts', parsed: false, endpoints: [], exports: [] })
  })

  it('lists a file nested deeper than the parser is given, and says so', () => {
    // The parser overflows its stack on a file like this, which would end the process.
    const map = codeMap(root({ 'src/deep.ts': `export const deep = ${'('.repeat(10_000)}1${')'.repeat(10_000)}\n` }))
    expect(map.text).toBe(text('src/deep.ts', '  (nested too deeply to be read)'))
    expect(map.files[0]?.parsed).toBe(false)
  })

  it('reads a file whose comments, strings, templates and markup hold quotes and brackets', () => {
    const map = codeMap(
      root({
        'src/tricky.tsx': `// a comment with ( unbalanced [ brackets
/* another } comment */
import x from './x.js'
const re = /['"]/ // a regex with quotes, and a "quote" after it
const s = "it's ( not code"
const t = \`template \${[1, 2].map((n) => \`(\${n})\`).join('')} (\`
/** Rendered. */
export const Hello = () => <p onClick={() => re.test(s)}>it's (fine) {t}</p>
`
      })
    )
    expect(map.text).toBe(text('src/tricky.tsx', '  Hello — Rendered.'))
  })

  it('stops at maxChars with the marker counted in, and says how many files it left out', () => {
    // Every file is shown as the same number of characters, so the budget can be counted from one of them.
    const block = (name: string): string =>
      `src/aaa/${name}.repository.ts\n  ${name.charAt(0).toUpperCase()}${name.slice(1)}Repository`
    const dir = root({
      'src/aaa/two.repository.ts': 'export const TwoRepository = 2\n',
      'src/aaa/one.repository.ts': 'export const OneRepository = 1\n',
      'src/aaa/six.repository.ts': 'export const SixRepository = 6\n'
    })
    const oneLeft = '… and 1 more files of 3 not shown'
    const twoLeft = '… and 2 more files of 3 not shown'
    const all = block('one').length * 3 + 2
    const two = block('one').length * 2 + 1 + 1 + oneLeft.length

    const everything = codeMap(dir, { maxChars: all })
    // Files come by path, whatever order they were written in.
    expect(everything.text).toBe(text(block('one'), block('six'), block('two')))
    expect([everything.total, everything.shown]).toEqual([3, 3])

    const cut = codeMap(dir, { maxChars: two })
    expect(cut.text).toBe(text(block('one'), block('six'), oneLeft))
    expect(cut.text).toHaveLength(two)
    expect([cut.total, cut.shown]).toEqual([3, 2])
    expect(cut.files.map((file) => file.path)).toEqual(['src/aaa/one.repository.ts', 'src/aaa/six.repository.ts'])

    const shorter = codeMap(dir, { maxChars: two - 1 })
    expect(shorter.text).toBe(text(block('one'), twoLeft))
    expect(shorter.text.length).toBeLessThan(two)
    expect([shorter.total, shorter.shown]).toEqual([3, 1])
  })

  it('always shows the first file, however small the budget', () => {
    const dir = root({
      'src/a.ts': 'export const a = 1\n',
      'src/b.ts': 'export const b = 2\n'
    })
    const map = codeMap(dir, { maxChars: 1 })
    expect(map.text).toBe(text('src/a.ts', '  a', '… and 1 more files of 2 not shown'))
    expect([map.total, map.shown]).toEqual([2, 1])
  })

  it('gives an empty map for a root with no source file, and for a root that is not there', () => {
    const empty = { files: [], text: '', total: 0, shown: 0 }
    expect(codeMap(root({ 'README.md': '# Nothing\n' }))).toEqual(empty)
    expect(codeMap(join(root({}), 'nowhere'))).toEqual(empty)
  })
})
