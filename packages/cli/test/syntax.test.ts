import { describe, expect, it } from 'vitest'
import {
  assertNameLeaf,
  extractDeclarations,
  extractImports,
  languageOf,
  languages,
  parseTree,
  queryTree,
  sourceFiles,
  unsupportedExtensions
} from '../src/syntax.js'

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

const goDeclarations = `package domain

// Greet says hello.
func Greet(name string) string { return "hi " + name }

type Speaker struct {
	Named string
}

func (s Speaker) Speak() string { return s.Named }

type Namer interface {
	Name() string
}

type Count = int

type Id uint8

const (
	MaxTries = 3
	Prefix   = "krudo"
)
`

const pythonDeclarations = `import os

MAX_RETRIES = 3
_default = os.environ.get("X", "y")
API_BASE = "https://example.com"

class Client:
    def get(self, path):
        LOCAL = 1
        return path

def fetch(url):
    return url
`

const javaDeclarations = `package com.example.app;

import java.util.List;

public final class Order {
    private static final int MAX_ITEMS = 10;
    private String name;

    public String getName() { return name; }
}

interface Named {
    String name();
}
`

const kotlinDeclarations = `package com.example.app

import java.util.List

const val MAX_DEPTH = 4

class Tree : Named {
    override fun name(): String = "tree"

    fun depth(): Int = 0
}

interface Named {
    fun name(): String
}

fun fromNodes(nodes: List<String>): Int = nodes.size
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
      listShort: undefined,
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
      listShort: undefined,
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

describe('a whole import list: a file is unverified only where the list may be short', () => {
  const shape = (source: string, path: string) => {
    const result = extractImports(source, path)!
    if (result.kind !== 'imports') throw new Error('unverified')
    const { parseError, listShort } = result
    return { parseError, listShort }
  }
  const whole = { parseError: expect.any(Boolean), listShort: undefined }

  it('an error after the imports that holds no import leaves the list whole, and the file is still flagged', () => {
    const lateNoImport = "import a from './a.js'\nimport b from 'pkg-b'\n\nconst x = = 1\n"
    expect(shape(lateNoImport, 'src/a.ts')).toEqual({ parseError: true, listShort: undefined })
    expect(shape('import "fmt"\n\nfunc F() { _ = fmt.Sprint(\n', 'x.go')).toEqual({
      parseError: true,
      listShort: undefined
    })
    expect(shape('import os\n\ndef f(:\n', 'x.py')).toEqual({ parseError: true, listShort: undefined })
  })

  it('an error that holds an import leaves the list short, and says a grammar would verify it', () => {
    const grammar = { reason: 'parse error', verifiedBy: 'a ts grammar that parses this file' }
    // An unclosed call swallows the import after it.
    expect(shape("const a = require('./x'\nimport d from './esm.js'\n", 'a.ts')).toEqual({
      parseError: true,
      listShort: grammar
    })
    // An import type that carries type arguments, which tree-sitter-typescript 0.23.2 cannot read: a module krudo did not place, after the imports.
    expect(shape("import a from './a.js'\n\nf<typeof import('./m')>()\n", 'a.ts')).toEqual({
      parseError: true,
      listShort: grammar
    })
    // The same with a member that takes type arguments, at the top of the file: the error covers everything.
    expect(
      shape(
        "import a from './a.js'\nconst run = async (): Promise<import('./verb.js').X<Y>> => {\n  return {} as never\n}\n",
        'a.ts'
      )
    ).toEqual({ parseError: true, listShort: grammar })
    expect(shape('import "fmt"\nimport\n', 'x.go')).toEqual({
      parseError: true,
      listShort: { reason: 'parse error', verifiedBy: 'a go grammar that parses this file' }
    })
    expect(shape('import os\nimport a.\n', 'x.py')).toEqual({
      parseError: true,
      listShort: { reason: 'parse error', verifiedBy: 'a python grammar that parses this file' }
    })
  })

  it('an import that names no module leaves the list short with no parse error, and says what would name it', () => {
    const named = { reason: 'an import names no module', verifiedBy: 'a module written where the import is' }
    // A dynamic import of a variable, a require of one.
    expect(shape("import a from './ok.js'\nconst m = await import(name)\n", 'a.ts')).toEqual({
      parseError: false,
      listShort: named
    })
    expect(shape("const a = require('./ok')\nconst b = require(name)\n", 'a.js')).toEqual({
      parseError: false,
      listShort: named
    })
    // A module that is not a string literal is a parse error that holds an import.
    expect(shape("import a from './ok.js'\nimport b from ./broken\n", 'a.ts')).toEqual({
      parseError: true,
      listShort: { reason: 'parse error', verifiedBy: 'a ts grammar that parses this file' }
    })
    expect(shape('package a\n\nimport ;\n\nclass B\n', 'A.kt')).toEqual({
      parseError: true,
      listShort: { reason: 'parse error', verifiedBy: 'a kotlin grammar that parses this file' }
    })
    expect(shape('import a.b.C;\nimport ;\n', 'A.java')).toEqual({
      parseError: true,
      listShort: { reason: 'parse error', verifiedBy: 'a java grammar that parses this file' }
    })
  })

  it('a comment or a string holding the word is not an import, in a file that parses or one that does not', () => {
    expect(shape("import a from './a.js'\n// import b from './b.js'\nconst s = 'import c'\n", 'a.ts')).toEqual(whole)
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
      'web/src/App.tsx',
      '.venv/lib/site-packages/pkg/__init__.py',
      'venv/lib/x.py',
      '__pycache__/y.cpython-313.pyc',
      'docs/__pycache__/x.py',
      'target/classes/Maven/x.java',
      'internal/target/x.go'
    ]
    // `target` and `build` are source directory names too: a tree leaves them to its .gitignore.
    expect(sourceFiles(all)).toEqual([
      'a.go',
      'b_test.go',
      'internal/target/x.go',
      'internal/x.go',
      'internal/y.py',
      'target/classes/Maven/x.java',
      'web/src/App.tsx'
    ])
  })

  it('sorts and de-duplicates', () => {
    expect(sourceFiles(['b.go', 'a.go', 'b.go'])).toEqual(['a.go', 'b.go'])
  })
})

describe('extractDeclarations: names, kinds and lines per language', () => {
  it('go: a func, a method, a struct, an interface, types and a const block, each on the line of its name token', () => {
    expect(extractDeclarations(goDeclarations, 'pkg/domain/x.go')).toEqual([
      { name: 'Greet', kind: 'function', line: 4 },
      { name: 'Speaker', kind: 'class', line: 6 },
      { name: 'Speak', kind: 'method', line: 10 },
      { name: 'Namer', kind: 'interface', line: 12 },
      { name: 'Count', kind: 'type', line: 16 },
      { name: 'Id', kind: 'type', line: 18 },
      { name: 'MaxTries', kind: 'constant', line: 21 },
      { name: 'Prefix', kind: 'constant', line: 22 }
    ])
  })

  it('python: functions, classes and module-level ALL_CAPS constants only', () => {
    expect(extractDeclarations(pythonDeclarations, 'pkg/client.py')).toEqual([
      { name: 'MAX_RETRIES', kind: 'constant', line: 3 },
      { name: 'API_BASE', kind: 'constant', line: 5 },
      { name: 'Client', kind: 'class', line: 7 },
      { name: 'get', kind: 'function', line: 8 },
      { name: 'fetch', kind: 'function', line: 12 }
    ])
  })

  it('java: a class, a static final field, methods and an interface method', () => {
    expect(extractDeclarations(javaDeclarations, 'src/main/java/com/example/app/Order.java')).toEqual([
      { name: 'Order', kind: 'class', line: 5 },
      { name: 'MAX_ITEMS', kind: 'constant', line: 6 },
      { name: 'getName', kind: 'method', line: 9 },
      { name: 'Named', kind: 'interface', line: 12 },
      { name: 'name', kind: 'method', line: 13 }
    ])
  })

  it('kotlin: a const val, a class, methods in a class body, an interface and a top-level fun', () => {
    expect(extractDeclarations(kotlinDeclarations, 'src/main/kotlin/com/example/app/Tree.kt')).toEqual([
      { name: 'MAX_DEPTH', kind: 'constant', line: 5 },
      { name: 'Tree', kind: 'class', line: 7 },
      { name: 'name', kind: 'method', line: 8 },
      { name: 'depth', kind: 'method', line: 10 },
      { name: 'Named', kind: 'interface', line: 13 },
      { name: 'name', kind: 'method', line: 14 },
      { name: 'fromNodes', kind: 'function', line: 17 }
    ])
  })
})

describe('grammar smoke: every declaration query really captures on a trivial file', () => {
  it('go', () => {
    expect(extractDeclarations('func One() {}\n', 'x.go')!.length).toBeGreaterThanOrEqual(1)
  })

  it('python', () => {
    expect(extractDeclarations('def one():\n    pass\n', 'x.py')!.length).toBeGreaterThanOrEqual(1)
  })

  it('java', () => {
    expect(extractDeclarations('class A {}\n', 'A.java')!.length).toBeGreaterThanOrEqual(1)
  })

  it('kotlin', () => {
    expect(extractDeclarations('fun one() = 1\n', 'a.kt')!.length).toBeGreaterThanOrEqual(1)
  })
})

describe('extractDeclarations: the one surface the symbol table calls', () => {
  it('the go fixture reads the same rows through the exported surface', () => {
    expect(extractDeclarations(goDeclarations, 'pkg/domain/x.go')).toEqual([
      { name: 'Greet', kind: 'function', line: 4 },
      { name: 'Speaker', kind: 'class', line: 6 },
      { name: 'Speak', kind: 'method', line: 10 },
      { name: 'Namer', kind: 'interface', line: 12 },
      { name: 'Count', kind: 'type', line: 16 },
      { name: 'Id', kind: 'type', line: 18 },
      { name: 'MaxTries', kind: 'constant', line: 21 },
      { name: 'Prefix', kind: 'constant', line: 22 }
    ])
  })

  it('a file krudo does not read gives no answer; a language without a declaration query gives an empty one', () => {
    expect(extractDeclarations(goDeclarations, 'README.md')).toBeUndefined()
    expect(extractDeclarations('export const one = 1\n', 'src/a.ts')).toEqual([])
    expect(extractDeclarations('const a = require("./b")\n', 'src/a.js')).toEqual([])
  })

  it('the file types krudo reads no symbols of are listed with a diagnostic, and give no answer', () => {
    expect(extractDeclarations('<template><div /></template>\n', 'src/App.vue')).toBeUndefined()
    expect(extractDeclarations('<script>let a = 1</script>\n', 'src/App.svelte')).toBeUndefined()
    expect(unsupportedExtensions['.vue']).toMatch(/no grammar/)
    expect(unsupportedExtensions['.svelte']).toMatch(/no grammar/)
    expect(unsupportedExtensions['.astro']).toMatch(/no grammar/)
  })

  it('a @name capture that is not a leaf is a query bug: assertNameLeaf names the query and the node', () => {
    const bad = '(function_declaration) @name'
    const parsed = parseTree(goDeclarations, 'pkg/domain/x.go')!
    const [match] = queryTree(parsed, bad)
    const node = match!.captures[0]!.node
    expect(node.type).toBe('function_declaration')
    expect(() => assertNameLeaf(node, bad)).toThrowError(/function_declaration/)
    try {
      assertNameLeaf(node, bad)
    } catch (error) {
      expect((error as Error).message).toContain(bad)
    }
  })
})
