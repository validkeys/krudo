import { describe, expect, it } from 'vitest'
import { goDirs, goModule, resolveGo, resolveImport } from '../src/resolvers.js'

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
  it('routes Go to its resolver', () => {
    expect(resolveImport('go', 'github.com/x/mod/cmd/tool', { go: ctx })).toEqual({ kind: 'path', path: 'cmd/tool' })
  })

  it('a language without a resolver is unverified, and says which resolver would verify it', () => {
    expect(resolveImport('python', 'os', { go: ctx })).toEqual({
      kind: 'unverified',
      reason: 'no resolver yet',
      verifiedBy: 'a python import resolver'
    })
  })
})
