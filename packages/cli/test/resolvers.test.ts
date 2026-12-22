import { describe, expect, it } from 'vitest'
import { goDirs, goModule, resolveContext, resolveGo, resolveImport, type ResolveContext } from '../src/resolvers.js'

const ctx = { module: 'github.com/x/mod', dirs: new Set(['internal/code', 'cmd/tool']) }
const noPaths: Pick<ResolveContext, 'paths' | 'aliasesOf'> = { paths: new Set(), aliasesOf: () => undefined }

describe('goModule: the module path of a go.mod', () => {
  it('reads the module line, quoted or not, past comments', () => {
    expect(goModule('module github.com/validkeys/plainer-code\n\ngo 1.25\n')).toBe('github.com/validkeys/plainer-code')
    expect(goModule('// a comment\nmodule "github.com/x/mod"\n')).toBe('github.com/x/mod')
    expect(goModule('go 1.25\n')).toBeUndefined()
    expect(goModule(undefined)).toBeUndefined()
  })
})

describe('goDirs: the directories that hold Go packages', () => {
  it('is the set of directories with a Go file, in posix form', () => {
    expect([...goDirs(['internal/code/a.go', 'cmd/tool/main.go', 'cmd/tool/util_test.go', 'x.go'])].sort()).toEqual([
      '.',
      'cmd/tool',
      'internal/code'
    ])
  })
})

describe('resolveGo: a module path to a path under the krudo root (F11)', () => {
  it('an import under the module resolves to its directory', () => {
    expect(resolveGo('github.com/x/mod/internal/code', ctx)).toEqual({ kind: 'path', path: 'internal/code' })
    expect(resolveGo('github.com/x/mod/cmd/tool', ctx)).toEqual({ kind: 'path', path: 'cmd/tool' })
  })

  it('the standard library and third-party modules stay as specifiers', () => {
    expect(resolveGo('fmt', ctx)).toEqual({ kind: 'external', specifier: 'fmt' })
    expect(resolveGo('github.com/other/lib/v2', ctx)).toEqual({
      kind: 'external',
      specifier: 'github.com/other/lib/v2'
    })
    expect(resolveGo('embed', ctx)).toEqual({ kind: 'external', specifier: 'embed' })
  })

  it('an import under the module with no directory is unverified, naming what would verify it', () => {
    expect(resolveGo('github.com/x/mod/nowhere', ctx)).toEqual({
      kind: 'unverified',
      reason: 'package directory not found',
      verifiedBy: 'a directory nowhere under the krudo root'
    })
  })

  it('without a module path nothing can resolve', () => {
    expect(resolveGo('github.com/x/mod/internal/code', { module: undefined, dirs: ctx.dirs })).toEqual({
      kind: 'unverified',
      reason: 'no module path',
      verifiedBy: 'a go.mod at the krudo root naming the module path'
    })
  })
})

describe('resolveImport: one entry for every language, a table (F5, F11)', () => {
  const context = resolveContext(['x.go'], () => undefined)

  it('routes Go to its resolver', () => {
    expect(resolveImport('go', 'github.com/x/mod/cmd/tool', 'x.go', { go: ctx, ...noPaths })).toEqual({
      kind: 'path',
      path: 'cmd/tool'
    })
  })

  it('a language without a resolver is unverified, and says which resolver would verify it', () => {
    expect(resolveImport('kotlin', 'kotlin.math.PI', 'x.kt', context)).toEqual({
      kind: 'unverified',
      reason: 'no resolver yet',
      verifiedBy: 'a kotlin import resolver'
    })
  })
})

// ---------------------------------------------------------------------------
// TypeScript and JavaScript (decision 26)
// ---------------------------------------------------------------------------

const tsFiles = [
  'src/app/order.ts',
  'src/app/order.tsx',
  'src/app/types.ts',
  'src/app/types.d.ts',
  'src/app/util/index.ts',
  'src/app/sub/index.tsx',
  'src/app/data.json',
  'src/app/img.svg',
  'src/app/esm.mts',
  'src/cjs.cts',
  'src/lib/widget.tsx',
  'src/deep/x.ts'
]

/** A tree of those files, with whatever other files are given. */
const tree = (...extra: ReadonlyArray<[path: string, text: string]>): ResolveContext =>
  resolveContext([...tsFiles, ...extra.map(([path]) => path)], (path) => extra.find(([at]) => at === path)?.[1])

const at = (specifier: string, file: string, context: ResolveContext = tree()): unknown =>
  resolveImport('ts', specifier, file, context)

describe('resolveJs: a relative import against the file that imports it', () => {
  it('names its file directly, or through the extension and the index TypeScript and Node look for', () => {
    expect(at('./order.tsx', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/order.tsx' })
    expect(at('./util', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/util/index.ts' })
    expect(at('./util/index', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/util/index.ts' })
    expect(at('./sub', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/sub/index.tsx' })
    expect(at('../deep/x', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/deep/x.ts' })
    expect(at('./data.json', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/data.json' })
  })

  it('a .js, .jsx, .mjs or .cjs specifier may name the TypeScript file it is compiled from', () => {
    expect(at('./order.js', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/order.ts' })
    expect(at('./types.js', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/types.ts' })
    expect(at('./order.jsx', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/order.tsx' })
    expect(at('./esm.mjs', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/esm.mts' })
    expect(at('../cjs.cjs', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/cjs.cts' })
    expect(at('../lib/widget', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/lib/widget.tsx' })
  })

  it('a query or a fragment after the path is not part of it', () => {
    expect(at('./img.svg?url', 'src/app/order.ts')).toEqual({ kind: 'path', path: 'src/app/img.svg' })
  })

  it('a relative import that names no file of the tree is unverified, saying what would verify it', () => {
    expect(at('./nowhere', 'src/app/order.ts')).toEqual({
      kind: 'unverified',
      reason: 'file not found',
      verifiedBy: 'a file at src/app/nowhere under the krudo root'
    })
    expect(at('./generated/index.js', 'src/app/order.ts')).toMatchObject({
      kind: 'unverified',
      reason: 'file not found'
    })
  })
})

describe('a bare specifier is a package, unless it is a tsconfig path alias', () => {
  it('kept as written, for JavaScript as for TypeScript', () => {
    expect(at('react', 'src/app/order.ts')).toEqual({ kind: 'external', specifier: 'react' })
    expect(at('@krudo/core', 'src/app/order.ts')).toEqual({ kind: 'external', specifier: '@krudo/core' })
    expect(at('node:crypto', 'src/app/order.ts')).toEqual({ kind: 'external', specifier: 'node:crypto' })
    expect(resolveImport('js', 'lodash/get', 'src/app/a.js', tree())).toEqual({
      kind: 'external',
      specifier: 'lodash/get'
    })
  })

  it('one that matches a `paths` pattern of the nearest tsconfig.json is unverified: krudo does not resolve aliases', () => {
    const context = tree([
      'packages/web/tsconfig.json',
      '{ "compilerOptions": { "paths": { "@/*": ["./src/*"], "utils": ["./src/utils.ts"] } } }'
    ])
    expect(at('@/components/Button', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'a tsconfig path alias',
      verifiedBy: 'a tsconfig paths resolver'
    })
    expect(at('utils', 'packages/web/src/app/order.ts', context)).toMatchObject({ reason: 'a tsconfig path alias' })
    expect(at('utils/helpers', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'external',
      specifier: 'utils/helpers'
    })
    // A package with no tsconfig of its own has none of its sibling's aliases.
    expect(at('@/components/Button', 'packages/cli/src/order.ts', context)).toEqual({
      kind: 'external',
      specifier: '@/components/Button'
    })
  })

  it('the aliases of a tsconfig the nearest one extends apply too, read past comments and trailing commas', () => {
    const context = tree(
      [
        'packages/web/tsconfig.json',
        '{\n  // the base of the repository\n  "extends": "./tsconfig.base.json",\n  "compilerOptions": { "paths": { "@local/*": ["./src/*"], } },\n}'
      ],
      ['packages/web/tsconfig.base.json', '{ "compilerOptions": { "paths": { "@base/*": ["./src/*"] } } }']
    )
    expect(at('@local/x', 'packages/web/src/order.ts', context)).toMatchObject({ reason: 'a tsconfig path alias' })
    expect(at('@base/x', 'packages/web/src/order.ts', context)).toMatchObject({ reason: 'a tsconfig path alias' })
    expect(at('react', 'packages/web/src/order.ts', context)).toEqual({ kind: 'external', specifier: 'react' })
  })

  it('a tsconfig.json that cannot be read leaves every bare specifier under it unverified; a relative import still resolves', () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": [} } }'],
      ['packages/web/src/order.tsx', '']
    )
    expect(at('react', 'packages/web/src/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'tsconfig.json could not be read',
      verifiedBy: 'a tsconfig.json that parses'
    })
    expect(at('./order.tsx', 'packages/web/src/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/order.tsx'
    })
  })
})
