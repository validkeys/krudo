import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Rules, parseRules } from '../src/archrules.js'
it("a config that cannot be loaded says where: the loader's detail follows its first line", () => {
  // The real binary refuses a file with a syntax error; vitest's own loader reads it, so the wording is checked here.
  expect(
    configUnloadable(
      new Error(
        'could not load krudo.config.ts: Transform failed with 1 error:\n/x/krudo.config.ts:1:31: ERROR: Syntax error "n"'
      )
    )
  ).toBe(
    'krudo.config.ts could not be loaded: could not load krudo.config.ts: Transform failed with 1 error:\n  /x/krudo.config.ts:1:31: ERROR: Syntax error "n"'
  )
  expect(configUnloadable('plain')).toBe('krudo.config.ts could not be loaded: plain')
})
import { coverageLine } from '../src/codefacts.js'
import {
  configUnloadable,
  evaluate,
  factsOf,
  ruleLint,
  type RuleLintResult,
  ruleLintVerb,
  type FileFacts,
  treeAt,
  type Tree,
  workingTree
} from '../src/rulelint.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mustRules = (text: string): Rules => {
  const parsed = parseRules(text)
  if (!parsed.ok) throw new Error(parsed.reasons.join('\n'))
  return parsed.rules
}

const rules = mustRules(`version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage", "github.com/sirupsen/logrus"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
      - targets: ["internal/rpc"]
        severity: warning
        rationale: The domain does not know the transport.
        remediation: Move the call behind a port.
`)

type Import = [specifier: string, line: number, kind: 'path' | 'external' | 'unverified', value: string]

const facts = (path: string, imports: ReadonlyArray<Import>, parseError = false): FileFacts => {
  const language = path.endsWith('.py') ? 'python' : path.endsWith('.ts') ? 'ts' : 'go'
  return {
    path,
    language,
    digest: `digest-of-${path}`,
    extraction:
      language === 'go'
        ? {
            kind: 'imports',
            parseError,
            listShort: parseError
              ? { reason: 'parse error', verifiedBy: 'a go grammar that parses this file' }
              : undefined
          }
        : { kind: 'unverified', reason: 'no extractor yet', verifiedBy: `a ${language} import extractor` },
    imports: imports.map(([specifier, line, kind, value]) => ({
      specifier,
      line,
      resolution:
        kind === 'path'
          ? { kind, path: value }
          : kind === 'external'
            ? { kind, specifier: value }
            : { kind, reason: value, verifiedBy: `a ${value}` }
    }))
  }
}

const goCtx = { module: 'github.com/x/mod', dirs: new Set(['internal/domain', 'internal/app', 'pkg']) }
const revision = 'abc123'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** A temp directory that is removed after the test. */
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-rulelint-'))
  dirs.push(dir)
  return dir
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** Stages everything and commits; returns the commit. */
const commit = (root: string, message: string): string => {
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

/** A git repository on `main` holding the files, with the rules file unless another is given. */
const repo = (files: Record<string, string>, rulesFile: string = RULES_FILE): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
  write(root, 'krudo/architecture/rules.yaml', rulesFile)
  write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
  return root
}

/** The domain rule in both forms a resolver places: the Go package directory, and the files a TypeScript import names. */
const BOTH_FORMS_OF_RULES = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage", "internal/storage/**"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`

const RULES_FILE = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
  - name: tools
    include:
      paths: ["pkg/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: Tools go through the app, never the storage.
        remediation: Call the app instead.
`

const GO_STORAGE = `package domain

import "github.com/x/mod/internal/storage"

var _ = storage.X
`

const GO_CLEAN = `package domain

import "github.com/x/mod/internal/app"

var _ = app.X
`

const GO_APP = 'package app\n\nvar X = 1\n'

/** Layers that claim by package: a JavaScript or TypeScript package by the name of its nearest package.json, a JVM package by the name its files declare. */
const PACKAGES_RULES = `version: v1alpha1
layers:
  - name: app
    include:
      packages: ["@x/mod"]
    forbid_import:
      - targets: ["internal/storage/**"]
        rationale: r
        remediation: m
  - name: repo
    include:
      packages: ["com.x.repo"]
    forbid_import:
      - targets: ["com/x/storage/**"]
        rationale: r
        remediation: m
`

/** A TypeScript file whose first line never closes: the import after it is inside the error. */
const TS_BROKEN = "const a = require('./x'\nimport d from './esm.js'\n"

// ---------------------------------------------------------------------------
// evaluate — pure: the same rules over the same facts give the same findings (F5)
// ---------------------------------------------------------------------------

describe('evaluate: rules over import lists (A3, F5)', () => {
  it('a resolved import the layer forbids is a finding that names the rule, the file and line, and what it saw', () => {
    const { findings } = evaluate(
      rules,
      [facts('internal/domain/order.go', [['github.com/x/mod/internal/storage', 3, 'path', 'internal/storage']])],
      {
        go: goCtx,
        revision
      }
    )
    expect(findings).toHaveLength(1)
    expect(findings[0]).toEqual({
      rule: 'domain/internal/storage',
      layer: 'domain',
      severity: 'error',
      path: 'internal/domain/order.go',
      line: 3,
      importer: 'internal/domain/order.go',
      imported: 'internal/storage',
      rationale: 'The domain depends only on its own ports.',
      remediation: 'Declare a port and wire it in internal/app',
      source: 'tree-sitter',
      revision,
      digest: 'digest-of-internal/domain/order.go'
    })
  })

  it('a target may name an external module by its import path', () => {
    const { findings } = evaluate(
      rules,
      [facts('internal/domain/log.go', [['github.com/sirupsen/logrus', 4, 'external', 'github.com/sirupsen/logrus']])],
      { go: goCtx, revision }
    )
    expect(findings.map((f) => [f.rule, f.imported])).toEqual([
      ['domain/github.com/sirupsen/logrus', 'github.com/sirupsen/logrus']
    ])
  })

  it('a constraint may be a warning', () => {
    const { findings } = evaluate(
      rules,
      [facts('internal/domain/rpc.go', [['github.com/x/mod/internal/rpc', 9, 'path', 'internal/rpc']])],
      { go: goCtx, revision }
    )
    expect(findings.map((f) => [f.rule, f.severity])).toEqual([['domain/internal/rpc', 'warning']])
  })

  it('a file outside every layer, and a test file, are not importers', () => {
    const { findings } = evaluate(
      rules,
      [
        facts('internal/app/wire.go', [['github.com/x/mod/internal/storage', 3, 'path', 'internal/storage']]),
        facts('internal/domain/order_test.go', [['github.com/x/mod/internal/storage', 3, 'path', 'internal/storage']])
      ],
      { go: goCtx, revision }
    )
    expect(findings).toEqual([])
  })

  it('a layer may claim files by their Go package path', () => {
    const byPackage = mustRules(`version: v1alpha1
layers:
  - name: domain
    include:
      packages: ["github.com/x/mod/internal/domain"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: r
        remediation: m
`)
    const { findings } = evaluate(
      byPackage,
      [facts('internal/domain/order.go', [['github.com/x/mod/internal/storage', 3, 'path', 'internal/storage']])],
      { go: goCtx, revision }
    )
    expect(findings.map((f) => f.rule)).toEqual(['domain/internal/storage'])
  })

  it('findings are ordered by path, line, imported, then rule, whatever order the files came in', () => {
    const { findings } = evaluate(
      rules,
      [
        facts('internal/domain/b.go', [['github.com/x/mod/internal/storage', 10, 'path', 'internal/storage']]),
        facts('internal/domain/a.go', [
          ['github.com/x/mod/internal/rpc', 5, 'path', 'internal/rpc'],
          ['github.com/x/mod/internal/storage', 5, 'path', 'internal/storage'],
          ['github.com/x/mod/internal/storage', 2, 'path', 'internal/storage']
        ])
      ],
      { go: goCtx, revision }
    )
    expect(findings.map((f) => `${f.path}:${f.line} ${f.imported}`)).toEqual([
      'internal/domain/a.go:2 internal/storage',
      'internal/domain/a.go:5 internal/rpc',
      'internal/domain/a.go:5 internal/storage',
      'internal/domain/b.go:10 internal/storage'
    ])
  })
})

describe('evaluate: coverage per language, and unverified never clean (A5, F9)', () => {
  const files = [
    facts('internal/domain/a.go', [
      ['github.com/x/mod/internal/storage', 3, 'path', 'internal/storage'],
      ['fmt', 4, 'external', 'fmt']
    ]),
    facts('pkg/b.go', [['github.com/x/mod/nowhere', 3, 'unverified', 'package directory not found']]),
    facts('pkg/c.go', [], true),
    facts('pkg/d.py', []),
    facts('web/e.ts', [])
  ]

  it('counts, per language, the files, the imports, and what resolved', () => {
    const { coverage } = evaluate(rules, files, { go: goCtx, revision })
    expect(coverage).toEqual([
      { language: 'go', files: 3, imports: 3, resolved: 2, unresolved: 1, unverified: 2, parseErrors: 1 },
      { language: 'ts', files: 1, imports: 0, resolved: 0, unresolved: 0, unverified: 1, parseErrors: 0 },
      { language: 'python', files: 1, imports: 0, resolved: 0, unresolved: 0, unverified: 1, parseErrors: 0 }
    ])
  })

  it('every file krudo could not evaluate is unverified, with the reason and what would verify it', () => {
    const { unverified } = evaluate(rules, files, { go: goCtx, revision })
    expect(unverified).toEqual([
      {
        path: 'pkg/b.go',
        language: 'go',
        reason: 'package directory not found',
        verifiedBy: 'a package directory not found'
      },
      { path: 'pkg/c.go', language: 'go', reason: 'parse error', verifiedBy: 'a go grammar that parses this file' },
      { path: 'pkg/d.py', language: 'python', reason: 'no extractor yet', verifiedBy: 'a python import extractor' },
      { path: 'web/e.ts', language: 'ts', reason: 'no extractor yet', verifiedBy: 'a ts import extractor' }
    ])
  })

  it('the coverage line says what was resolved and what was not, per language', () => {
    const { coverage, unverified } = evaluate(rules, files, { go: goCtx, revision })
    expect(coverageLine(coverage, unverified)).toBe(
      'go 2 imports resolved, 1 import unresolved, 2 files unverified · ts 1 file unverified (no extractor yet) · python 1 file unverified (no extractor yet)'
    )
    // Without the files, a parse error cannot be told from one that left the imports whole.
    expect(coverageLine(coverage)).toBe(
      'go 2 imports resolved, 1 import unresolved, 2 files unverified, 1 file with a parse error after their imports · ts 1 file unverified · python 1 file unverified'
    )
  })

  it('a language with nothing to report is one clean clause', () => {
    expect(
      coverageLine([
        { language: 'go', files: 12, imports: 40, resolved: 40, unresolved: 0, unverified: 0, parseErrors: 0 }
      ])
    ).toBe('go 40 imports resolved')
  })
})

// ---------------------------------------------------------------------------
// rule lint — the verb over a real tree (A1, A2, A4)
// ---------------------------------------------------------------------------

describe('krudo rule lint', () => {
  it('a tree that keeps the rules is clean: exit 0, no findings, nothing unverified', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result).toMatchObject({
      findings: [],
      grandfathered: [],
      unverified: [],
      baseline: { revision: expect.stringMatching(/^[0-9a-f]{40}$/) }
    })
    expect(answer.diagnostics).toEqual([])
  })

  it('a violation is a finding with the import line, and the exit is 1', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'internal/domain/order.go', GO_STORAGE)
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({
      rule: 'domain/internal/storage',
      path: 'internal/domain/order.go',
      line: 3,
      imported: 'internal/storage'
    })
    expect(result.findings[0]!.revision).toMatch(/^[0-9a-f]{40}$/)
    expect(result.findings[0]!.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(result.coverage).toEqual([
      { language: 'go', files: 3, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
    expect(result.sources[0]).toMatchObject({ source: 'tree-sitter', query: 'imports' })
    expect(result.report).toBe('')
  })

  it('the text names each finding by file and line with its remediation, then the coverage line', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'internal/domain/order.go', GO_STORAGE)
    const answer = await ruleLintVerb.run(['--root', root], root)
    expect(answer.exit).toBe(1)
    expect(answer.text).toContain(
      'internal/domain/order.go:3  imports internal/storage  domain/internal/storage  [forbidden]'
    )
    expect(answer.text).toContain('Declare a port and wire it in internal/app')
    expect(answer.text).toContain('go 1 import resolved')
  })

  it('a file krudo could not evaluate is unverified, is named in the coverage line, and fails the lint', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    // The unclosed call on the first line swallows the import after it: krudo cannot show the list whole.
    write(root, 'scripts/broken.ts', TS_BROKEN)
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.unverified).toEqual([
      {
        path: 'scripts/broken.ts',
        language: 'ts',
        reason: 'parse error',
        verifiedBy: 'a ts grammar that parses this file'
      }
    ])
    const text = await ruleLintVerb.run(['--root', root], root)
    expect(text.text).toContain('ts 1 file unverified (parse error)')
    expect(text.text).not.toMatch(/clean|no violations/i)
  })

  it('without a rules file the exit is 2 and the message names the file to create (A4)', async () => {
    const root = repo({})
    rmSync(join(root, 'krudo/architecture/rules.yaml'))
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'no rules')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('krudo/architecture/rules.yaml')
  })

  it('a rules file that does not load is a usage error that says why', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN })
    write(root, 'krudo/architecture/rules.yaml', 'version: v1\nlayers: []\n')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('v1alpha1')
  })

  it('an unknown option and an unknown revision are usage errors', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN })
    expect((await ruleLintVerb.run(['--nope', '--root', root], root)).exit).toBe(2)
    const answer = await ruleLintVerb.run(['--baseline', 'no-such-rev', '--root', root], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('no-such-rev')
  })

  it('only the folder named is linted', async () => {
    const root = repo({
      'internal/domain/order.go': GO_CLEAN,
      'pkg/other.go': 'package other\n\nvar _ = 1\n',
      'internal/app/app.go': GO_APP
    })
    write(root, 'internal/domain/order.go', GO_STORAGE)
    write(root, 'pkg/other.go', 'package other\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n')
    const all = await ruleLintVerb.run(['--json', '--root', root], root)
    expect((all.result as RuleLintResult).findings).toHaveLength(2)
    const one = await ruleLintVerb.run(['--json', '--root', root, 'internal'], root)
    expect((one.result as RuleLintResult).findings.map((f) => f.path)).toEqual(['internal/domain/order.go'])
  })

  it('a path is relative to the current directory, and the krudo root itself is the whole root (decision 43)', async () => {
    const root = repo({
      'internal/domain/order.go': GO_CLEAN,
      'internal/app/app.go': GO_APP,
      'pkg/other.go': 'package other\n\nvar _ = 1\n'
    })
    write(root, 'internal/domain/order.go', GO_STORAGE)
    write(root, 'pkg/other.go', 'package other\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n')
    const inside = join(root, 'internal')
    const paths = (answer: { result: unknown }): string[] =>
      (answer.result as RuleLintResult).findings.map((f) => f.path)

    // From a folder of the krudo root, a folder name is relative to where the command ran.
    // Before the fix this matched nothing under the krudo root, and the lint was clean.
    const scoped = await ruleLintVerb.run(['--json', 'domain'], inside)
    expect(scoped.exit).toBe(1)
    expect(paths(scoped)).toEqual(['internal/domain/order.go'])
    expect((scoped.result as RuleLintResult).coverage).toEqual([
      { language: 'go', files: 1, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
    // `.` is the folder the command ran in; an absolute path works too.
    expect(paths(await ruleLintVerb.run(['--json', '.'], inside))).toEqual(['internal/domain/order.go'])
    expect(paths(await ruleLintVerb.run(['--json', join(root, 'pkg')], root))).toEqual(['pkg/other.go'])
    // The krudo root itself is the whole root.
    const whole = await ruleLintVerb.run(['--json', '.'], root)
    expect(whole.exit).toBe(1)
    expect(paths(whole)).toEqual(['internal/domain/order.go', 'pkg/other.go'])
  })

  it('a path outside the krudo root, or one that is not there, is a usage error: a scope that names nothing is never a clean lint', async () => {
    const root = repo({ 'internal/domain/order.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const outside = await ruleLintVerb.run(['--json', '..'], root)
    expect(outside.exit).toBe(2)
    expect(outside.diagnostics.join('\n')).toContain('".." is outside the krudo root')
    expect(outside.text).toBe('')
    const beside = await ruleLintVerb.run(['--json', join(scratch(), 'elsewhere')], root)
    expect(beside.exit).toBe(2)
    expect(beside.diagnostics.join('\n')).toContain('is outside the krudo root')
    const missing = await ruleLintVerb.run(['--json', 'nope'], root)
    expect(missing.exit).toBe(2)
    expect(missing.diagnostics).toEqual(['krudo: nothing at nope under the krudo root'])
    // The message names the path as it is under the krudo root, not as it was given.
    const upward = await ruleLintVerb.run(['--json', '../nope'], join(root, 'internal'))
    expect(upward.exit).toBe(2)
    expect(upward.diagnostics).toEqual(['krudo: nothing at nope under the krudo root'])
  })

  it('a folder with only a yaml file says nothing to lint, not kept', async () => {
    // The scope is there but holds no file of a language krudo reads: the lint is clean,
    // and the wording says what it has nothing of instead of claiming the rules are kept.
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    const answer = await ruleLintVerb.run(['--json', '--root', root, 'krudo'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.next).toBe('Nothing to lint under krudo: no file of a language krudo reads')
    expect(result.findings).toEqual([])
    expect(result.unverified).toEqual([])
    expect(result.coverage).toEqual([])
    const text = await ruleLintVerb.run(['--root', root, 'krudo'], root)
    expect(text.text).toContain('Nothing to lint under krudo: no file of a language krudo reads')
    expect(text.text).not.toContain('kept')
    expect(text.text).not.toContain('coverage:')
  })

  it('a root with no file of a language krudo reads says nothing to lint under the krudo root', async () => {
    const root = repo({})
    rmSync(join(root, 'internal/storage/store.go'))
    commit(root, 'no source')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect((answer.result as RuleLintResult).next).toBe(
      'Nothing to lint under the krudo root: no file of a language krudo reads'
    )
  })

  it('prints nothing itself; the CLI prints and the MCP door returns (P4)', async () => {
    const root = repo({ 'internal/domain/order.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await ruleLintVerb.run(['--json', '--root', root], root)
    await ruleLintVerb.run(['--root', root], root)
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Every v1 language through one evaluator (F4, F5, A5, F9)
// ---------------------------------------------------------------------------

const languageOfPath = (path: string): FileFacts['language'] =>
  (({ py: 'python', ts: 'ts', tsx: 'ts', mjs: 'js', java: 'java', kt: 'kotlin' })[
    path.slice(path.lastIndexOf('.') + 1)
  ] ?? 'go') as FileFacts['language']

/** Facts of a file read whole, its language taken from its extension. */
const factsIn = (path: string, imported: ReadonlyArray<Import>): FileFacts => ({
  path,
  language: languageOfPath(path),
  digest: `digest-of-${path}`,
  extraction: { kind: 'imports', parseError: false, listShort: undefined },
  imports: imported.map(([specifier, line, kind, value]) => ({
    specifier,
    line,
    resolution:
      kind === 'path'
        ? { kind, path: value }
        : kind === 'external'
          ? { kind, specifier: value }
          : { kind, reason: value, verifiedBy: `a ${value}` }
  }))
})

describe('a test file is not an importer, in every language (decision 25)', () => {
  const edge: ReadonlyArray<Import> = [['internal/storage', 3, 'path', 'internal/storage']]

  it('the test files a framework collects are exempt, by file name', () => {
    const tests = [
      'internal/domain/order_test.go',
      'internal/domain/order.test.ts',
      'internal/domain/order.spec.tsx',
      'internal/domain/order.test.mjs',
      'internal/domain/test_order.py',
      'internal/domain/order_test.py',
      'internal/domain/OrderTest.java',
      'internal/domain/OrderTests.java',
      'internal/domain/OrderIT.java',
      'internal/domain/OrderTestCase.kt'
    ]
    expect(
      evaluate(
        rules,
        tests.map((path) => factsIn(path, edge)),
        { go: goCtx, revision }
      ).findings
    ).toEqual([])
  })

  it('any other file is an importer', () => {
    const importers = [
      'internal/domain/order.go',
      'internal/domain/order.ts',
      'internal/domain/order.py',
      'internal/domain/Order.java',
      'internal/domain/Order.kt',
      'internal/domain/OrderLatest.java',
      'internal/domain/contest.py',
      'internal/domain/test_helpers/order.ts'
    ]
    const { findings } = evaluate(
      rules,
      importers.map((path) => factsIn(path, edge)),
      { go: goCtx, revision }
    )
    expect(findings.map((f) => f.path)).toEqual([...importers].sort((a, b) => a.localeCompare(b)))
  })
})

describe('every v1 language through one evaluator', () => {
  const STORAGE_RULES = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**", "**/internal/domain/**"]
    forbid_import:
      - targets: ["internal/**"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`

  /** A polyglot tree: each language has a storage and a domain that imports it, each where that language keeps its sources. */
  const MIXED: Record<string, string> = {
    'internal/storage/store.go': 'package storage\n\nvar X = 1\n',
    'internal/domain/order.go': 'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n',
    'internal/storage/store.ts': 'export const x = 1\n',
    'internal/domain/order.ts': "import { x } from '../storage/store.js'\n\nexport const y = x\n",
    'internal/storage/__init__.py': '',
    'internal/storage/repo.py': 'X = 1\n',
    'internal/domain/order.py': 'from ..storage.repo import X\n',
    'src/main/java/com/x/mod/internal/storage/Store.java':
      'package com.x.mod.internal.storage;\n\npublic class Store {}\n',
    'src/main/java/com/x/mod/internal/domain/OrderService.java':
      'package com.x.mod.internal.domain;\n\nimport com.x.mod.internal.storage.Store;\n\npublic class OrderService {}\n',
    'src/main/kotlin/com/x/mod/internal/storage/Repo.kt': 'package com.x.mod.internal.storage\n\nclass Repo\n',
    'src/main/kotlin/com/x/mod/internal/domain/OrderService.kt':
      'package com.x.mod.internal.domain\n\nimport com.x.mod.internal.storage.*\n\nclass OrderService\n'
  }

  const JAVA = 'src/main/java/com/x/mod/internal/'
  const KOTLIN = 'src/main/kotlin/com/x/mod/internal/'
  const domain = (path: string): boolean => path.includes('/domain/')

  /** The tree with every domain import left uncommitted: new since the baseline. */
  const mixedRepo = (): string => {
    const root = repo(Object.fromEntries(Object.entries(MIXED).filter(([path]) => !domain(path))), STORAGE_RULES)
    write(root, 'internal/app/app.go', GO_APP)
    for (const [path, text] of Object.entries(MIXED)) if (domain(path)) write(root, path, text)
    return root
  }

  it('the same rule over five languages gives findings of the same shape, and coverage per language', async () => {
    const root = mixedRepo()
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.findings.map((f) => [f.path, f.line, f.imported])).toEqual([
      ['internal/domain/order.go', 3, 'internal/storage'],
      ['internal/domain/order.py', 1, 'internal/storage/repo.py'],
      ['internal/domain/order.ts', 1, 'internal/storage/store.ts'],
      [`${JAVA}domain/OrderService.java`, 3, `${JAVA}storage/Store.java`],
      // Both source roots hold the package `internal.storage`: the first in sort order is taken (decision 26).
      [`${KOTLIN}domain/OrderService.kt`, 3, `${JAVA}storage`]
    ])
    for (const finding of result.findings) {
      expect(finding).toMatchObject({
        rule: 'domain/internal/**',
        layer: 'domain',
        severity: 'error',
        importer: finding.path,
        rationale: 'The domain depends only on its own ports.',
        remediation: 'Declare a port and wire it in internal/app',
        source: 'tree-sitter',
        revision: result.baseline.revision
      })
      expect(finding.digest).toMatch(/^[0-9a-f]{64}$/)
    }
    // The same shape: the same fields, whichever language saw the import.
    expect(new Set(result.findings.map((f) => Object.keys(f).join(','))).size).toBe(1)
    expect(result.coverage).toEqual([
      { language: 'go', files: 3, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 },
      { language: 'ts', files: 2, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 },
      { language: 'python', files: 3, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 },
      { language: 'java', files: 2, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 },
      { language: 'kotlin', files: 2, imports: 1, resolved: 1, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
    expect(result.unverified).toEqual([])
  })

  it('the text names each finding, then one coverage clause per language', async () => {
    const root = mixedRepo()
    const { text } = await ruleLintVerb.run(['--root', root], root)
    expect(text).toContain(`${KOTLIN}domain/OrderService.kt:3  imports ${JAVA}storage  domain/internal/**  [forbidden]`)
    expect(text).toContain(
      'coverage: go 1 import resolved · ts 1 import resolved · python 1 import resolved · java 1 import resolved · kotlin 1 import resolved'
    )
  })

  it('a file krudo could not place fails the lint in each language, with the reason of that language', async () => {
    const root = mixedRepo()
    write(
      root,
      'internal/domain/missing.go',
      'package domain\n\nimport "github.com/x/mod/internal/nowhere"\n\nvar _ = nowhere.X\n'
    )
    write(root, 'internal/domain/missing.ts', "import { x } from './nope.js'\n\nexport const y = x\n")
    write(root, 'internal/domain/missing.py', 'from .nowhere import X\n')
    write(root, 'internal/domain/Broken.java', 'package com.x.mod.internal.domain;\n\nimport ;\n\nclass Broken {}\n')
    write(root, 'internal/domain/Broken.kt', 'package com.x.mod.internal.domain\n\nimport ;\n\nclass Broken\n')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.unverified).toEqual([
      {
        path: 'internal/domain/Broken.java',
        language: 'java',
        reason: 'parse error',
        verifiedBy: 'a java grammar that parses this file'
      },
      {
        path: 'internal/domain/Broken.kt',
        language: 'kotlin',
        reason: 'parse error',
        verifiedBy: 'a kotlin grammar that parses this file'
      },
      {
        path: 'internal/domain/missing.go',
        language: 'go',
        reason: 'package directory not found',
        verifiedBy: 'a directory internal/nowhere under the krudo root'
      },
      {
        path: 'internal/domain/missing.py',
        language: 'python',
        reason: 'module not found',
        verifiedBy: 'a module at internal/domain/nowhere under the krudo root'
      },
      {
        path: 'internal/domain/missing.ts',
        language: 'ts',
        reason: 'file not found',
        verifiedBy: 'a file at internal/domain/nope.js under the krudo root'
      }
    ])
    const { text } = await ruleLintVerb.run(['--root', root], root)
    expect(text).toContain(
      'coverage: go 1 import resolved, 1 import unresolved, 1 file unverified (package directory not found)'
    )
    expect(text).toContain('python 1 import resolved, 1 import unresolved, 1 file unverified (module not found)')
    expect(text).toContain('kotlin 1 import resolved, 1 file unverified (parse error)')
  })

  it('a layer may claim files of the other languages by their package: the nearest package.json, or the package the file declares (decision 51)', async () => {
    const root = repo({
      'package.json': '{"name":"@x/mod","type":"module"}\n',
      'internal/storage/store.ts': 'export const x = 1\n',
      'internal/storage/__init__.py': ''
    })
    write(root, 'krudo/architecture/rules.yaml', PACKAGES_RULES)
    // Both violations are in the working tree only, so both are new since the baseline.
    write(root, 'src/main/kotlin/com/x/repo/Repo.kt', 'package com.x.repo\n\nimport com.x.storage.Save\n\nclass Repo\n')
    write(root, 'src/main/kotlin/com/x/storage/Save.kt', 'package com.x.storage\n\nfun Save() {}\n')
    write(root, 'internal/order.py', 'from storage import x\n')
    write(root, 'src/app/cart.ts', "import { x } from '../../internal/storage/store.js'\nexport const y = x\n")
    // A package.json of its own: this file is not in the layer the root's name claims.
    write(root, 'src/other/package.json', '{"name":"@x/other"}\n')
    write(root, 'src/other/thing.ts', "import { x } from '../../internal/storage/store.js'\nexport const y = x\n")
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect((answer.result as RuleLintResult).findings.map((f) => [f.rule, f.path])).toEqual([
      ['app/internal/storage/**', 'src/app/cart.ts'],
      ['repo/com/x/storage/**', 'src/main/kotlin/com/x/repo/Repo.kt']
    ])
  })

  it('a relative import of a file that is not source still resolves: every file of the tree is within reach', async () => {
    const root = repo(
      { 'web/data.json': '{"a":1}\n', 'internal/domain/order.ts': 'export const clean = true\n' },
      STORAGE_RULES
    )
    write(root, 'internal/domain/order.ts', "import data from '../../web/data.json'\n\nexport const y = data\n")
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect((answer.result as RuleLintResult).coverage.find((c) => c.language === 'ts')).toEqual({
      language: 'ts',
      files: 1,
      imports: 1,
      resolved: 1,
      unresolved: 0,
      unverified: 0,
      parseErrors: 0
    })
  })
})

// ---------------------------------------------------------------------------
// Freeze semantics (A2): a violation present at the baseline is grandfathered
// ---------------------------------------------------------------------------

describe('freeze semantics (A2)', () => {
  it('a violation on the baseline passes; one added since fails', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    git(root, 'checkout', '-q', '-b', 'feat')
    write(root, 'internal/domain/new.go', GO_STORAGE.replace('package domain', 'package domain\n'))
    commit(root, 'new violation')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/new.go'])
    expect(result.grandfathered.map((f) => f.path)).toEqual(['internal/domain/old.go'])
    const main = git(root, 'rev-parse', 'main')
    // The result says how the baseline was chosen: the merge-base with the default branch (decision 44).
    expect(result.baseline).toEqual({ revision: main, from: 'main', how: 'merge-base' })
    const { text } = await ruleLintVerb.run(['--root', root], root)
    expect(text).toContain(`baseline: ${main.slice(0, 7)} (merge-base with main)`)
  })

  it('with only the old violation on the branch the lint passes', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    git(root, 'checkout', '-q', '-b', 'feat')
    write(root, 'docs/readme.md', 'nothing\n')
    commit(root, 'docs')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.findings).toEqual([])
    expect(result.grandfathered).toHaveLength(1)
  })

  it('the same violation at another line, or in the working tree only, is still the baseline one', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    git(root, 'checkout', '-q', '-b', 'feat')
    write(
      root,
      'internal/domain/old.go',
      `package domain\n\n// a comment moves the import down\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n`
    )
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect((answer.result as RuleLintResult).grandfathered.map((f) => [f.path, f.line])).toEqual([
      ['internal/domain/old.go', 5]
    ])
  })

  it('--baseline names the revision to measure from', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const first = git(root, 'rev-parse', 'HEAD')
    write(root, 'internal/domain/newer.go', GO_STORAGE)
    commit(root, 'second')
    const fromFirst = await ruleLintVerb.run(['--json', '--root', root, '--baseline', first], root)
    expect((fromFirst.result as RuleLintResult).findings.map((f) => f.path)).toEqual(['internal/domain/newer.go'])
    const fromHead = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'HEAD'], root)
    expect((fromHead.result as RuleLintResult).findings).toEqual([])
    // The result keeps the revision as it was given; the text reads a sha as seven characters, as its baseline line does.
    const text = await ruleLintVerb.run(['--root', root, '--baseline', first], root)
    expect((text.result as RuleLintResult).baseline.from).toBe(first)
    expect(text.text).toContain(`1 violation new since ${first.slice(0, 7)}:`)
    // Guards the with-baseline path while the head is refactored.
    expect(text.text).toContain('new since')
    expect(text.text).not.toContain('there is no baseline')
    expect(text.text).toContain(`1 violation already at ${first.slice(0, 7)}, kept on the record:`)
    expect(text.text).toContain(
      'internal/domain/old.go:3  imports internal/storage  domain/internal/storage  [forbidden]'
    )
    expect(text.text).not.toContain(first)
  })

  it('the result says how the baseline was chosen: given with --baseline, the merge-base, or none (decision 44)', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const first = git(root, 'rev-parse', 'HEAD')
    write(root, 'internal/domain/newer.go', GO_STORAGE)
    commit(root, 'second')
    const head = git(root, 'rev-parse', 'HEAD')

    // A revision given with --baseline is used as given: it is not a merge-base, and the text says so.
    const given = await ruleLintVerb.run(['--json', '--root', root, '--baseline', first], root)
    expect((given.result as RuleLintResult).baseline).toEqual({ revision: first, from: first, how: 'given' })
    const givenText = await ruleLintVerb.run(['--root', root, '--baseline', first], root)
    expect(givenText.text).toContain(`baseline: ${first.slice(0, 7)} (given with --baseline)`)
    expect(givenText.text).not.toContain('merge-base')
    // A branch name given with --baseline is given too, though it is also the default branch: only `how` tells them apart.
    const branch = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'main'], root)
    expect((branch.result as RuleLintResult).baseline).toEqual({ revision: head, from: 'main', how: 'given' })
    const headGiven = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'HEAD'], root)
    expect((headGiven.result as RuleLintResult).baseline).toEqual({ revision: head, from: 'HEAD', how: 'given' })

    // Without --baseline it is the merge-base with the default branch.
    const merged = await ruleLintVerb.run(['--json', '--root', root], root)
    expect((merged.result as RuleLintResult).baseline).toEqual({ revision: head, from: 'main', how: 'merge-base' })

    // With no default branch to merge from, there is none, and every violation is new.
    git(root, 'branch', '-q', '-m', 'trunk')
    const none = await ruleLintVerb.run(['--json', '--root', root], root)
    expect((none.result as RuleLintResult).baseline).toEqual({ revision: 'none', from: 'none', how: 'none' })
    expect((none.result as RuleLintResult).findings.map((f) => f.path)).toEqual([
      'internal/domain/newer.go',
      'internal/domain/old.go'
    ])
    const noneText = await ruleLintVerb.run(['--root', root], root)
    expect(noneText.text).toContain('baseline: none — every violation is new')
  })

  it('without a baseline every violation is new', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    git(root, 'branch', '-q', '-m', 'trunk')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    const result = answer.result as RuleLintResult
    expect(result.baseline).toEqual({ revision: 'none', from: 'none', how: 'none' })
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/old.go'])
    expect(result.grandfathered).toEqual([])
    const { text } = await ruleLintVerb.run(['--root', root], root)
    // The head, not only the baseline line below it, must say there is no baseline.
    expect(text).toContain('1 violation; there is no baseline, so every violation is new:')
  })

  it('the plural head with no baseline says every violation is new', async () => {
    const root = repo({
      'internal/domain/old.go': GO_STORAGE,
      'internal/domain/newer.go': GO_STORAGE,
      'internal/app/app.go': GO_APP
    })
    git(root, 'branch', '-q', '-m', 'trunk')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    const result = answer.result as RuleLintResult
    expect(result.baseline).toEqual({ revision: 'none', from: 'none', how: 'none' })
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/newer.go', 'internal/domain/old.go'])
    const { text } = await ruleLintVerb.run(['--root', root], root)
    expect(text).toContain('2 violations; there is no baseline, so every violation is new:')
  })

  it('a tree with no git at all lints the working tree against no baseline', async () => {
    const root = scratch()
    write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
    write(root, 'krudo/architecture/rules.yaml', RULES_FILE)
    write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
    write(root, 'internal/domain/old.go', GO_STORAGE)
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({
      baseline: { revision: 'none', from: 'none', how: 'none' },
      findings: [{ path: 'internal/domain/old.go' }]
    })
  })

  it('an unverified file at the baseline is not grandfathered: unverified is never a pass', async () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'scripts/broken.ts': TS_BROKEN })
    git(root, 'checkout', '-q', '-b', 'feat')
    write(root, 'docs/readme.md', 'nothing\n')
    commit(root, 'docs')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    expect((answer.result as RuleLintResult).unverified.map((u) => u.path)).toEqual(['scripts/broken.ts'])
  })
})

// ---------------------------------------------------------------------------
// Relative revisions reach git through the shared guard (issue 17): a revision
// shaped like HEAD~1 is git's to judge, not the pattern's
// ---------------------------------------------------------------------------

describe('krudo rule lint --baseline takes relative revisions through the shared guard', () => {
  /** A repo whose first commit carries the old violation and whose second adds a new one. */
  const twoCommits = (): { root: string; first: string } => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const first = git(root, 'rev-parse', 'HEAD')
    write(root, 'internal/domain/newer.go', GO_STORAGE)
    commit(root, 'second')
    return { root, first }
  }

  it('--baseline HEAD~1 reaches git and resolves: exit 1 with the first commit, from as given', async () => {
    const { root, first } = twoCommits()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'HEAD~1'], root)
    expect(answer.exit).toBe(1)
    expect((answer.result as RuleLintResult).baseline).toEqual({ revision: first, from: 'HEAD~1', how: 'given' })
    expect((answer.result as RuleLintResult).findings.map((f) => f.path)).toEqual(['internal/domain/newer.go'])
    expect((answer.result as RuleLintResult).grandfathered.map((f) => f.path)).toEqual(['internal/domain/old.go'])
  })

  it('--baseline HEAD^ is the same answer, with from kept as given', async () => {
    const { root, first } = twoCommits()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'HEAD^'], root)
    expect(answer.exit).toBe(1)
    expect((answer.result as RuleLintResult).baseline).toEqual({ revision: first, from: 'HEAD^', how: 'given' })
  })

  it('--baseline HEAD~99 is a git error, not a pattern refusal: unknown revision, never not a revision', async () => {
    const { root } = twoCommits()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'HEAD~99'], root)
    expect(answer.exit).toBe(2)
    const diagnostics = answer.diagnostics.join('\n')
    expect(diagnostics).toContain('unknown revision "HEAD~99"')
    expect(diagnostics).not.toContain('not a revision')
  })

  it('--baseline "main; rm -rf /" answers the one shared refusal, exactly', async () => {
    const { root } = twoCommits()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--baseline', 'main; rm -rf /'], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('not a revision: "main; rm -rf /"')
  })

  it('--diff HEAD~1..HEAD takes relative names at both ends: exit 1, the baseline reads the range', async () => {
    const { root } = twoCommits()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'HEAD~1..HEAD'], root)
    expect(answer.exit).toBe(1)
    expect((answer.result as RuleLintResult).baseline.how).toBe('diff')
    expect((answer.result as RuleLintResult).baseline.from).toBe('HEAD~1..HEAD')
    expect((answer.result as RuleLintResult).findings.map((f) => f.path)).toEqual(['internal/domain/newer.go'])
  })

  it('--diff HEAD~1..no-such refuses the end git cannot name', async () => {
    const { root } = twoCommits()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'HEAD~1..no-such'], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('unknown revision "no-such"')
  })
})

// ---------------------------------------------------------------------------
// A range: --diff <a..b>, the files that changed, read at the head (A1, decision 66)
// ---------------------------------------------------------------------------

describe('krudo rule lint --diff <a..b>: the changed files at the head, measured from the base', () => {
  /** `main` holds an old violation; `feat` adds one, moves the old one down a line, adds a document and deletes a file. */
  const branched = (): { root: string; base: string; head: string } => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const base = git(root, 'rev-parse', 'HEAD')
    git(root, 'checkout', '-q', '-b', 'feat')
    write(root, 'internal/domain/new.go', GO_STORAGE)
    write(
      root,
      'internal/domain/old.go',
      'package domain\n\n// a comment moves the import down\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n'
    )
    write(root, 'docs/readme.md', 'nothing\n')
    rmSync(join(root, 'internal/app/app.go'))
    commit(root, 'feat')
    return { root, base, head: git(root, 'rev-parse', 'HEAD') }
  }

  it('a violation new in the range fails; the same one at the base is grandfathered; the result names the range and its files', async () => {
    const { root, base, head } = branched()
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--diff', `${base}..${head}`], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.findings.map((f) => [f.path, f.line, f.rule])).toEqual([
      ['internal/domain/new.go', 3, 'domain/internal/storage']
    ])
    expect(result.grandfathered.map((f) => [f.path, f.line])).toEqual([['internal/domain/old.go', 5]])
    // Only the changed files are read: the domain's two, and nothing else.
    expect(result.coverage).toEqual([
      { language: 'go', files: 2, imports: 2, resolved: 2, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
    expect(result.unverified).toEqual([])
    expect(result.baseline).toEqual({ revision: base, from: `${base}..${head}`, how: 'diff' })
    expect(result.diff).toEqual({
      from: `${base}..${head}`,
      base,
      head,
      files: ['docs/readme.md', 'internal/app/app.go', 'internal/domain/new.go', 'internal/domain/old.go']
    })
    expect(result.sources).toEqual([
      { source: 'tree-sitter', query: 'imports', revision: head, digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { source: 'tree-sitter', query: 'imports', revision: base, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ])
    const text = await ruleLintVerb.run(['--root', root, '--diff', `${base}..${head}`], root)
    expect(text.text).toContain(`baseline: ${base.slice(0, 7)}..${head.slice(0, 7)} (given with --diff)`)
    expect(text.text).toContain('coverage: go 2 imports resolved')
    // A range given by names reads as it was given; one given by shas reads as seven characters each (decision 44's rule, for both ends).
    const byName = await ruleLintVerb.run(['--root', root, '--diff', 'main..feat'], root)
    expect(byName.text).toContain('baseline: main..feat (given with --diff)')
    // A lint of the working tree carries no diff at all, so the JSON of the two doors is the same.
    const plain = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(plain.result).not.toHaveProperty('diff')
    expect(JSON.parse(JSON.stringify(plain.result))).not.toHaveProperty('diff')
  })

  it('reads the tree at the head, not the working tree: an uncommitted violation outside the range is not seen', async () => {
    const { root, base, head } = branched()
    write(root, 'internal/domain/dirty.go', GO_STORAGE)
    const plain = await ruleLintVerb.run(['--json', '--root', root, '--diff', `${base}..${head}`], root)
    expect((plain.result as RuleLintResult).findings.map((f) => f.path)).toEqual(['internal/domain/new.go'])
    // An edit inside the range that is not committed is not seen either.
    write(root, 'internal/domain/new.go', 'package domain\n\nvar _ = 1\n')
    const committed = await ruleLintVerb.run(['--json', '--root', root, '--diff', `${base}..${head}`], root)
    expect((committed.result as RuleLintResult).findings.map((f) => f.path)).toEqual(['internal/domain/new.go'])
  })

  it('a range by branch names resolves them; one whose files krudo could not place is unverified, never clean', async () => {
    const { root } = branched()
    const byName = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'main..feat'], root)
    const result = byName.result as RuleLintResult
    expect(result.baseline).toEqual({ revision: git(root, 'rev-parse', 'main'), from: 'main..feat', how: 'diff' })
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/new.go'])
    write(root, 'scripts/broken.ts', TS_BROKEN)
    const before = git(root, 'rev-parse', 'HEAD')
    commit(root, 'broken')
    const broken = await ruleLintVerb.run(['--json', '--root', root, '--diff', `${before}..HEAD`], root)
    expect(broken.exit).toBe(1)
    expect((broken.result as RuleLintResult).unverified.map((u) => u.path)).toEqual(['scripts/broken.ts'])
  })

  it('a range with no file of a language krudo reads says nothing to lint under the range', async () => {
    const { root } = branched()
    write(root, 'docs/more.md', 'more\n')
    const before = git(root, 'rev-parse', 'HEAD')
    commit(root, 'docs')
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--diff', `${before}..HEAD`], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.findings).toEqual([])
    expect(result.unverified).toEqual([])
    expect(result.coverage).toEqual([])
    expect(result.diff).toMatchObject({ files: ['docs/more.md'] })
    // sinceLabel reads each full-sha end as seven characters.
    const label = `${before.slice(0, 7)}..HEAD`
    expect(result.next).toBe(`Nothing to lint under ${label}: no file of a language krudo reads`)
    const text = await ruleLintVerb.run(['--root', root, '--diff', `${before}..HEAD`], root)
    expect(text.text).toContain(`Nothing to lint under ${label}: no file of a language krudo reads`)
    expect(text.text).not.toContain('kept')
    expect(text.text).not.toContain('coverage:')
  })

  it('a range whose every file is deleted says nothing to lint under the range: the head holds no file krudo reads', async () => {
    const { root } = branched()
    rmSync(join(root, 'internal/storage/store.go'))
    const before = git(root, 'rev-parse', 'HEAD')
    commit(root, 'delete storage')
    const answer = await ruleLintVerb.run(['--json', '--root', root, '--diff', `${before}..HEAD`], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.diff).toMatchObject({ files: ['internal/storage/store.go'] })
    expect(result.findings).toEqual([])
    expect(result.coverage).toEqual([])
    // The deleted Go file was a file krudo reads; the lint reads the tree at the
    // head, where it is gone, so the line names the head state truthfully.
    const label = `${before.slice(0, 7)}..HEAD`
    expect(result.next).toBe(`Nothing to lint under ${label}: no file of a language krudo reads`)
    expect(result.emptyScope).toBe(label)
  })

  it('usage, each exit 2: --diff beside --baseline, beside a path, a range that is not one, an unknown revision, no git', async () => {
    const { root } = branched()
    const both = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'main..feat', '--baseline', 'main'], root)
    expect(both.exit).toBe(2)
    expect(both.diagnostics.join('\n')).toContain('--diff and --baseline')
    const path = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'main..feat', 'internal'], root)
    expect(path.exit).toBe(2)
    expect(path.diagnostics.join('\n')).toContain('not both')
    for (const bad of ['main...feat', 'feat', 'a..b..c', '..feat', 'main..']) {
      const answer = await ruleLintVerb.run(['--json', '--root', root, '--diff', bad], root)
      expect(answer.exit, bad).toBe(2)
      expect(answer.diagnostics.join('\n'), bad).toContain('--diff <a..b>')
    }
    const unknown = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'main..nope'], root)
    expect(unknown.exit).toBe(2)
    expect(unknown.diagnostics.join('\n')).toContain('unknown revision "nope"')
    const bare = scratch()
    write(bare, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
    const noGit = await ruleLintVerb.run(['--json', '--root', bare, '--diff', 'a..b'], bare)
    expect(noGit.exit).toBe(2)
    expect(noGit.diagnostics.join('\n')).toContain('--diff needs a git repository')
    expect(noGit.result).toMatchObject({ findings: [] })
    expect(noGit.result).not.toHaveProperty('diff')
  })
})

// ---------------------------------------------------------------------------
// A parse error and the import list, through the verb (decision 24)
// ---------------------------------------------------------------------------

describe('a parse error matters where it touches the imports, through the verb', () => {
  it('an error after a whole import list leaves the file evaluated and counted; one that holds an import leaves it unverified', async () => {
    const root = repo(
      {
        'internal/domain/order.go': GO_CLEAN,
        'internal/app/app.go': GO_APP,
        'internal/storage/store.ts': 'export const x = 1\n'
      },
      BOTH_FORMS_OF_RULES
    )
    write(root, 'internal/domain/late.ts', "import { x } from '../storage/store.js'\n\nconst broken = = 1\n")
    write(root, 'internal/domain/swallowed.ts', TS_BROKEN)
    // An import that names no module has no parse error: it must not hide the files whose error sits after their imports.
    write(root, 'internal/domain/loader.ts', 'const load = (file: string) => import(file)\n')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    const result = answer.result as RuleLintResult
    expect(result.findings.map((f) => [f.path, f.imported])).toEqual([
      ['internal/domain/late.ts', 'internal/storage/store.ts']
    ])
    expect(result.unverified).toEqual([
      {
        path: 'internal/domain/loader.ts',
        language: 'ts',
        reason: 'an import names no module',
        verifiedBy: 'a module written where the import is'
      },
      {
        path: 'internal/domain/swallowed.ts',
        language: 'ts',
        reason: 'parse error',
        verifiedBy: 'a ts grammar that parses this file'
      }
    ])
    expect(result.coverage.find((c) => c.language === 'ts')).toEqual({
      language: 'ts',
      files: 4,
      imports: 1,
      resolved: 1,
      unresolved: 0,
      unverified: 2,
      parseErrors: 2
    })
    const { text } = await ruleLintVerb.run(['--root', root], root)
    expect(text).toContain(
      'coverage: go 1 import resolved · ts 1 import resolved, 2 files unverified, 1 file with a parse error after their imports'
    )
  })

  it('an import that names no module leaves the file unverified with that reason, and no parse error is counted', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'internal/domain/loader.ts', 'const load = (file: string) => import(file)\n')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.unverified).toEqual([
      {
        path: 'internal/domain/loader.ts',
        language: 'ts',
        reason: 'an import names no module',
        verifiedBy: 'a module written where the import is'
      }
    ])
    expect(result.coverage.find((c) => c.language === 'ts')).toMatchObject({ unverified: 1, parseErrors: 0 })
    expect((await ruleLintVerb.run(['--root', root], root)).text).toContain(
      'ts 1 file unverified (an import names no module)'
    )
  })

  it('a const the file names places the dynamic import it feeds, so the file is verified and its edge counted', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'internal/domain/loader.ts', "const P = '../storage/store.js'\nconst m = import(P)\n")
    write(root, 'internal/storage/store.ts', 'export const x = 1\n')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.unverified).toEqual([])
    expect(result.coverage.find((c) => c.language === 'ts')).toMatchObject({
      imports: 1,
      resolved: 1,
      unresolved: 0,
      unverified: 0,
      parseErrors: 0
    })
  })

  it('in Go too: a call left open after the imports leaves them evaluated', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(
      root,
      'internal/domain/late.go',
      'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nfunc F() { _ = fmt.Sprint(\n'
    )
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    const result = answer.result as RuleLintResult
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/late.go'])
    expect(result.unverified).toEqual([])
    expect(result.coverage.find((c) => c.language === 'go')).toMatchObject({ unverified: 0, parseErrors: 1 })
    expect((await ruleLintVerb.run(['--root', root], root)).text).toContain(
      'go 2 imports resolved, 1 file with a parse error after their imports'
    )
  })
})

describe('a target names what a resolver places: a package directory, or a file', () => {
  const over = (targets: string, imported: Import) =>
    evaluate(
      mustRules(`version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: [${targets}]
        rationale: r
        remediation: m
`),
      [factsIn('internal/domain/x.ts', [imported])],
      { go: goCtx, revision }
    ).findings.map((f) => f.imported)

  it('a directory target matches the Go package, and what is under it matches the TypeScript file', () => {
    // A Go import of `…/internal/storage` resolves to the directory `internal/storage`.
    expect(over('"internal/storage"', ['../storage/index.js', 3, 'path', 'internal/storage'])).toEqual([
      'internal/storage'
    ])
    expect(over('"internal/storage"', ['../storage/store.js', 3, 'path', 'internal/storage/store.ts'])).toEqual([])
    expect(over('"internal/storage/**"', ['../storage/store.js', 3, 'path', 'internal/storage/store.ts'])).toEqual([
      'internal/storage/store.ts'
    ])
    // `dir/**` is the directory itself, but as the end of a deeper path (a Kotlin or Java source root) only what is under it.
    expect(over('"internal/storage/**"', ['../storage/index.js', 3, 'path', 'internal/storage'])).toEqual([
      'internal/storage'
    ])
    expect(
      over('"internal/storage/**"', ['../storage/index.js', 3, 'path', 'src/main/kotlin/internal/storage'])
    ).toEqual([])
    expect(over('"internal/storage"', ['../storage/index.js', 3, 'path', 'src/main/kotlin/internal/storage'])).toEqual([
      'src/main/kotlin/internal/storage'
    ])
  })
})

// ---------------------------------------------------------------------------
// A target that names a folder alone cannot match what is under it
// ---------------------------------------------------------------------------

describe('a target that names a folder alone cannot match the files under it: the lint says so', () => {
  const FOLDER_ONLY = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: r
        remediation: m
`
  const TS_FILES = {
    'package.json': '{"name":"@x/mod","type":"module"}\n',
    'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }\n',
    'internal/storage/store.ts': 'export const x = 1\n',
    'internal/domain/order.ts': "import { x } from '../storage/store.js'\nexport const y = x\n"
  }
  const linted = (files: Record<string, string>, rulesFile: string = FOLDER_ONLY): string => repo(files, rulesFile)

  it('a TypeScript file under the folder is no finding, and the lint names the target and the form that would match', async () => {
    const root = linted(TS_FILES)
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.findings).toEqual([])
    expect(answer.result.hints).toEqual([
      {
        rule: 'domain/internal/storage',
        target: 'internal/storage',
        text: 'internal/storage names a folder. It matches only an import that resolves to that path (a Go or Python package, a Java or Kotlin star import), never the ts files under it; add "internal/storage/**" to match those.'
      }
    ])
    const text = await ruleLintVerb.run(['--root', root], root)
    expect(text.text).toContain('add "internal/storage/**" to match those')
    expect(answer.result.next).toBe(
      'A target names a folder alone: add to krudo/architecture/rules.yaml the form that matches the files under it, then run krudo rule lint again.'
    )
  })

  it('a Python package import resolves to the folder, so the target matches it; the hint still names the files under the folder', async () => {
    const root = linted({
      'internal/storage/__init__.py': '',
      'internal/storage/repo.py': 'X = 1\n',
      'internal/domain/order.py': 'from ..storage.repo import X\nimport internal.storage\n'
    })
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    // The package import resolves to the folder, so the target matches it and it is kept on the record;
    // the import of the file under the folder resolves to that file, which the target misses.
    expect(answer.result.grandfathered.map((f) => [f.line, f.imported])).toEqual([[2, 'internal/storage']])
    expect(answer.result.hints.map((hint) => hint.text)).toEqual([
      'internal/storage names a folder. It matches only an import that resolves to that path (a Go or Python package, a Java or Kotlin star import), never the python files under it; add "internal/storage/**" to match those.'
    ])
  })

  it('a Python import that resolves to a package under the folder matches no target, so the lint says what it silently misses', async () => {
    const root = linted({
      'internal/storage/__init__.py': '',
      'internal/storage/sub/__init__.py': '',
      'internal/domain/order.py': 'from ..storage.sub import X\n'
    })
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.findings).toEqual([])
    // The import resolves to the directory internal/storage/sub, which no target of the rule names: kept in silence.
    expect(answer.result.grandfathered).toEqual([])
    expect(answer.result.hints).toEqual([
      {
        rule: 'domain/internal/storage',
        target: 'internal/storage',
        text: 'internal/storage names a folder. It matches only an import that resolves to that path (a Go or Python package, a Java or Kotlin star import), never the python files under it; add "internal/storage/**" to match those.'
      }
    ])
  })

  it('a Python import that resolves to the folder itself matches the target, so nothing is silently missed: no hint', async () => {
    const root = linted({
      'internal/storage/__init__.py': '',
      'internal/domain/order.py': 'import internal.storage\n'
    })
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.findings).toEqual([])
    expect(answer.result.hints).toEqual([])
    // The package import is forbidden and kept on the record: nothing was silently missed.
    expect(answer.result.grandfathered.map((f) => [f.line, f.imported])).toEqual([[1, 'internal/storage']])
  })

  it('no hint when another target of the rule already matches every file under the folder; the hint stays when a sibling names only one of them', async () => {
    const rules = (targets: string): string =>
      FOLDER_ONLY.replace('targets: ["internal/storage"]', `targets: [${targets}]`)
    const files = { ...TS_FILES, 'internal/storage/extra.ts': 'export const z = 2\n' }
    const parent = linted(files, rules('"internal/**", "internal/storage"'))
    const parentAnswer = await ruleLintVerb.run(['--json', '--root', parent], parent)
    // Only store.ts is imported; what the parent glob adds is the file nobody imports yet.
    expect(parentAnswer.result.grandfathered.map((f) => f.imported)).toEqual(['internal/storage/store.ts'])
    expect(parentAnswer.result.hints).toEqual([])
    // The targets of a rule are taken together, and a Go file is matched by the folder itself:
    // neither keeps a hint away unless every other file under the folder is matched.
    const byTwo = linted(files, rules('"internal/storage", "internal/storage/store.ts", "internal/storage/extra.ts"'))
    expect((await ruleLintVerb.run(['--json', '--root', byTwo], byTwo)).result.hints).toEqual([])
    // repo() has already put a Go file directly under the folder.
    const withGo = linted(files, rules('"internal/storage", "internal/storage/**.ts"'))
    const withGoAnswer = await ruleLintVerb.run(['--json', '--root', withGo], withGo)
    // Nothing imports that Go file; it only sits under the folder, where the glob does not reach it.
    expect(withGoAnswer.result.grandfathered.map((f) => f.imported)).toEqual(['internal/storage/store.ts'])
    expect(withGoAnswer.result.hints).toEqual([])
    // The hint is decided on the imports that resolve under the folder: only store.ts is imported, and the
    // explicit target matches it; extra.ts is imported by nobody, so nothing is silently missed and no hint fires.
    const partly = linted(files, rules('"internal/storage", "internal/storage/store.ts"'))
    const partlyAnswer = await ruleLintVerb.run(['--json', '--root', partly], partly)
    expect(partlyAnswer.result.grandfathered.map((f) => f.imported)).toEqual(['internal/storage/store.ts'])
    expect(partlyAnswer.result.hints.map((hint) => hint.target)).toEqual([])
  })

  it('no hint when the rule forbids what is under the folder too, when no file of a language that imports files sits under it, or over a range', async () => {
    const bothRoot = linted(TS_FILES, BOTH_FORMS_OF_RULES)
    const both = await ruleLintVerb.run(['--json', '--root', bothRoot], bothRoot)
    // Committed with the repository, so already at the baseline: kept on the record, not a finding.
    expect(both.result.grandfathered.map((f) => f.imported)).toEqual(['internal/storage/store.ts'])
    expect(both.result.hints).toEqual([])
    const goRoot = linted({ 'internal/domain/order.go': GO_STORAGE })
    const goOnly = await ruleLintVerb.run(['--json', '--root', goRoot], goRoot)
    expect(goOnly.result.grandfathered.map((f) => f.imported)).toEqual(['internal/storage'])
    expect(goOnly.result.hints).toEqual([])
    const root = linted(TS_FILES)
    git(root, 'checkout', '-q', '-b', 'feat')
    write(root, 'internal/storage/extra.ts', 'export const z = 2\n')
    commit(root, 'more')
    const range = await ruleLintVerb.run(['--json', '--root', root, '--diff', 'main..feat'], root)
    expect(range.exit).toBe(0)
    expect(range.result.hints).toEqual([])
    // Nor over one path, even one that holds the folder: a hint claims something about the whole tree.
    const scoped = await ruleLintVerb.run(['--json', '--root', root, 'internal'], root)
    expect(scoped.exit).toBe(0)
    expect(scoped.result.hints).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// designs.languages scopes what the lint reads (§11, decision 27)
// ---------------------------------------------------------------------------

describe('designs.languages scopes what krudo rule lint reads', () => {
  const config = (body: string): string => `export default { runners: [], ${body} }\n`

  it('a file of a language outside the list is out of scope: not read, not counted, not unverified', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'scripts/tool.py', 'import os\n')
    write(root, 'web/a.ts', "import './nope.js'\n")
    // Without the allowlist the TypeScript file is unverified and fails the lint.
    expect((await ruleLintVerb.run(['--json', '--root', root], root)).exit).toBe(1)
    write(root, 'krudo.config.ts', config("designs: { languages: ['go'] }"))
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.coverage.map((c) => c.language)).toEqual(['go'])
    expect(result.unverified).toEqual([])
  })

  it('the list may repeat a language and name them in any order; the coverage line keeps its own order', async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'krudo.config.ts', config("designs: { languages: ['ts', 'go', 'ts'] }"))
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    // krudo.config.ts is the one TypeScript file: read and counted, never an importer.
    expect(result.coverage.map((c) => [c.language, c.files])).toEqual([
      ['go', 3],
      ['ts', 1]
    ])
  })

  it("krudo's own wiring is never an importer: krudo.config.ts and everything under krudo/", async () => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'krudo.config.ts', "export default { runners: [] }\nimport './internal/storage/store.js'\n")
    mkdirSync(join(root, 'krudo/executors'), { recursive: true })
    write(root, 'krudo/executors/app.ts', "import '../../internal/storage/store.js'\n")
    write(root, 'internal/storage/store.ts', 'export const x = 1\n')
    write(root, 'krudo/architecture/rules.yaml', BOTH_FORMS_OF_RULES)
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RuleLintResult
    expect(result.findings).toEqual([])
    expect(result.coverage.find((c) => c.language === 'ts')).toMatchObject({
      files: 3,
      imports: 2,
      resolved: 2,
      unverified: 0
    })
  })

  it('a language krudo does not read, an empty list, and a config that cannot be loaded are usage errors', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const unknown = repo({ 'internal/domain/order.go': GO_CLEAN })
    write(unknown, 'krudo.config.ts', config("designs: { languages: ['go', 'rust'] }"))
    const first = await ruleLintVerb.run(['--json', '--root', unknown], unknown)
    expect(first.exit).toBe(2)
    expect(first.diagnostics.join('\n')).toContain(
      'designs.languages in krudo.config.ts names "rust"; krudo reads go, ts, js, python, java, kotlin'
    )

    const empty = repo({ 'internal/domain/order.go': GO_CLEAN })
    write(empty, 'krudo.config.ts', config('designs: { languages: [] }'))
    const second = await ruleLintVerb.run(['--json', '--root', empty], empty)
    expect(second.exit).toBe(2)
    expect(second.diagnostics.join('\n')).toContain('designs.languages in krudo.config.ts is empty')

    const broken = repo({ 'internal/domain/order.go': GO_CLEAN })
    write(broken, 'krudo.config.ts', 'export default [1, 2, 3]\n')
    const third = await ruleLintVerb.run(['--json', '--root', broken], broken)
    expect(third.exit).toBe(2)
    expect(third.diagnostics.join('\n')).toContain('krudo.config.ts could not be loaded')
  })
})

describe('the rule lint command', () => {
  it('prints its help with --help and exits 0', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      out += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await ruleLint.main(['--help'], process.cwd())).toBe(0)
    expect(out).toContain('krudo rule lint')
    expect(out).toContain('relative to the current directory')
    expect(out).toContain('--baseline')
  })
})

// ---------------------------------------------------------------------------
// Opt-in timing (issue 30, step 1): a lint is measured, not watched —
// one stderr line behind DEBUG=krudo:lint, and silence without it
// ---------------------------------------------------------------------------

describe('rule lint timing behind DEBUG=krudo:lint (issue 30)', () => {
  /** A repo with a baseline the lint reads: the violation committed, then a further change committed. */
  const measured = (): string => {
    const root = repo({ 'internal/domain/order.go': GO_CLEAN, 'internal/app/app.go': GO_APP })
    write(root, 'internal/domain/violating.go', GO_STORAGE)
    commit(root, 'a violation')
    write(root, 'internal/domain/order.go', GO_STORAGE)
    commit(root, 'changed again')
    return root
  }

  it('with DEBUG=krudo:lint a run prints exactly one line: the baseline short sha, its file count, the two times', async () => {
    process.env['DEBUG'] = 'krudo:lint'
    try {
      const error = vi.spyOn(console, 'error')
      const answer = await ruleLintVerb.run(['--json', '--root', measured()], process.cwd())
      expect(answer.exit).toBe(0)
      expect(error).toHaveBeenCalledTimes(1)
      const line = String(error.mock.calls[0]![0])
      // The pinned format: `[krudo:lint] baseline <short>: <n> files, <ms> ms reading the baseline, <total> ms total`.
      expect(line).toMatch(
        /^\[krudo:lint\] baseline [0-9a-f]{7}: \d+ files, \d+ ms reading the baseline, \d+ ms total$/
      )
      expect(Number(/baseline [0-9a-f]{7}: (\d+) files,/.exec(line)![1])).toBeGreaterThanOrEqual(1)
    } finally {
      delete process.env['DEBUG']
    }
  })

  it('without the flag the same run prints no console.error at all', async () => {
    delete process.env['DEBUG']
    const error = vi.spyOn(console, 'error')
    await ruleLintVerb.run(['--json', '--root', measured()], process.cwd())
    expect(error).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// One process per pass (issue 30, step 2): a revision tree's facts arrive
// through Tree.readAll — one `git cat-file --batch` — under the same read
// contract; the working tree keeps reading per path
// ---------------------------------------------------------------------------

describe('the batch pre-read behind rule lint (issue 30)', () => {
  it('treeAt.readAll maps present paths to their committed text and omits a missing path', () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE, 'internal/app/app.go': GO_APP })
    const revision = git(root, 'rev-parse', 'HEAD')
    const all = treeAt(root, revision).readAll!([
      'internal/domain/old.go',
      'internal/app/app.go',
      'internal/domain/gone.go'
    ])
    expect(all.get('internal/domain/old.go')).toBe(GO_STORAGE)
    expect(all.get('internal/app/app.go')).toBe(GO_APP)
    expect(all.has('internal/domain/gone.go')).toBe(false)
  })

  it('treeAt keeps its single read: one file at a revision, absent as undefined', () => {
    const root = repo({ 'internal/domain/old.go': GO_STORAGE })
    const revision = git(root, 'rev-parse', 'HEAD')
    expect(treeAt(root, revision).read('internal/domain/old.go')).toBe(GO_STORAGE)
    expect(treeAt(root, revision).read('internal/domain/gone.go')).toBeUndefined()
  })

  it('workingTree offers no readAll: the working tree reads per path', () => {
    const root = repo({})
    expect(workingTree(root).readAll).toBeUndefined()
  })

  it('factsOf asks readAll once, with exactly the scoped sources, and read only for the config', () => {
    const reads: Array<string> = []
    const batched: Array<ReadonlyArray<string>> = []
    const tree: Tree = {
      files: ['go.mod', 'internal/app/app.go', 'internal/domain/old.go', 'internal/storage/store.go'],
      read: (path) => {
        reads.push(path)
        return path === 'go.mod' ? 'module github.com/x/mod\n\ngo 1.25\n' : undefined
      },
      readAll: (paths) => {
        batched.push(paths)
        return new Map([
          ['internal/app/app.go', GO_APP],
          ['internal/domain/old.go', GO_STORAGE],
          ['internal/storage/store.go', 'package storage\n\nvar X = 1\n']
        ])
      },
      revision: 'abc123'
    }
    const { facts } = factsOf(tree, '', undefined)
    // One call, exactly the scoped source paths in the order factsOf reads them.
    expect(batched).toEqual([['internal/app/app.go', 'internal/domain/old.go', 'internal/storage/store.go']])
    // The per-path read stayed with the config reads: go.mod, and no source path.
    expect(reads).toEqual(['go.mod'])
    expect(facts.map((fact) => fact.path)).toEqual([
      'internal/app/app.go',
      'internal/domain/old.go',
      'internal/storage/store.go'
    ])
  })

  it('a file present at the head and violating, absent at the baseline, is a new finding, never grandfathered', async () => {
    const root = repo({ 'internal/app/app.go': GO_APP })
    git(root, 'checkout', '-q', '-b', 'feat')
    write(root, 'internal/domain/new.go', GO_STORAGE)
    commit(root, 'new violation')
    const answer = await ruleLintVerb.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(1)
    const result = answer.result as RuleLintResult
    expect(result.findings.map((f) => f.path)).toEqual(['internal/domain/new.go'])
    expect(result.grandfathered).toEqual([])
  })
})
