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

  it('a file krudo does not recognise is not a source file: no answer at all', () => {
    expect(extractImports('anything', 'README.md')).toBeUndefined()
  })
})

describe('extractImports (F4): every v1 language gives the same shape', () => {
  const specifiers = (source: string, path: string): ReadonlyArray<[string, number]> => {
    const result = extractImports(source, path)!
    if (result.kind !== 'imports') throw new Error('unverified')
    return result.imports.map((i) => [i.specifier, i.line])
  }

  it('TypeScript: every form of import, each on the line its statement starts on', () => {
    const source = [
      "import 'side-effect'",
      'import def from "pkg-a"',
      "import * as ns from 'pkg-b'",
      "import { a, b as c, type d } from '@scope/pkg-c'",
      "import type { E } from './types.js'",
      "export * from './reexport'",
      'export { x as y } from "../up/file"',
      'export * as ns2 from "pkg-d"',
      'const lazy = () => import("./lazy")',
      "const req = require('../cjs/thing')",
      'import lib = require("./lib")',
      'import {',
      '  one,',
      '  two,',
      "} from './multi'",
      'const s = "import x from \'y\'"',
      '// import commented from "z"',
      'const re = /import\\s+\\w+ from ".*"/'
    ].join('\n')
    const result = extractImports(source, 'src/a.ts')!
    expect(result.kind).toBe('imports')
    if (result.kind !== 'imports') return
    expect(result.parseError).toBe(false)
    expect(result.imports).toEqual([
      { specifier: 'side-effect', line: 1 },
      { specifier: 'pkg-a', line: 2 },
      { specifier: 'pkg-b', line: 3 },
      { specifier: '@scope/pkg-c', line: 4 },
      { specifier: './types.js', line: 5 },
      { specifier: './reexport', line: 6 },
      { specifier: '../up/file', line: 7 },
      { specifier: 'pkg-d', line: 8 },
      { specifier: './lazy', line: 9 },
      { specifier: '../cjs/thing', line: 10 },
      { specifier: './lib', line: 11 },
      { specifier: './multi', line: 12 }
    ])
  })

  it('a .tsx file is TypeScript with JSX; a .jsx, .mjs or .cjs file is JavaScript', () => {
    expect(
      specifiers(
        "import React from 'react'\nexport const X = <T,>(a: T) => <div>{a}</div>\nimport { A } from './a.jsx'\n",
        'src/X.tsx'
      )
    ).toEqual([
      ['react', 1],
      ['./a.jsx', 3]
    ])
    for (const name of ['lib/a.jsx', 'lib/a.mjs', 'lib/a.cjs', 'lib/a.js']) {
      expect(specifiers("const a = require('./rel')\nimport './side'\nexport * from './f'\n", name), name).toEqual([
        ['./rel', 1],
        ['./side', 2],
        ['./f', 3]
      ])
    }
  })

  it('Python: plain imports, aliases, several on one line, and from-imports with the names they bind', () => {
    const source = [
      'import os',
      'import a.b.c',
      'import d as e, f.g',
      'from h.i import j, k as l',
      'from . import m',
      'from .n import o',
      'from ..p import q',
      'from .. import r',
      'from __future__ import annotations',
      'from mod import *',
      '# import commented',
      's = "from x import y"'
    ].join('\n')
    expect(extractImports(source, 'pkg/a.py')).toEqual({
      kind: 'imports',
      parseError: false,
      imports: [
        { specifier: 'os', line: 1 },
        { specifier: 'a.b.c', line: 2 },
        { specifier: 'd', line: 3 },
        { specifier: 'f.g', line: 3 },
        { specifier: 'h.i', line: 4, names: ['j', 'k'] },
        { specifier: '.', line: 5, names: ['m'] },
        { specifier: '.n', line: 6, names: ['o'] },
        { specifier: '..p', line: 7, names: ['q'] },
        { specifier: '..', line: 8, names: ['r'] },
        { specifier: '__future__', line: 9, names: ['annotations'] },
        { specifier: 'mod', line: 10, names: [] }
      ]
    })
  })

  it('Java: a class, a star, a static member and a nested type, as written', () => {
    const source = [
      'package com.example.app;',
      'import java.util.List;',
      'import java.util.*;',
      'import static org.junit.jupiter.api.Assertions.assertEquals;',
      'import com.example.app.service.Order.Inner;',
      '// import commented;',
      'class A {}'
    ].join('\n')
    expect(specifiers(source, 'src/main/java/com/example/app/A.java')).toEqual([
      ['java.util.List', 2],
      ['java.util.*', 3],
      ['org.junit.jupiter.api.Assertions.assertEquals', 4],
      ['com.example.app.service.Order.Inner', 5]
    ])
  })

  it('Kotlin: a class, a star, an alias and a nested type, as written without the alias', () => {
    const source = [
      'package com.example.app',
      'import kotlin.math.PI',
      'import com.example.app.repo.*',
      'import com.example.app.util.slug as s',
      'import com.example.app.service.Order.Inner',
      '// import commented',
      'class A'
    ].join('\n')
    expect(specifiers(source, 'src/main/kotlin/com/example/app/A.kt')).toEqual([
      ['kotlin.math.PI', 2],
      ['com.example.app.repo.*', 3],
      ['com.example.app.util.slug', 4],
      ['com.example.app.service.Order.Inner', 5]
    ])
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
