import { describe, expect, it } from 'vitest'
import { type ImportSpec, languages } from '../src/syntax.js'
import {
  type Edge,
  goDirs,
  goModule,
  resolveContext,
  resolveGo,
  resolveImport,
  type PackageConfig,
  type ResolveContext,
  resolveImports,
  resolvePython
} from '../src/resolvers.js'

const ctx = { module: 'github.com/x/mod', dirs: new Set(['internal/code', 'cmd/tool']) }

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
  const context = resolveContext(['x.go', 'cmd/tool/main.go'], (path) =>
    path === 'go.mod' ? 'module github.com/x/mod\n' : undefined
  )

  it('routes Go to its resolver', () => {
    expect(resolveImport('go', 'github.com/x/mod/cmd/tool', 'x.go', context)).toEqual({
      kind: 'path',
      path: 'cmd/tool'
    })
  })

  it('every language krudo reads has a resolver: none answers "no resolver yet"', () => {
    for (const language of languages) {
      expect(resolveImport(language, 'zzz', 'f', context), language).not.toMatchObject({ reason: 'no resolver yet' })
    }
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

  it('a backslash in a path value and a // that is a value are kept, not read as escapes or comments', () => {
    // The JSON text ./src/a\\\\b/* unescapes to a target of ./src/a\\b/*: the backslashes survive the
    // reader, so the alias places @win/x on the file of the tree at that exact path.
    const context = tree(
      [
        'packages/web/tsconfig.json',
        '{ "compilerOptions": { "paths": { "@win/*": ["./src/a\\\\\\\\b/*"], "//not-a-comment": ["./src/lib/*"] } } }'
      ],
      ['packages/web/src/a\\\\b/x.ts', '']
    )
    expect(at('@win/x', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/a\\\\b/x.ts'
    })
    // A pattern key starting with // is a key, not a comment: a bare import it matches stays
    // unverified as an alias, not external, so the key survived the comment stripper.
    const onlySlash = tree([
      'packages/web/tsconfig.json',
      '{ "compilerOptions": { "paths": { "//not-a-comment": ["./src/lib/*"] } } }'
    ])
    expect(at('//not-a-comment', 'packages/web/src/app/order.ts', onlySlash)).toEqual({
      kind: 'unverified',
      reason: 'a tsconfig path alias',
      verifiedBy: 'a tsconfig paths resolver'
    })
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

describe('resolveImports: a template prefix places the directory it names', () => {
  const placed = (spec: ImportSpec, file: string): ReadonlyArray<Edge> => resolveImports('ts', spec, file, tree())

  it('the tree has files under the prefix: one edge at the directory it names', () => {
    expect(placed({ specifier: './app/', line: 3, prefix: true }, 'src/order.ts')).toEqual([
      { specifier: './app/', line: 3, resolution: { kind: 'path', path: 'src/app' } }
    ])
  })

  it('nothing under the prefix: unverified, and a file under it is what would verify it', () => {
    expect(placed({ specifier: './nowhere/', line: 3, prefix: true }, 'src/app/order.ts')).toEqual([
      {
        specifier: './nowhere/',
        line: 3,
        resolution: {
          kind: 'unverified',
          reason: 'file not found',
          verifiedBy: 'a file under src/app/nowhere under the krudo root'
        }
      }
    ])
  })

  it('a prefix edge is always exactly one edge: no second edges, no names walk', () => {
    expect(placed({ specifier: './app/', line: 3, prefix: true }, 'src/order.ts')).toHaveLength(1)
    expect(placed({ specifier: './nowhere/', line: 3, prefix: true }, 'src/app/order.ts')).toHaveLength(1)
  })

  it('an import without the prefix flag goes through the file resolver unchanged', () => {
    // No file of the tree is named `src/app/app` or sits at its index, so the plain specifier is unverified as before.
    expect(placed({ specifier: './app/', line: 3 }, 'src/app/order.ts')).toEqual([
      {
        specifier: './app/',
        line: 3,
        resolution: {
          kind: 'unverified',
          reason: 'file not found',
          verifiedBy: 'a file at src/app/app under the krudo root'
        }
      }
    ])
    // A plain specifier naming a directory still resolves to its index file, as before.
    expect(placed({ specifier: './util/', line: 3 }, 'src/app/order.ts')).toEqual([
      { specifier: './util/', line: 3, resolution: { kind: 'path', path: 'src/app/util/index.ts' } }
    ])
  })
})

describe('the tsconfig a file reads: extends through arrays, packages and cycles', () => {
  /** A tree of one tsconfig chain, with a package `extends` resolved in memory: never the disk, never tmp dirs. */
  const chain = (configs: ReadonlyArray<[path: string, text: string]>, packageConfig?: PackageConfig): ResolveContext =>
    resolveContext(
      [...tsFiles, ...configs.map(([path]) => path)],
      (path) => configs.find(([at]) => at === path)?.[1],
      packageConfig
    )

  it('extends as an array: each parent in turn contributes its aliases to the child', () => {
    const context = chain([
      ['packages/web/tsconfig.json', '{ "extends": ["./base.json", "./strict.json"], }'],
      ['packages/web/base.json', '{ "compilerOptions": { "paths": { "@base/*": ["./src/*"] } } }'],
      ['packages/web/strict.json', '{ "compilerOptions": { "paths": { "strict": ["./src/strict.ts"] } } }']
    ])
    expect(at('@base/widget', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'a tsconfig path alias',
      verifiedBy: 'a tsconfig paths resolver'
    })
    expect(at('strict', 'packages/web/src/app/order.ts', context)).toMatchObject({ reason: 'a tsconfig path alias' })
  })

  it('two parents each declaring a baseUrl: the later parent wins, as TypeScript merges an extends array', () => {
    const context = chain([
      [
        'packages/web/tsconfig.json',
        '{ "extends": ["./first.json", "./second.json"], "compilerOptions": { "paths": { "@app/*": ["./app/*"] } } }'
      ],
      ['packages/web/first.json', '{ "compilerOptions": { "baseUrl": "./first" } }'],
      ['packages/web/second.json', '{ "compilerOptions": { "baseUrl": "./src" } }'],
      ['packages/web/src/app/order.ts', '']
    ])
    // The child's target resolves under the later parent's baseUrl: src/app/order.ts, not first/app/order.ts.
    expect(at('@app/order', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/order.ts'
    })
  })

  it('a package extends is followed through the injected resolution of node_modules', () => {
    const context = chain([['packages/web/tsconfig.json', '{ "extends": "tsconfig-p/base.json" }']], (specifier) =>
      specifier === 'tsconfig-p/base.json'
        ? {
            path: '/virtual/node_modules/tsconfig-p/base.json',
            text: '{ "compilerOptions": { "paths": { "@pkg/*": ["./src/*"] } } }'
          }
        : undefined
    )
    expect(at('@pkg/widget', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'a tsconfig path alias',
      verifiedBy: 'a tsconfig paths resolver'
    })
  })

  it('a package extends that cannot be resolved is absent: the child stands alone, nothing else matches', () => {
    const context = chain(
      [
        [
          'packages/web/tsconfig.json',
          '{ "extends": "tsconfig-p/base.json", "compilerOptions": { "paths": { "@own/*": ["./src/*"] } } }'
        ]
      ],
      () => undefined
    )
    expect(at('@pkg/widget', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'external',
      specifier: '@pkg/widget'
    })
    expect(at('@own/widget', 'packages/web/src/app/order.ts', context)).toMatchObject({
      reason: 'a tsconfig path alias'
    })
    expect(at('react', 'packages/web/src/app/order.ts', context)).toEqual({ kind: 'external', specifier: 'react' })
  })

  it('a cycle of extends stops: the resolution completes, and the alias each config declares is detected', () => {
    const context = chain([
      [
        'packages/a/tsconfig.json',
        '{ "extends": "./tsconfig.b.json", "compilerOptions": { "paths": { "@a/*": ["./src/*"] } } }'
      ],
      [
        'packages/a/tsconfig.b.json',
        '{ "extends": "./tsconfig.json", "compilerOptions": { "paths": { "@b/*": ["./src/*"] } } }'
      ]
    ])
    expect(at('@a/x', 'packages/a/src/app/order.ts', context)).toMatchObject({ reason: 'a tsconfig path alias' })
    expect(at('@b/x', 'packages/a/src/app/order.ts', context)).toMatchObject({ reason: 'a tsconfig path alias' })
  })

  it('a parent that cannot be read makes the whole chain unreadable: every bare specifier under the child is unverified', () => {
    const context = chain([
      [
        'packages/web/tsconfig.json',
        '{ "extends": "./base.json", "compilerOptions": { "paths": { "@own/*": ["./src/*"] } } }'
      ],
      ['packages/web/base.json', '{ "compilerOptions": { "paths": { "@base/*": [ } }']
    ])
    expect(at('@own/widget', 'packages/web/src/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'tsconfig.json could not be read',
      verifiedBy: 'a tsconfig.json that parses'
    })
    expect(at('react', 'packages/web/src/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'tsconfig.json could not be read',
      verifiedBy: 'a tsconfig.json that parses'
    })
  })
})

describe('a bare alias resolves to the file its target names', () => {
  it('a wildcard target places the specifier on the file it names, when that file is in the tree', () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@app/*": ["./src/app/*"] } } }'],
      ['packages/web/src/app/order.ts', '']
    )
    expect(resolveImport('ts', '@app/order', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/order.ts'
    })
  })

  it('an exact target, one with no star, names its one file', () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "paths": { "utils": ["./src/app/util/index.ts"] } } }'],
      ['packages/web/src/app/util/index.ts', '']
    )
    expect(at('utils', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/util/index.ts'
    })
  })

  it('the targets are tried in order: the first whose file is in the tree wins', () => {
    const context = tree(
      [
        'packages/web/tsconfig.json',
        '{ "compilerOptions": { "paths": { "@one/*": ["./src/missing/*", "./src/lib/*"] } } }'
      ],
      ['packages/web/src/lib/widget.ts', '']
    )
    expect(at('@one/widget', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/lib/widget.ts'
    })
  })

  it('a baseUrl with no paths places a bare import under itself', () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "baseUrl": "./src" } }'],
      ['packages/web/src/app/order.ts', ''],
      ['packages/web/x.ts', '']
    )
    expect(at('app/order', 'packages/web/x.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/order.ts'
    })
  })

  it('paths are tried before baseUrl, and baseUrl still places what no path does', () => {
    const context = tree(
      [
        'packages/web/tsconfig.json',
        // The target is written against the baseUrl: ./app/* is src/app/*.
        '{ "compilerOptions": { "baseUrl": "./src", "paths": { "@/*": ["./app/*"] } } }'
      ],
      ['packages/web/src/app/order.ts', ''],
      ['packages/web/src/lib/widget.ts', '']
    )
    expect(at('@/order', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/order.ts'
    })
    expect(at('lib/widget', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/lib/widget.ts'
    })
  })

  it('a target is joined to the baseUrl it is written against, not to the directory that declared it', () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "baseUrl": "./src", "paths": { "@app/*": ["app/*"] } } }'],
      ['packages/web/src/app/deep/x.ts', '']
    )
    expect(at('@app/deep/x', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/deep/x.ts'
    })
  })

  it('a target that climbs out of the krudo root is unverified, naming the target', () => {
    // Three levels up from packages/web is one past the krudo root.
    const context = tree([
      'packages/web/tsconfig.json',
      '{ "compilerOptions": { "paths": { "@out/*": ["../../../outside/*"] } } }'
    ])
    const resolution = resolveImport('ts', '@out/x', 'packages/web/src/app/order.ts', context)
    expect(resolution).toMatchObject({ kind: 'unverified' })
    if (resolution.kind === 'unverified') expect(resolution.reason).toContain('outside')
  })

  it('a pattern with two stars is skipped, and a one-star sibling of the same config still resolves', () => {
    const context = tree(
      [
        'packages/web/tsconfig.json',
        '{ "compilerOptions": { "paths": { "@we*rd*": ["./src/*"], "@ok/*": ["./src/*"] } } }'
      ],
      ['packages/web/src/x.ts', '']
    )
    expect(at('@wexrdy', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'external',
      specifier: '@wexrdy'
    })
    expect(at('@ok/x', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/x.ts'
    })
  })

  it('a matched alias whose target file is absent from the tree stays unverified, as before', () => {
    const context = tree([
      'packages/web/tsconfig.json',
      '{ "compilerOptions": { "paths": { "@gone/*": ["./src/nowhere/*"] } } }'
    ])
    expect(at('@gone/x', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'unverified',
      reason: 'a tsconfig path alias',
      verifiedBy: 'a tsconfig paths resolver'
    })
  })

  it('a baseUrl places the specifier whose every path target missed', () => {
    const context = tree(
      [
        'packages/web/tsconfig.json',
        '{ "compilerOptions": { "baseUrl": "./src", "paths": { "app/*": ["./missing/*"] } } }'
      ],
      ['packages/web/src/app/order.ts', '']
    )
    expect(at('app/order', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/order.ts'
    })
  })

  it('a query or a fragment on an aliased bare import is not part of it', () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/app/*"] } } }'],
      ['packages/web/src/app/img.svg', '']
    )
    expect(at('@/img.svg', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/img.svg'
    })
    expect(at('@/img.svg?url', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/img.svg'
    })
    expect(at('@/img.svg#hash', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/img.svg'
    })
  })

  it("a child redeclaring a parent pattern replaces it, and its baseUrl overrides the parent's", () => {
    // Targets are written against the baseUrl in effect: the child's ./src, so ./app/* is src/app/*.
    // The parent's target is written so that, were the child's entry not to replace it, the import
    // would land on the parent's file — which is in the tree.
    const context = tree(
      [
        'packages/web/tsconfig.json',
        '{ "extends": "./tsconfig.base.json", "compilerOptions": { "baseUrl": "./src", "paths": { "@app/*": ["./app/*"] } } }'
      ],
      [
        'packages/web/tsconfig.base.json',
        '{ "compilerOptions": { "baseUrl": "./src/parent", "paths": { "@app/*": ["./parent/*"] } } }'
      ],
      ['packages/web/src/app/order.ts', ''],
      ['packages/web/src/parent/order.ts', ''],
      ['packages/web/src/deep/x.ts', '']
    )
    expect(at('@app/order', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/app/order.ts'
    })
    expect(at('deep/x', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/deep/x.ts'
    })
  })

  it("a target with two stars is skipped, its pattern's sibling target still places", () => {
    const context = tree(
      ['packages/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@two/*": ["./src/*/*", "./src/lib/*"] } } }'],
      ['packages/web/src/lib/widget.ts', '']
    )
    expect(at('@two/widget', 'packages/web/src/app/order.ts', context)).toEqual({
      kind: 'path',
      path: 'packages/web/src/lib/widget.ts'
    })
  })
})

// ---------------------------------------------------------------------------
// Python (decision 26)
// ---------------------------------------------------------------------------

const pyFiles = [
  'app/__init__.py',
  'app/db.py',
  'app/models/__init__.py',
  'app/models/order.py',
  'app/service/__init__.py',
  'app/service/api.py',
  'src/lib/__init__.py',
  'src/lib/util.py',
  'tests/app/db.py',
  'setup.py'
]

const py = (...files: ReadonlyArray<string>): ResolveContext =>
  resolveContext(files.length > 0 ? files : pyFiles, () => undefined)

const inPython = (specifier: string, file = 'app/service/api.py', context = py()): unknown =>
  resolvePython(specifier, file, context)

describe('resolvePython: dotted and relative modules', () => {
  it('the longest dotted prefix that is a module or a package, wherever its source root is: its file, or its directory', () => {
    expect(inPython('app.db')).toEqual({ kind: 'path', path: 'app/db.py' })
    expect(inPython('app.models')).toEqual({ kind: 'path', path: 'app/models' })
    expect(inPython('app.models.order')).toEqual({ kind: 'path', path: 'app/models/order.py' })
    expect(inPython('app.models.order.Line')).toEqual({ kind: 'path', path: 'app/models/order.py' })
    expect(inPython('src.lib.util')).toEqual({ kind: 'path', path: 'src/lib/util.py' })
    expect(inPython('lib.util')).toEqual({ kind: 'path', path: 'src/lib/util.py' })
    expect(inPython('setup')).toEqual({ kind: 'path', path: 'setup.py' })
  })

  it('the standard library and a third-party package are external, kept as written', () => {
    expect(inPython('os')).toEqual({ kind: 'external', specifier: 'os' })
    expect(inPython('os.path')).toEqual({ kind: 'external', specifier: 'os.path' })
    expect(inPython('numpy.linalg')).toEqual({ kind: 'external', specifier: 'numpy.linalg' })
    expect(inPython('__future__')).toEqual({ kind: 'external', specifier: '__future__' })
  })

  it('a relative import resolves against the file: its own package, one level up per dot beyond the first', () => {
    expect(inPython('.')).toEqual({ kind: 'path', path: 'app/service' })
    expect(inPython('..')).toEqual({ kind: 'path', path: 'app' })
    expect(inPython('...')).toEqual({ kind: 'path', path: '.' })
    expect(inPython('..models')).toEqual({ kind: 'path', path: 'app/models' })
    expect(inPython('..db')).toEqual({ kind: 'path', path: 'app/db.py' })
    expect(inPython('..models.order')).toEqual({ kind: 'path', path: 'app/models/order.py' })
    expect(inPython('.helpers')).toEqual({
      kind: 'unverified',
      reason: 'module not found',
      verifiedBy: 'a module at app/service/helpers under the krudo root'
    })
  })

  it('several modules of one name: the one outside a test directory, then the shallowest, then the first in sort order', () => {
    expect(inPython('app.db')).toEqual({ kind: 'path', path: 'app/db.py' })
    expect(inPython('db')).toEqual({ kind: 'path', path: 'app/db.py' })
    expect(inPython('a.x', 'x.py', py('lib/a/x.py', 'src/a/x.py'))).toEqual({ kind: 'path', path: 'lib/a/x.py' })
    expect(inPython('a.x', 'x.py', py('b/a/x.py', 'a/a/x.py'))).toEqual({ kind: 'path', path: 'a/a/x.py' })
  })
})

describe('the edges one Python import stands for', () => {
  const shape = (specifier: string, line: number, names: ReadonlyArray<string>, file: string, context = py()) =>
    resolveImports('python', { specifier, line, names }, file, context).map((edge) => [
      edge.specifier,
      edge.line,
      edge.resolution.kind === 'path' ? edge.resolution.path : edge.resolution.kind
    ])

  it('`from M import a, b` gives M and each name that is a module of it; a name that is not one adds nothing', () => {
    expect(shape('app', 3, ['db', 'models', 'nothing'], 'x.py')).toEqual([
      ['app', 3, 'app'],
      ['app.db', 3, 'app/db.py'],
      ['app.models', 3, 'app/models']
    ])
  })

  it('relative: a sibling or a parent package module', () => {
    expect(shape('.', 5, ['api', 'nothing'], 'app/service/__init__.py')).toEqual([
      ['.', 5, 'app/service'],
      ['.api', 5, 'app/service/api.py']
    ])
    expect(shape('..models', 2, ['order'], 'app/service/api.py')).toEqual([
      ['..models', 2, 'app/models'],
      ['..models.order', 2, 'app/models/order.py']
    ])
  })

  it('the names of a module krudo did not place add nothing, and another language has one edge per import', () => {
    expect(shape('os', 1, ['path'], 'x.py')).toEqual([['os', 1, 'external']])
    expect(shape('.nowhere', 1, ['x'], 'x.py')).toEqual([['.nowhere', 1, 'unverified']])
    expect(
      resolveImports('ts', { specifier: './a.js', line: 2 }, 'src/b.ts', tree()).map((edge) => edge.specifier)
    ).toEqual(['./a.js'])
  })
})

// ---------------------------------------------------------------------------
// Java and Kotlin (decision 26)
// ---------------------------------------------------------------------------

const jvmFiles = [
  'app/src/main/java/com/example/app/App.java',
  'app/src/main/java/com/example/app/service/OrderService.java',
  'app/src/test/java/com/example/app/service/OrderServiceTest.java',
  'app/src/main/kotlin/com/example/app/model/Cart.kt',
  'lib/src/main/java/com/example/lib/Util.java',
  'lib/src/main/java/com/example/lib/internal/Secret.java',
  'tests/java/com/example/lib/Util.java'
]

const jvm = (): ResolveContext => resolveContext(jvmFiles, () => undefined)

const inJvm = (
  language: 'java' | 'kotlin',
  specifier: string,
  file = 'app/src/main/java/com/example/app/App.java'
): unknown => resolveImport(language, specifier, file, jvm())

describe('resolveJvm: a type by the end of its path, a package by its directory', () => {
  it('a class is its file, in Java or in Kotlin, under whichever source root', () => {
    expect(inJvm('java', 'com.example.app.service.OrderService')).toEqual({
      kind: 'path',
      path: 'app/src/main/java/com/example/app/service/OrderService.java'
    })
    expect(inJvm('java', 'com.example.app.model.Cart')).toEqual({
      kind: 'path',
      path: 'app/src/main/kotlin/com/example/app/model/Cart.kt'
    })
    expect(inJvm('java', 'com.example.lib.Util')).toEqual({
      kind: 'path',
      path: 'lib/src/main/java/com/example/lib/Util.java'
    })
    expect(inJvm('kotlin', 'com.example.lib.internal.Secret', 'App.kt')).toEqual({
      kind: 'path',
      path: 'lib/src/main/java/com/example/lib/internal/Secret.java'
    })
  })

  it('a nested type or a static member names the class it sits in', () => {
    expect(inJvm('java', 'com.example.app.service.OrderService.Builder')).toEqual({
      kind: 'path',
      path: 'app/src/main/java/com/example/app/service/OrderService.java'
    })
    expect(inJvm('java', 'com.example.lib.Util.toHexString')).toEqual({
      kind: 'path',
      path: 'lib/src/main/java/com/example/lib/Util.java'
    })
  })

  it('a star import is the package directory', () => {
    expect(inJvm('java', 'com.example.app.service.*')).toEqual({
      kind: 'path',
      path: 'app/src/main/java/com/example/app/service'
    })
    expect(inJvm('kotlin', 'com.example.lib.*')).toEqual({ kind: 'path', path: 'lib/src/main/java/com/example/lib' })
  })

  it('a library is external, kept as written: the JDK, a framework, a package the tree does not hold', () => {
    expect(inJvm('java', 'java.util.List')).toEqual({ kind: 'external', specifier: 'java.util.List' })
    expect(inJvm('java', 'java.util.*')).toEqual({ kind: 'external', specifier: 'java.util.*' })
    expect(inJvm('java', 'org.junit.jupiter.api.Test')).toEqual({
      kind: 'external',
      specifier: 'org.junit.jupiter.api.Test'
    })
    expect(inJvm('kotlin', 'kotlin.math.PI')).toEqual({ kind: 'external', specifier: 'kotlin.math.PI' })
    expect(inJvm('kotlin', 'com.example.app.nowhere.*')).toEqual({
      kind: 'external',
      specifier: 'com.example.app.nowhere.*'
    })
  })

  it('the same class in a main and a test source root: the one outside a test directory', () => {
    expect(inJvm('java', 'com.example.lib.Util')).toEqual({
      kind: 'path',
      path: 'lib/src/main/java/com/example/lib/Util.java'
    })
    expect(inJvm('java', 'Util')).toEqual({ kind: 'path', path: 'lib/src/main/java/com/example/lib/Util.java' })
  })
})

describe('a star import finds the package its files declare', () => {
  const withText = (texts: Record<string, string>): ResolveContext =>
    resolveContext(Object.keys(texts), (path) => texts[path])
  const ORDER = 'src/internal/domain/Order.kt'

  it('wherever the source root sits: the directory of the files that declare that package', () => {
    const context = withText({
      'src/internal/storage/Repo.kt': 'package com.x.repo.internal.storage\n\nclass Repo\n',
      'src/internal/domain/Order.kt':
        'package com.x.repo.internal.domain\n\nimport com.x.repo.internal.storage.*\n\nclass Order\n'
    })
    expect(resolveImport('kotlin', 'com.x.repo.internal.storage.*', ORDER, context)).toEqual({
      kind: 'path',
      path: 'src/internal/storage'
    })
    expect(resolveImport('kotlin', 'com.x.repo.internal.nowhere.*', ORDER, context)).toEqual({
      kind: 'external',
      specifier: 'com.x.repo.internal.nowhere.*'
    })
    expect(resolveImport('kotlin', 'internal.storage.*', ORDER, context)).toEqual({
      kind: 'external',
      specifier: 'internal.storage.*'
    })
  })

  it('a commented-out package is not the package, and a file that cannot be read falls back to its path', () => {
    const context = withText({
      'src/java/com/x/y/Store.java': '// package com.x.old;\npackage com.x.y;\n\npublic class Store {}\n',
      'src/java/com/x/y/Order.java':
        'package com.x.y;\n\nimport static com.x.y.Store.sharedInstance;\n\npublic class Order {}\n'
    })
    expect(resolveImport('java', 'com.x.y.*', 'src/java/com/x/y/Order.java', context)).toEqual({
      kind: 'path',
      path: 'src/java/com/x/y'
    })
    expect(resolveImport('java', 'com.x.old.*', 'src/java/com/x/y/Order.java', context)).toEqual({
      kind: 'external',
      specifier: 'com.x.old.*'
    })
    // Unreadable files: the end of the path still names the package.
    const unreadable = resolveContext(['src/java/com/x/y/Store.java'], () => undefined)
    expect(resolveImport('java', 'com.x.y.*', 'src/java/com/x/y/Order.java', unreadable)).toEqual({
      kind: 'path',
      path: 'src/java/com/x/y'
    })
  })
})
