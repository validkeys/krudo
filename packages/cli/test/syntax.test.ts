import { describe, expect, it } from 'vitest'
import { extractImports, languageOf, languages, sourceFiles } from '../src/syntax.js'

const go = `package domain

import "fmt"
import (
	"os"
	al "github.com/validkeys/plainer-code/internal/code"
	_ "embed"
)

func F() { _ = fmt.Sprint(os.Args, al.X) }
`

const goBroken = `package domain

import "fmt"
import (
	"os"
	al "github.com/x/code"
func F() { _ = al
`

describe('languageOf: the file types krudo knows, by extension', () => {
  it('maps extensions to languages', () => {
    expect(languageOf('a/b.go')).toBe('go')
    expect(languageOf('x.ts')).toBe('ts')
    expect(languageOf('x.tsx')).toBe('ts')
    expect(languageOf('x.mts')).toBe('ts')
    expect(languageOf('x.py')).toBe('python')
    expect(languageOf('X.java')).toBe('java')
    expect(languageOf('x.kt')).toBe('kotlin')
    expect(languageOf('x.rs')).toBeUndefined()
    expect(languageOf('x.md')).toBeUndefined()
    expect(languageOf('go')).toBeUndefined()
  })

  it('every language krudo recognises is listed, in a stable order', () => {
    expect(languages).toEqual(['go', 'ts', 'js', 'python', 'java', 'kotlin'])
  })
})

describe('extractImports (F4): imports with the line they are on', () => {
  it('reads every form of a Go import: single, grouped, aliased, blank', () => {
    const result = extractImports(go, 'pkg/domain/x.go')
    expect(result).toEqual({
      kind: 'imports',
      parseError: false,
      imports: [
        { specifier: 'fmt', line: 3 },
        { specifier: 'os', line: 5 },
        { specifier: 'github.com/validkeys/plainer-code/internal/code', line: 6 },
        { specifier: 'embed', line: 7 }
      ]
    })
  })

  it('a file that does not parse is flagged, and the imports it could read are still given', () => {
    const result = extractImports(goBroken, 'pkg/x.go')!
    expect(result.kind).toBe('imports')
    if (result.kind !== 'imports') return
    expect(result.parseError).toBe(true)
    expect(result.imports.map((i) => i.specifier)).toEqual(['fmt', 'os', 'github.com/x/code'])
  })

  it('a language krudo recognises but has no extractor for yet is unverified, and says what would verify it', () => {
    expect(extractImports('import os\n', 'pkg/a.py')).toEqual({
      kind: 'unverified',
      reason: 'no extractor yet',
      verifiedBy: 'a python import extractor'
    })
    expect(extractImports("import x from './x.js'\n", 'pkg/a.ts')).toMatchObject({
      kind: 'unverified',
      reason: 'no extractor yet'
    })
  })

  it('a file krudo does not recognise is not a source file: no answer at all', () => {
    expect(extractImports('anything', 'README.md')).toBeUndefined()
  })
})

describe('sourceFiles: the files of a tree that krudo can read, in a stable order', () => {
  it('keeps source files, drops the rest, and never descends into dependencies or build output', () => {
    const all = [
      'go.mod',
      'a.go',
      'b_test.go',
      'internal/x.go',
      'internal/y.py',
      'node_modules/pkg/index.js',
      'dist/out.js',
      '.git/config',
      'vendor/golang.org/x/y.go',
      'README.md',
      'krudo/architecture/rules.yaml',
      'web/src/App.tsx'
    ]
    expect(sourceFiles(all)).toEqual(['a.go', 'b_test.go', 'internal/x.go', 'internal/y.py', 'web/src/App.tsx'])
  })

  it('sorts and de-duplicates', () => {
    expect(sourceFiles(['b.go', 'a.go', 'b.go'])).toEqual(['a.go', 'b.go'])
  })
})
