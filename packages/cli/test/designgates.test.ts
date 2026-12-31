import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SymbolHit } from '@krudo/core'
import type { PlannerInterface, PlannerPhase } from '@krudo/agents'
import type { Evidence, Row } from '../src/evidencefacts.js'
import { gateNames, nextOf, type Design, type GateItem, type PassOver, type RawItem } from '../src/designstore.js'
import { workingTree } from '../src/rulelint.js'
import { buildSymbolTable } from '../src/symbols.js'
import {
  loadRules,
  numberItems,
  openItems,
  runGates,
  type AskFn,
  type GateDeps,
  type GateFacts
} from '../src/designgates.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-designgates-'))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

const RULES = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
      - targets: ["internal/rpc"]
        severity: warning
        rationale: The domain does not know the transport.
        remediation: Move the call behind a port.
`

/** A Go module with a domain, a storage and an app, and the rules file; the domain keeps the rules unless told otherwise. */
const goTree = (files: Record<string, string> = {}): string => {
  const root = scratch()
  write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
  write(root, 'krudo/architecture/rules.yaml', RULES)
  write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
  write(root, 'internal/app/app.go', 'package app\n\nvar X = 1\n')
  write(root, 'internal/domain/order.go', 'package domain\n\nimport "github.com/x/mod/internal/app"\n\nvar _ = app.X\n')
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  return root
}

const iface = (change: Partial<PlannerInterface> = {}): PlannerInterface => ({
  name: 'Save',
  signature: 'Save(key string): Promise<void>',
  path: 'internal/domain/order.go',
  new: false,
  ...change,
  rules: change.rules ?? []
})

const phases = (...paths: Array<{ path: string; new: boolean }>): ReadonlyArray<PlannerPhase> => [
  { name: 'One', goal: 'Do it.', tasks: [{ id: 'T1', title: 'Touch', paths }] }
]

const design = (change: Partial<Design> = {}): Design => ({
  id: 'd_0123456789ab',
  goal: 'Keep the domain clean',
  openedAt: '2026-12-22T10:00:00.000Z',
  baseCommit: 'none',
  source: 'planner',
  state: 'proposed',
  summary: 'Tidy.',
  decisions: [],
  interfaces: [],
  phases: phases({ path: 'internal/domain/order.go', new: false }),
  ...change
})

/** A scripted `ask`: answers by symbol, and a default that says no source is configured. */
type Answer = Partial<Evidence<Row>>

/** The scripted `ask`, and every question it was asked. */
const scriptedAsk = (
  answers: Readonly<Record<string, Answer>> = {}
): { readonly ask: AskFn; readonly calls: ReadonlyArray<string> } => {
  const calls: string[] = []
  const ask: AskFn = async (options) => {
    calls.push(`${options.question} ${options.target}`)
    return (answers[options.target] ?? {
      rows: [],
      found: false,
      target: undefined,
      unverified: [{ reason: 'no source is configured', verifiedBy: 'a source in designs.sources' }],
      disagreements: [],
      failed: [],
      coverage: [],
      sources: []
    }) as Awaited<ReturnType<AskFn>>
  }
  return { ask, calls }
}

const answered = (
  rows: ReadonlyArray<{ path: string; line?: number; name: string }>,
  target = { path: 'internal/domain/order.go', line: 1 }
): Answer => ({
  rows,
  found: true,
  target,
  unverified: [],
  disagreements: [],
  failed: [],
  coverage: [{ language: 'go', files: 3, sources: ['agent-lsp'] }],
  sources: [{ source: 'agent-lsp', query: 'callers Save', revision: 'none', digest: 'f'.repeat(64) }]
})

/** A table that answers every query with a hit at the fixture interface's file: the stub that keeps the old expectations. */
const stubSymbols = {
  lookup: (query: string): ReadonlyArray<SymbolHit> => [
    { name: query, kind: 'interface', path: 'internal/domain/order.go', line: 3, source: 'tree-sitter' }
  ]
}

const noSource: GateDeps = {
  configured: [],
  ask: scriptedAsk().ask,
  languages: undefined,
  symbols: stubSymbols
}

/** The real table over the fixture tree, as design.ts builds one: the realistic deps of a gate run. */
const withTable = async (root: string): Promise<GateDeps> => ({
  ...noSource,
  symbols: await buildSymbolTable(root, workingTree(root).files)
})
const facts = (root: string, design: Design, deps: GateDeps = noSource): GateFacts => ({ root, design, ...deps })

const texts = (items: ReadonlyArray<RawItem | GateItem>): ReadonlyArray<string> =>
  items.map((item) => `${item.kind} ${item.gate}: ${item.text}`)

// ---------------------------------------------------------------------------
// The rules file
// ---------------------------------------------------------------------------

describe('the gates read the rules file rule lint reads', () => {
  it('a missing rules file, and one that does not load, are refused with the message rule lint gives', () => {
    const root = scratch()
    expect(loadRules(root)).toEqual({
      ok: false,
      message:
        'no rules file at krudo/architecture/rules.yaml; create one (a layers file in the plainer-code v1alpha1 schema)'
    })
    write(root, 'krudo/architecture/rules.yaml', 'version: v1\n')
    expect(loadRules(root).ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// D2, touched paths; D5, interfaces
// ---------------------------------------------------------------------------

describe('D2: every touched path exists, or is marked new', () => {
  it('a path that is in the tree and one marked new both pass', async () => {
    const root = goTree()
    const run = await runGates(
      facts(
        root,
        design({
          phases: phases(
            { path: 'internal/domain/order.go', new: false },
            { path: 'internal/domain/new.go', new: true }
          )
        })
      )
    )
    expect(run.ok).toBe(true)
    if (!run.ok) return
    expect(run.items.filter((item) => item.gate === 'touched-paths')).toEqual([])
  })

  it('a path that is neither in the tree nor marked new is a finding; so is a new path that is already there', async () => {
    const root = goTree()
    const run = await runGates(
      facts(
        root,
        design({
          phases: phases(
            { path: 'internal/domain/missing.go', new: false },
            { path: 'internal/storage/store.go', new: true }
          )
        })
      )
    )
    expect(run.ok && texts(run.items)).toEqual([
      'finding touched-paths: internal/domain/missing.go is in no task as a new path and is not in the tree at HEAD',
      'finding touched-paths: internal/storage/store.go is marked new, and is already in the tree at HEAD'
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'touched-paths')?.status).toBe('finding')
  })

  it('a task that lists no path is a finding, read back from the file', async () => {
    const root = goTree()
    const run = await runGates(
      facts(root, design({ phases: [{ name: 'One', goal: 'g', tasks: [{ id: 'T9', title: 'Nothing', paths: [] }] }] }))
    )
    expect(run.ok && texts(run.items)).toEqual(['finding touched-paths: task "T9" lists no path'])
  })
})

describe('D5: every interface names a file and only rules of the rules file', () => {
  it('an interface on a file that exists, with annotations the rules file states, passes', async () => {
    const root = goTree()
    const run = await runGates(
      facts(root, design({ interfaces: [iface({ rules: ['domain/internal/storage', 'domain/internal/rpc'] })] }))
    )
    expect(run.ok && run.items.filter((item) => item.gate === 'interfaces')).toEqual([])
    // The blast-radius gate is the one that cannot run here.
    expect(run.ok && gateNames.filter((name) => run.gates.find((g) => g.gate === name)?.status !== 'clean')).toEqual([
      'blast-radius'
    ])
  })

  it('an interface on a file that is not there and not new, and an annotation whose layer or target is not in the rules, are findings', async () => {
    const root = goTree()
    const run = await runGates(
      facts(
        root,
        design({
          interfaces: [
            iface({ name: 'Gone', path: 'internal/domain/gone.go', rules: [] }),
            iface({ name: 'Save', rules: ['code/internal/storage', 'domain/nowhere', 'storage'] })
          ]
        })
      )
    )
    expect(run.ok && texts(run.items.filter((item) => item.gate === 'interfaces'))).toEqual([
      'finding interfaces: interface "Gone" names internal/domain/gone.go, which is not in the tree at HEAD and is not marked new',
      'finding interfaces: "code/internal/storage" of interface "Save" names no rule of krudo/architecture/rules.yaml',
      'finding interfaces: "domain/nowhere" of interface "Save" names no rule of krudo/architecture/rules.yaml',
      'finding interfaces: "storage" of interface "Save" is not layer/target'
    ])
  })

  it('when a task of the design edits the rules file, a rule the file does not hold yet is a finding, and the finding says why', async () => {
    const root = goTree()
    const run = await runGates(
      facts(
        root,
        design({
          interfaces: [iface({ name: 'Gate', rules: ['payments/src/http'] })],
          phases: [
            {
              name: 'Charge',
              goal: '',
              tasks: [
                {
                  id: 'T4',
                  title: 'Add the payments layer',
                  paths: [{ path: 'krudo/architecture/rules.yaml', new: false }]
                }
              ]
            }
          ]
        })
      )
    )
    expect(
      run.ok && texts(run.items.filter((item) => item.gate === 'interfaces' && item.text.includes('payments/src/http')))
    ).toEqual([
      'finding interfaces: "payments/src/http" of interface "Gate" names no rule of krudo/architecture/rules.yaml, and a task of this design edits that file: an interface is held only to the rules the file holds'
    ])
  })
})

// ---------------------------------------------------------------------------
// D5, the symbol check: an interface whose file exists names a symbol
// ---------------------------------------------------------------------------

describe('D5: an interface whose file exists names a symbol the table knows', () => {
  it('an interface whose name the table does not know in its file is a finding', async () => {
    // order.go declares no Save: `var _ = app.X` names nothing the table reads.
    const root = goTree()
    const run = await runGates(facts(root, design({ interfaces: [iface()] }), await withTable(root)))
    expect(run.ok && texts(run.items.filter((item) => item.gate === 'interfaces'))).toEqual([
      'finding interfaces: interface "Save" names no symbol of internal/domain/order.go in process'
    ])
    expect(run.ok && run.items.find((item) => item.gate === 'interfaces')).toMatchObject({
      key: 'interfaces:Save:internal/domain/order.go:no-symbol',
      path: 'internal/domain/order.go',
      severity: 'error'
    })
    expect(run.ok && run.gates.find((g) => g.gate === 'interfaces')?.status).toBe('finding')
  })

  it("a hit in another file is not a hit in the interface's file", async () => {
    const root = goTree({
      'internal/app/save.go': 'package app\n\ntype Save interface {\n\tSave(key string) error\n}\n'
    })
    const run = await runGates(facts(root, design({ interfaces: [iface()] }), await withTable(root)))
    // Save is declared, but in internal/app/save.go, not where the interface names.
    expect(run.ok && texts(run.items.filter((item) => item.gate === 'interfaces'))).toEqual([
      'finding interfaces: interface "Save" names no symbol of internal/domain/order.go in process'
    ])
  })

  it('a file no language reads (a .md file in the tree) is skipped, not a finding', async () => {
    const root = goTree({ 'internal/domain/NOTES.md': '# Notes\n\nThe port saves.\n' })
    const run = await runGates(
      facts(root, design({ interfaces: [iface({ path: 'internal/domain/NOTES.md' })] }), await withTable(root))
    )
    expect(run.ok && run.items.filter((item) => item.gate === 'interfaces')).toEqual([])
  })

  it('an interface whose name the table knows in its file passes', async () => {
    const root = goTree({
      'internal/domain/order.go': 'package domain\n\ntype Save interface {\n\tSave(key string) error\n}\n'
    })
    const run = await runGates(facts(root, design({ interfaces: [iface()] }), await withTable(root)))
    expect(run.ok && run.items.filter((item) => item.gate === 'interfaces')).toEqual([])
    expect(run.ok && run.gates.find((g) => g.gate === 'interfaces')?.status).toBe('clean')
  })

  it('an interface on a new file names no symbol yet, and is not asked for one', async () => {
    const root = goTree()
    const run = await runGates(
      facts(
        root,
        design({
          phases: phases({ path: 'internal/domain/new.go', new: true }),
          interfaces: [iface({ name: 'Load', path: 'internal/domain/new.go', new: true })]
        }),
        await withTable(root)
      )
    )
    expect(run.ok && run.items.filter((item) => item.gate === 'interfaces')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// D3, the layer gate
// ---------------------------------------------------------------------------

describe('D3: the layer gate', () => {
  const violating = 'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n'

  it('a touched file that imports what its layer forbids is a finding with the rule and the remediation', async () => {
    const root = goTree({ 'internal/domain/order.go': violating })
    const run = await runGates(facts(root, design()))
    expect(run.ok && texts(run.items.filter((item) => item.gate === 'layers'))).toEqual([
      'finding layers: internal/domain/order.go:3 imports internal/storage, which the layer domain forbids: The domain depends only on its own ports.'
    ])
    expect(run.ok && run.items[0]).toMatchObject({
      rule: 'domain/internal/storage',
      severity: 'error',
      path: 'internal/domain/order.go',
      line: 3,
      key: 'layers:domain/internal/storage:internal/domain/order.go:internal/storage'
    })
  })

  it('a file the design does not touch may violate: only the touched files are evaluated, and nothing is grandfathered', async () => {
    const root = goTree({ 'internal/domain/other.go': violating })
    const run = await runGates(facts(root, design()))
    expect(run.ok && run.items.filter((item) => item.gate === 'layers')).toEqual([])
  })

  it('a touched test file is exempt, as in rule lint', async () => {
    const root = goTree({ 'internal/domain/order_test.go': violating.replace('package domain', 'package domain') })
    const run = await runGates(
      facts(root, design({ phases: phases({ path: 'internal/domain/order_test.go', new: false }) }))
    )
    expect(run.ok && run.items.filter((item) => item.gate === 'layers')).toEqual([])
  })

  it('an import of a touched file that krudo could not place leaves the gate unverified, never clean', async () => {
    const root = goTree({
      'internal/domain/order.go': 'package domain\n\nimport "github.com/x/mod/internal/nowhere"\n\nvar _ = nowhere.X\n'
    })
    const run = await runGates(facts(root, design()))
    expect(run.ok && texts(run.items.filter((item) => item.gate === 'layers'))).toEqual([
      'unverified layers: the imports of internal/domain/order.go could not all be placed (package directory not found), so the layer gate could not run on it'
    ])
    expect(run.ok && run.items[0]?.verifiedBy).toBe('a directory internal/nowhere under the krudo root')
    expect(run.ok && run.gates.find((g) => g.gate === 'layers')?.status).toBe('unverified')
  })

  it('a cycle among resolved imports through a touched file is a finding naming the cycle; one through no touched file is not', async () => {
    const root = goTree({
      'internal/a/a.go': 'package a\n\nimport "github.com/x/mod/internal/b"\n\nvar _ = b.X\n',
      'internal/b/b.go': 'package b\n\nimport "github.com/x/mod/internal/a"\n\nvar _ = a.X\n'
    })
    const away = await runGates(facts(root, design()))
    expect(away.ok && away.items.filter((item) => item.key.startsWith('layers:cycle:'))).toEqual([])
    const through = await runGates(facts(root, design({ phases: phases({ path: 'internal/a/a.go', new: false }) })))
    expect(through.ok && texts(through.items.filter((item) => item.key.startsWith('layers:cycle:')))).toEqual([
      'finding layers: a cycle among resolved imports passes through the touched file internal/a/a.go: internal/a/a.go → internal/b/b.go → internal/a/a.go'
    ])
  })

  it('include.packages places a TypeScript file by its nearest package.json and a Kotlin file by the package it declares', async () => {
    const root = scratch()
    write(
      root,
      'krudo/architecture/rules.yaml',
      `version: v1alpha1
layers:
  - name: app
    include:
      packages: ["@shop/app"]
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
    )
    write(root, 'package.json', '{"name":"@shop/app","type":"module"}\n')
    write(root, 'src/internal/storage/store.ts', 'export const x = 1\n')
    write(root, 'src/app/cart.ts', "import { x } from '../internal/storage/store.js'\nexport const y = x\n")
    write(root, 'src/main/kotlin/com/x/repo/Repo.kt', 'package com.x.repo\n\nimport com.x.storage.Save\n\nclass Repo\n')
    write(root, 'src/main/kotlin/com/x/storage/Save.kt', 'package com.x.storage\n\nfun Save() {}\n')
    write(root, 'src/other/package.json', '{"name":"@shop/other"}\n')
    write(root, 'src/other/thing.ts', "import { x } from '../internal/storage/store.js'\nexport const y = x\n")
    const run = await runGates(
      facts(
        root,
        design({
          phases: phases(
            { path: 'src/app/cart.ts', new: false },
            { path: 'src/main/kotlin/com/x/repo/Repo.kt', new: false },
            { path: 'src/other/thing.ts', new: false }
          )
        })
      )
    )
    expect(run.ok && run.items.filter((item) => item.gate === 'layers').map((item) => [item.rule, item.path])).toEqual([
      ['app/internal/storage/**', 'src/app/cart.ts'],
      ['repo/com/x/storage/**', 'src/main/kotlin/com/x/repo/Repo.kt']
    ])
  })
})

// ---------------------------------------------------------------------------
// D4, the blast radius
// ---------------------------------------------------------------------------

describe('D4: the blast-radius gate asks the sources who calls each interface', () => {
  it('a claimed count equal to the rows the source returns is clean, and the callers are recorded', async () => {
    const root = goTree()
    const { ask, calls } = scriptedAsk({
      Save: answered([
        { path: 'internal/app/app.go', line: 7, name: 'wire' },
        { path: 'internal/b/b.go', name: 'b' }
      ])
    })
    const run = await runGates(facts(root, design({ interfaces: [iface({ callers: 2 })] }), { ...noSource, ask }))
    expect(run.ok && run.items.filter((item) => item.gate === 'blast-radius')).toEqual([])
    expect(run.ok && run.callers).toEqual([
      {
        interface: 'Save',
        path: 'internal/domain/order.go',
        source: 'agent-lsp',
        rows: [
          { path: 'internal/app/app.go', line: 7, name: 'wire' },
          { path: 'internal/b/b.go', name: 'b' }
        ]
      }
    ])
    expect(calls).toEqual(['callers Save'])
    expect(run.ok && run.sources.map((s) => s.source)).toEqual(['tree-sitter', 'agent-lsp'])
    expect(run.ok && run.sources[1]).toMatchObject({ source: 'agent-lsp', query: 'callers Save' })
  })

  it('an interface that is not new and claims no count is a finding naming what the source finds', async () => {
    const root = goTree()
    const { ask } = scriptedAsk({ Save: answered([{ path: 'internal/app/app.go', line: 7, name: 'wire' }]) })
    const run = await runGates(facts(root, design({ interfaces: [iface()] }), { ...noSource, ask }))
    expect(run.ok && texts(run.items)).toEqual([
      'finding blast-radius: interface "Save" is not new and claims no caller count; agent-lsp finds 1'
    ])
  })

  it('a claimed count that differs is a finding naming both numbers', async () => {
    const root = goTree()
    const { ask } = scriptedAsk({ Save: answered([{ path: 'internal/app/app.go', line: 7, name: 'wire' }]) })
    const run = await runGates(facts(root, design({ interfaces: [iface({ callers: 3 })] }), { ...noSource, ask }))
    expect(run.ok && texts(run.items)).toEqual([
      'finding blast-radius: interface "Save" claims 3 callers, and agent-lsp finds 1'
    ])
    expect(run.ok && run.items[0]?.key).toBe('blast-radius:Save:count')
  })

  it('with no source the gate is unverified, with what would verify it', async () => {
    const root = goTree()
    const run = await runGates(facts(root, design({ interfaces: [iface()] })))
    expect(run.ok && texts(run.items)).toEqual([
      'unverified blast-radius: who calls interface "Save" could not be asked: no source is configured'
    ])
    expect(run.ok && run.items[0]?.verifiedBy).toBe('a source in designs.sources')
    expect(run.ok && run.gates.find((g) => g.gate === 'blast-radius')?.status).toBe('unverified')
  })

  it('a source that knows no symbol of the name, or finds it in another file, does not verify the interface', async () => {
    const root = goTree()
    const unknown = scriptedAsk({
      Save: {
        rows: [],
        found: false,
        target: undefined,
        unverified: [],
        disagreements: [],
        failed: [],
        coverage: [],
        sources: []
      }
    })
    const first = await runGates(facts(root, design({ interfaces: [iface()] }), { ...noSource, ask: unknown.ask }))
    expect(first.ok && texts(first.items)).toEqual([
      'unverified blast-radius: who calls interface "Save" could not be asked: no source knows a symbol named Save'
    ])
    const elsewhere = scriptedAsk({ Save: answered([], { path: 'internal/app/other.go', line: 3 }) })
    const second = await runGates(facts(root, design({ interfaces: [iface()] }), { ...noSource, ask: elsewhere.ask }))
    // The interface claims no count either: both are said.
    expect(second.ok && texts(second.items)).toEqual([
      'finding blast-radius: interface "Save" names internal/domain/order.go, and agent-lsp finds the symbol at internal/app/other.go:3',
      'finding blast-radius: interface "Save" is not new and claims no caller count; agent-lsp finds 0'
    ])
  })

  it("krudo's own files are not code: a symbol a source finds only under krudo/ is not found, and a caller row under krudo/ is not a caller", async () => {
    const root = goTree()
    const own = { path: 'krudo/designs/d_0123456789ab/interfaces.md', line: 17, name: 'The port' }
    const elsewhere = scriptedAsk({ Save: answered([own], { path: own.path, line: own.line }) })
    const lost = await runGates(
      facts(root, design({ interfaces: [iface({ callers: 1 })] }), { ...noSource, ask: elsewhere.ask })
    )
    expect(lost.ok && texts(lost.items)).toEqual([
      'unverified blast-radius: who calls interface "Save" could not be asked: no source knows a symbol named Save'
    ])
    // Found in the code, with a row that is only the design's own text beside it.
    const mixed = scriptedAsk({ Save: answered([own, { path: 'internal/app/app.go', line: 7, name: 'wire' }]) })
    const run = await runGates(
      facts(root, design({ interfaces: [iface({ callers: 1 })] }), { ...noSource, ask: mixed.ask })
    )
    expect(run.ok && run.items).toEqual([])
    expect(run.ok && run.callers[0]!.rows).toEqual([{ path: 'internal/app/app.go', line: 7, name: 'wire' }])
  })

  it('an interface marked new is not asked, and the result says so', async () => {
    const root = goTree()
    const { ask, calls } = scriptedAsk()
    const run = await runGates(
      facts(
        root,
        design({
          phases: phases({ path: 'internal/domain/new.go', new: true }),
          interfaces: [iface({ name: 'Load', path: 'internal/domain/new.go', new: true })]
        }),
        { ...noSource, ask }
      )
    )
    expect(run.ok && run.items.filter((item) => item.gate === 'blast-radius')).toEqual([])
    expect(run.ok && run.callers).toEqual([
      {
        interface: 'Load',
        path: 'internal/domain/new.go',
        source: 'none',
        rows: [],
        note: 'new: nothing calls it at the head'
      }
    ])
    expect(calls).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Numbering and pass-overs (decision 54)
// ---------------------------------------------------------------------------

describe('the items of a gate run are numbered, and a pass-over is remembered by key', () => {
  const raw: ReadonlyArray<RawItem> = [
    { kind: 'finding', gate: 'layers', key: 'layers:one', severity: 'error', text: 'one' },
    { kind: 'unverified', gate: 'blast-radius', key: 'blast-radius:two:unverified', severity: 'error', text: 'two' },
    { kind: 'finding', gate: 'layers', key: 'layers:three', severity: 'warning', text: 'three' },
    {
      kind: 'unverified',
      gate: 'layers',
      key: 'layers:four:unverified',
      severity: 'error',
      text: 'four',
      verifiedBy: 'a resolver'
    }
  ]
  const passed: ReadonlyArray<PassOver> = [
    { key: 'layers:three', reason: 'Known and accepted', at: '2026-12-22T11:00:00.000Z', by: 'Kay' }
  ]

  it('findings first, then the unverified checks; a passed item keeps its number and carries the pass', () => {
    const items = numberItems(raw, passed)
    expect(items.map((item) => [item.n, item.kind, item.key])).toEqual([
      [1, 'finding', 'layers:one'],
      [2, 'finding', 'layers:three'],
      [3, 'unverified', 'blast-radius:two:unverified'],
      [4, 'unverified', 'layers:four:unverified']
    ])
    expect(items[1]!.passed).toEqual({ reason: 'Known and accepted', at: '2026-12-22T11:00:00.000Z', by: 'Kay' })
    expect(items[0]!.passed).toBeUndefined()
    expect(items[3]!.verifiedBy).toBe('a resolver')
  })

  it('what is open is what no pass covers; a pass that names nothing is not an item', () => {
    const items = numberItems(raw, passed)
    expect(openItems(items).map((item) => item.n)).toEqual([1, 3, 4])
    expect(items.find((item) => item.n === 9)).toBeUndefined()
  })

  it('the gates say clean, finding or unverified, in the order D2 to D5, and a gate with nothing to check is clean', async () => {
    const root = goTree({
      'internal/domain/order.go': 'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n'
    })
    const run = await runGates(facts(root, design({ interfaces: [iface()] })))
    expect(run.ok && run.gates).toEqual([
      { gate: 'touched-paths', status: 'clean' },
      { gate: 'layers', status: 'finding' },
      { gate: 'blast-radius', status: 'unverified' },
      { gate: 'interfaces', status: 'clean' }
    ])
    expect(run.ok && run.revision).toBe('none')
    expect(nextOf({ id: 'd_0123456789ab', state: 'proposed' })).toBe('krudo feature agree d_0123456789ab shape')
  })
})
