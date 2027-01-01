import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRootPath } from '@krudo/agents'
import type { SymbolTable } from '@krudo/core'
import { defaultRulesPath, parseRules, type Rules } from './archrules.js'
import type { Coverage, Source } from './codefacts.js'
import type { Design, GateItem, GateName, GateStatus, InterfaceCallers, PassOver, RawItem } from './designstore.js'
import { gateNames } from './designstore.js'
import type { AskOptions, Evidence, Row } from './evidencefacts.js'
import { evaluate, factsOf, isKrudoOwn, isTestFile, workingTree, type FileFacts } from './rulelint.js'
import type { ConfiguredSource } from './sources.js'
import { languageOf, type Language } from './syntax.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A row as the sources give it through `ask`: a place and a name, marked with its source. */
export type AskedRow = Row & { readonly source: string; readonly line?: number | undefined }

/** The question every gate asks the sources (F13): the real `ask` of `evidencefacts.ts`, or one a test scripts. */
export type AskFn = (options: AskOptions) => Promise<Evidence<AskedRow>>

/** What a gate run needs beside the tree and the rules. */
export interface GateDeps {
  /** The sources as the config names them. */
  readonly configured: ReadonlyArray<ConfiguredSource>
  readonly ask: AskFn
  /** `designs.languages`; undefined: every language krudo reads. */
  readonly languages: ReadonlyArray<Language> | undefined
  /** The in-process symbols of the tree, built by the caller; the gate never builds one itself. */
  readonly symbols: SymbolTable
}

/** A design, its krudo root, and what the gates may ask. */
export interface GateFacts extends GateDeps {
  /** The krudo root, absolute. */
  readonly root: string
  readonly design: Design
}

/** What a gate run gives before it is written: the items, and the basis of the run (F1, F12). */
export interface RawRun {
  readonly revision: string
  readonly gates: ReadonlyArray<{ readonly gate: GateName; readonly status: GateStatus }>
  readonly items: ReadonlyArray<RawItem>
  readonly callers: ReadonlyArray<InterfaceCallers>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
}

/** What the four code gates came to: the run at the head, or the message that stopped them. */
export type GateRunResult = ({ readonly ok: true } & RawRun) | { readonly ok: false; readonly message: string }

// ---------------------------------------------------------------------------
// The rules file
// ---------------------------------------------------------------------------

/** Reads the rules file `rule lint` reads, with its messages (A4: no rules file is a usage error naming the path). */
export const loadRules = (
  root: string
): { readonly ok: true; readonly rules: Rules } | { readonly ok: false; readonly message: string } => {
  const file = join(root, defaultRulesPath)
  if (!existsSync(file)) {
    return {
      ok: false,
      message: `no rules file at ${defaultRulesPath}; create one (a layers file in the plainer-code v1alpha1 schema)`
    }
  }
  const parsed = parseRules(readFileSync(file, 'utf8'))
  return parsed.ok
    ? parsed
    : { ok: false, message: `the rules file at ${defaultRulesPath} does not load:\n  ${parsed.reasons.join('\n  ')}` }
}

/** Every rule id the rules file states: a layer and one of the targets it forbids. */
export const ruleIdsOf = (rules: Rules): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const layer of rules.layers) {
    for (const forbid of layer.forbidImport) {
      for (const target of forbid.targets) ids.add(`${layer.name}/${target}`)
    }
  }
  return ids
}

// ---------------------------------------------------------------------------
// Cycles among resolved imports (D3)
// ---------------------------------------------------------------------------

/** A file that is never an importer under the layer rules: krudo's own wiring, or a test file. */
const isExempt = (path: string): boolean => isKrudoOwn(path) || isTestFile(path)

/**
 * The cycles among resolved imports that pass through a touched file. An
 * import that resolves to a directory (a Go package, a Python package, a JVM
 * star import) is an edge to every file of the importing file's language
 * directly in that directory. Test files and krudo's own wiring are left out,
 * as they are of the layer rules. Each cycle is walked from its smallest
 * file, so the same cycle is one finding whatever entry it was found from.
 */
export const cyclesThrough = (
  facts: ReadonlyArray<FileFacts>,
  touched: ReadonlySet<string>
): ReadonlyArray<ReadonlyArray<string>> => {
  const byPath = new Set(facts.map((fact) => fact.path))
  const edges = new Map<string, Array<string>>()
  for (const fact of facts) {
    if (fact.extraction.kind !== 'imports' || isExempt(fact.path)) continue
    const targets = new Set<string>()
    for (const imported of fact.imports) {
      if (imported.resolution.kind !== 'path') continue
      const to = imported.resolution.path
      if (byPath.has(to)) {
        targets.add(to)
        continue
      }
      for (const other of facts) {
        if (other.language !== fact.language || !other.path.startsWith(`${to}/`)) continue
        if (!other.path.slice(to.length + 1).includes('/')) targets.add(other.path)
      }
    }
    edges.set(fact.path, [...targets].sort())
  }

  const cycles: Array<ReadonlyArray<string>> = []
  const seen = new Set<string>()
  const state = new Map<string, number>()
  const stack: Array<string> = []
  const visit = (node: string): void => {
    state.set(node, 1)
    stack.push(node)
    for (const next of edges.get(node) ?? []) {
      if (state.get(next) === 1) {
        const cycle = stack.slice(stack.indexOf(next))
        if (!cycle.some((path) => touched.has(path))) continue
        const key = [...cycle].sort().join('\n')
        if (seen.has(key)) continue
        seen.add(key)
        const least = cycle.reduce((a, b) => (b.localeCompare(a) < 0 ? b : a))
        const at = cycle.indexOf(least)
        cycles.push([...cycle.slice(at), ...cycle.slice(0, at), least])
      } else if (!state.has(next)) {
        visit(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }
  for (const node of [...edges.keys()].sort()) if (!state.has(node)) visit(node)
  return cycles
}

// ---------------------------------------------------------------------------
// The gates (D2–D5)
// ---------------------------------------------------------------------------

/** Every path a task touches, in the order of the tasks. */
const taskPaths = (design: Design): ReadonlyArray<{ readonly path: string; readonly new: boolean }> =>
  design.phases.flatMap((phase) => phase.tasks.flatMap((task) => task.paths))

/** Whether an annotation is shaped `layer/target`, before the rules file is asked whether it states it. */
const isRuleAnnotation = (annotation: string): boolean => /^[^/\s]+\/\S/.test(annotation)

/**
 * Runs the four code gates over a design at the head of its krudo root. It
 * reads the tree and the rules, and asks the sources through the one `ask`
 * the evidence verbs use; it decides, and never calls a model (F13). A gate
 * that could not run is `unverified`, never clean (A5).
 */
export const runGates = async (facts: GateFacts): Promise<GateRunResult> => {
  const { root, design, ask, configured, languages } = facts
  const rules = loadRules(root)
  if (!rules.ok) return rules

  const tree = workingTree(root)
  const inTree = new Set(tree.files)
  const items: Array<RawItem> = []
  const finding = (item: Omit<RawItem, 'kind'> & { readonly kind?: 'finding' }): void => {
    items.push({ kind: 'finding', ...item })
  }
  const unverified = (item: Omit<RawItem, 'kind' | 'severity'> & { readonly severity?: 'error' }): void => {
    items.push({ kind: 'unverified', severity: 'error', ...item })
  }

  // D2: every task lists a path, and every path it touches is in the tree, or is marked new.
  for (const task of design.phases.flatMap((phase) => phase.tasks)) {
    if (task.paths.length === 0) {
      finding({
        gate: 'touched-paths',
        key: `touched-paths:${task.id}:no-path`,
        severity: 'error',
        text: `task "${task.id}" lists no path`
      })
    }
    for (const { path, new: isNew } of task.paths) {
      if (!isRootPath(path)) {
        finding({
          gate: 'touched-paths',
          key: `touched-paths:${path}:not-a-path`,
          path,
          severity: 'error',
          text: `${path} is not a path under the krudo root`
        })
      } else if (!isNew && !inTree.has(path)) {
        finding({
          gate: 'touched-paths',
          key: `touched-paths:${path}:missing`,
          path,
          severity: 'error',
          text: `${path} is in no task as a new path and is not in the tree at HEAD`
        })
      } else if (isNew && inTree.has(path)) {
        finding({
          gate: 'touched-paths',
          key: `touched-paths:${path}:already-there`,
          path,
          severity: 'error',
          text: `${path} is marked new, and is already in the tree at HEAD`
        })
      }
    }
  }

  // D5: every interface names a file, and every annotation a rule of the rules file.
  const ids = ruleIdsOf(rules.rules)
  // A task that edits the rules file may mean to add a rule. The gate reads the file as it is, so a rule it
  // does not hold is still named, and the finding says why.
  const editsRules = taskPaths(design).some((touched) => touched.path === defaultRulesPath)
  for (const iface of design.interfaces) {
    if (iface.path === '') {
      finding({
        gate: 'interfaces',
        key: `interfaces:${iface.name}:no-file`,
        severity: 'error',
        text: `interface "${iface.name}" names no file`
      })
    } else if (!isRootPath(iface.path)) {
      finding({
        gate: 'interfaces',
        key: `interfaces:${iface.name}:${iface.path}:not-a-path`,
        path: iface.path,
        severity: 'error',
        text: `${iface.path} of interface "${iface.name}" is not a path under the krudo root`
      })
    } else if (!iface.new && !inTree.has(iface.path)) {
      finding({
        gate: 'interfaces',
        key: `interfaces:${iface.name}:path`,
        path: iface.path,
        severity: 'error',
        text: `interface "${iface.name}" names ${iface.path}, which is not in the tree at HEAD and is not marked new`
      })
    } else if (iface.new && inTree.has(iface.path)) {
      finding({
        gate: 'interfaces',
        key: `interfaces:${iface.name}:path-new`,
        path: iface.path,
        severity: 'error',
        text: `interface "${iface.name}" marks ${iface.path} new, and it is already in the tree at HEAD`
      })
    } else if (inTree.has(iface.path)) {
      // The file exists: its interface must name a symbol the table read in process.
      // A file no language reads cannot be asked for a symbol, so it is skipped.
      if (languageOf(iface.path) !== undefined) {
        const hits = facts.symbols.lookup(iface.name).filter((hit) => hit.path === iface.path)
        if (hits.length === 0) {
          finding({
            gate: 'interfaces',
            key: `interfaces:${iface.name}:${iface.path}:no-symbol`,
            path: iface.path,
            severity: 'error',
            text: `interface "${iface.name}" names no symbol of ${iface.path} in process`
          })
        }
      }
    }
    for (const rule of iface.rules) {
      if (!isRuleAnnotation(rule)) {
        finding({
          gate: 'interfaces',
          key: `interfaces:${iface.name}:rule:${rule}`,
          rule,
          severity: 'error',
          text: `"${rule}" of interface "${iface.name}" is not layer/target`
        })
      } else if (!ids.has(rule)) {
        finding({
          gate: 'interfaces',
          key: `interfaces:${iface.name}:rule:${rule}`,
          rule,
          severity: 'error',
          text: `"${rule}" of interface "${iface.name}" names no rule of ${defaultRulesPath}${
            editsRules
              ? ', and a task of this design edits that file: an interface is held only to the rules the file holds'
              : ''
          }`
        })
      }
    }
  }

  // D3: the rules over the imports of the touched files that exist, by the one evaluator `rule lint` runs.
  const touched = new Set(
    taskPaths(design)
      .filter((p) => !p.new && inTree.has(p.path))
      .map((p) => p.path)
  )
  const treeFacts = factsOf(tree, '', languages)
  const context = treeFacts.context
  const evaluation = evaluate(
    rules.rules,
    treeFacts.facts.filter((fact) => touched.has(fact.path)),
    { go: context.go, revision: tree.revision, packageOf: context.packageOf }
  )
  for (const found of evaluation.findings) {
    finding({
      gate: 'layers',
      key: `layers:${found.rule}:${found.path}:${found.imported}`,
      path: found.path,
      line: found.line,
      rule: found.rule,
      severity: found.severity,
      text: `${found.path}:${found.line} imports ${found.imported}, which the layer ${found.layer} forbids: ${found.rationale}`
    })
  }
  for (const notPlaced of evaluation.unverified) {
    unverified({
      gate: 'layers',
      key: `layers:${notPlaced.path}:unverified`,
      path: notPlaced.path,
      text: `the imports of ${notPlaced.path} could not all be placed (${notPlaced.reason}), so the layer gate could not run on it`,
      verifiedBy: notPlaced.verifiedBy
    })
  }
  for (const cycle of cyclesThrough(treeFacts.facts, touched)) {
    const through = cycle.find((path) => touched.has(path))!
    // The cycle is walked from its smallest file and closes on it.
    const walked = cycle.join(' → ')
    finding({
      gate: 'layers',
      key: `layers:cycle:${cycle[0]!}`,
      path: through,
      severity: 'error',
      text: `a cycle among resolved imports passes through the touched file ${through}: ${walked}`
    })
  }

  // D4: who calls each interface, asked of the sources (decision 52).
  const callers: Array<InterfaceCallers> = []
  const sources: Array<Source> = [
    { source: 'tree-sitter', query: 'imports', revision: tree.revision, digest: treeFacts.digest }
  ]
  for (const iface of design.interfaces) {
    if (iface.new || !inTree.has(iface.path)) {
      callers.push({
        interface: iface.name,
        path: iface.path,
        source: 'none',
        rows: [],
        note: iface.new ? 'new: nothing calls it at the head' : `not at the head: ${iface.path}`
      })
      continue
    }
    const evidence = await ask({
      root,
      files: tree.files,
      revision: tree.revision,
      wanted: tree.revision,
      configured,
      languages,
      question: 'callers',
      target: iface.name
    })
    const source = evidence.sources[0]?.source ?? 'none'
    // krudo's own files are not code (decision 29): a symbol or a caller a source reads in them is neither.
    const rows = evidence.rows
      .filter((row) => !isKrudoOwn(row.path))
      .map((row) => ({ path: row.path, ...(row.line !== undefined ? { line: row.line } : {}), name: row.name }))
    const target = evidence.target !== undefined && !isKrudoOwn(evidence.target.path) ? evidence.target : undefined
    const found = evidence.found && (target !== undefined || rows.length > 0)
    for (const answered of evidence.sources) {
      if (!sources.some((s) => s.source === answered.source && s.query === answered.query)) sources.push(answered)
    }
    if (evidence.unverified.length > 0) {
      callers.push({ interface: iface.name, path: iface.path, source: 'none', rows: [] })
      unverified({
        gate: 'blast-radius',
        key: `blast-radius:${iface.name}:unverified`,
        path: iface.path,
        text: `who calls interface "${iface.name}" could not be asked: ${evidence.unverified[0]!.reason}`,
        verifiedBy: evidence.unverified[0]!.verifiedBy
      })
      continue
    }
    callers.push({ interface: iface.name, path: iface.path, source, rows })
    if (!found) {
      unverified({
        gate: 'blast-radius',
        key: `blast-radius:${iface.name}:unknown`,
        path: iface.path,
        text: `who calls interface "${iface.name}" could not be asked: no source knows a symbol named ${iface.name}`,
        verifiedBy: `a source that knows the symbol at ${iface.path}`
      })
      continue
    }
    if (target !== undefined && target.path !== iface.path) {
      finding({
        gate: 'blast-radius',
        key: `blast-radius:${iface.name}:elsewhere`,
        path: iface.path,
        line: target.line,
        severity: 'error',
        text: `interface "${iface.name}" names ${iface.path}, and ${source} finds the symbol at ${target.path}:${target.line}`
      })
    }
    if (iface.callers === undefined) {
      finding({
        gate: 'blast-radius',
        key: `blast-radius:${iface.name}:no-claim`,
        path: iface.path,
        severity: 'error',
        text: `interface "${iface.name}" is not new and claims no caller count; ${source} finds ${rows.length}`
      })
    }
    if (iface.callers !== undefined && iface.callers !== rows.length) {
      finding({
        gate: 'blast-radius',
        key: `blast-radius:${iface.name}:count`,
        path: iface.path,
        severity: 'error',
        text: `interface "${iface.name}" claims ${iface.callers} callers, and ${source} finds ${rows.length}`
      })
    }
  }

  const statusOf = (gate: GateName): GateStatus => {
    if (items.some((item) => item.gate === gate && item.kind === 'finding')) return 'finding'
    return items.some((item) => item.gate === gate) ? 'unverified' : 'clean'
  }
  return {
    ok: true,
    revision: tree.revision,
    gates: gateNames.map((gate) => ({ gate, status: statusOf(gate) })),
    items,
    callers,
    coverage: evaluation.coverage,
    sources
  }
}

// ---------------------------------------------------------------------------
// Numbering and pass-overs (decision 54)
// ---------------------------------------------------------------------------

/** Numbers a run's items: the findings first, then the unverified checks, each in the order of the gates; a passed item carries its pass. A design's gates and a change's number the same way. */
export const numberItems = <G extends string>(
  items: ReadonlyArray<RawItem<G>>,
  passes: ReadonlyArray<PassOver>
): ReadonlyArray<GateItem<G>> => {
  const passed = new Map(passes.map((pass) => [pass.key, pass]))
  const ordered = [
    ...items.filter((item) => item.kind === 'finding'),
    ...items.filter((item) => item.kind === 'unverified')
  ]
  return ordered.map((item, index) => {
    const pass = passed.get(item.key)
    return {
      ...item,
      n: index + 1,
      ...(pass !== undefined ? { passed: { reason: pass.reason, at: pass.at, by: pass.by } } : {})
    }
  })
}

/** The items that still block: those no pass covers. */
export const openItems = <G extends string>(items: ReadonlyArray<GateItem<G>>): ReadonlyArray<GateItem<G>> =>
  items.filter((item) => item.passed === undefined)
