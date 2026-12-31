import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { KrudoConfig } from '@krudo/core'
import {
  type Rules,
  type Severity,
  defaultRulesPath,
  matchGlob,
  matchGlobPath,
  parseRules,
  ruleId
} from './archrules.js'
import { count, coverageLine, type Coverage, type Source, type UnverifiedFile } from './codefacts.js'
import { type Command, err, UsageError } from './command.js'
import {
  batchReadBlobs,
  canonical,
  codeRoot,
  defaultBranch,
  diffNames,
  filesAt,
  headSha,
  mergeBase,
  readBlob,
  readWorktree,
  REVISION_PATTERN,
  revParse,
  throwIfNotRevision,
  underRoot,
  worktreeFiles
} from './gitrev.js'
import { type GoContext, type Resolution, type ResolveContext, resolveContext, resolveImports } from './resolvers.js'
import { extractImports, languageOf, languages, type Language, type ShortList, sourceFiles } from './syntax.js'
import { bad, caution, good, head, quiet } from './style.js'
import { loadKrudoConfig } from './krudoconfig.js'
import { emit, type Verb, type VerbResult } from './verb.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One architecture violation (A3): the rule, the file and line, and what it saw. */
export interface Finding {
  /** The rule id: the layer and the target it forbids. */
  readonly rule: string
  readonly layer: string
  readonly severity: Severity
  /** The file with the import, relative to the krudo root. */
  readonly path: string
  /** The import line, 1-based. */
  readonly line: number
  /** The importing file; the same as `path`, spelled out so the evidence reads `importer → imported`. */
  readonly importer: string
  /** What was imported: its path under the krudo root, or the specifier when it is external. */
  readonly imported: string
  readonly rationale: string
  readonly remediation: string
  /** What saw the import (F1). */
  readonly source: 'tree-sitter'
  /** The revision the file was read at. */
  readonly revision: string
  /** A digest of the file the finding rests on. */
  readonly digest: string
}

/** What a lint was measured from: the revision, the branch or revision that named it, and how it was chosen. */
export interface Baseline {
  readonly revision: string
  /** The default branch krudo found, the revision as `--baseline` gave it, the range as `--diff` gave it, or `none`. */
  readonly from: string
  /** `merge-base`: the merge-base with the default branch. `given`: the revision `--baseline` named, used as given. `diff`: the base of the range `--diff` named. `none`: every violation is new. */
  readonly how: 'merge-base' | 'given' | 'diff' | 'none'
}

/** What `--diff <a..b>` read (decision 66): the range as it was given, its two revisions, and the files that differ between them. */
export interface DiffRange {
  readonly from: string
  readonly base: string
  readonly head: string
  /** Every file that differs, deleted ones included, by path under the krudo root. */
  readonly files: ReadonlyArray<string>
}

/** The result of `krudo rule lint`, identical on every door (P1). */
export interface RuleLintResult {
  /** The rules file, relative to the krudo root. */
  readonly rules: string
  readonly baseline: Baseline
  /** The range `--diff` named and what it holds; absent for a lint of the working tree. */
  readonly diff?: DiffRange | undefined
  /**
   * Nothing in the scope was a file of a language krudo reads: the scope as the line names it.
   * Absent when files were read. The discriminant lives on the result, not on factsOf's
   * TreeFacts: a facts list there is empty whenever files are left out quietly — unreadable, or
   * of a language outside allowed — and carries no verdict of its own; the verdict belongs to
   * the result, the one shape every door sees (P1).
   */
  readonly emptyScope?: string
  /** The violations new since the baseline. These fail the lint. */
  readonly findings: ReadonlyArray<Finding>
  /** The violations already present at the baseline: kept on the record, never failing (A2). */
  readonly grandfathered: ReadonlyArray<Finding>
  readonly unverified: ReadonlyArray<UnverifiedFile>
  /** Targets that name a folder alone, over imports that resolve under them and match no other target of their rule; a note, never a finding. */
  readonly hints: ReadonlyArray<Hint>
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
  readonly next: string
  /** A lint writes nothing, so there is no report. */
  readonly report: ''
}

/** A forbid target that cannot match the imports that resolve under the folder it names. */
export interface Hint {
  /** The rule it belongs to, as a finding would name it. */
  readonly rule: string
  readonly target: string
  readonly text: string
}

/** The facts of one file, as the extractor and the resolver produced them (F5). */
export interface FileFacts {
  readonly path: string
  readonly language: Language
  /** A digest of the file as read. */
  readonly digest: string
  readonly extraction:
    | {
        readonly kind: 'imports'
        readonly parseError: boolean
        /** Why the list may be short; undefined when it is whole (decision 24). */
        readonly listShort: ShortList | undefined
      }
    | { readonly kind: 'unverified'; readonly reason: string; readonly verifiedBy: string }
  readonly imports: ReadonlyArray<{
    readonly specifier: string
    readonly line: number
    readonly resolution: Resolution
  }>
}

/** What the evaluator needs: the resolvers' context and the revision the facts were read at. */
export interface EvaluateContext {
  readonly go: GoContext
  readonly revision: string
  /** The package a file belongs to, by language (decision 51); undefined: only Go is placed by package. */
  readonly packageOf?: ((path: string, language: Language) => string | undefined) | undefined
}

/** What the evaluator returns. */
export interface Evaluation {
  readonly findings: ReadonlyArray<Finding>
  readonly unverified: ReadonlyArray<UnverifiedFile>
  readonly coverage: ReadonlyArray<Coverage>
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** One opt-in timing line on stderr, and only when DEBUG names krudo:lint: a lint is measured, not watched. */
const debugLint = (line: string): void => {
  if ((process.env['DEBUG'] ?? '').split(',').includes('krudo:lint')) console.error(`[krudo:lint] ${line}`)
}

/** A script test file, as vitest, jest and Playwright collect them: `a.test.ts`, `a.spec.tsx`, `a.test.mjs`. */
const scriptTest = (path: string): boolean => /\.(test|spec)\.[cm]?[jt]sx?$/.test(path)

/** A JVM test class, as Maven and Gradle collect them: a name ending `Test`, `Tests`, `TestCase` or `IT`. */
const jvmTest = (path: string): boolean => /(?:Test|Tests|TestCase|IT)\.(?:java|kts|kt)$/.test(path)

/** The file krudo is configured in, at the krudo root. */
export const krudoConfigFile = 'krudo.config.ts'

/** krudo's own wiring at the krudo root: the config binds the runners, and `krudo/` holds the testing layer. Both import the whole application on purpose. */
export const isKrudoOwn = (path: string): boolean => path === krudoConfigFile || path.startsWith('krudo/')

/** Files that legitimately wire everything, so are never importers: the test files a framework collects, by language. */
const testFileOf: Readonly<Record<Language, (path: string) => boolean>> = {
  go: (path) => path.endsWith('_test.go'),
  ts: scriptTest,
  js: scriptTest,
  python: (path) => /(?:^|\/)test_[^/]*\.py$/.test(path) || path.endsWith('_test.py'),
  java: jvmTest,
  kotlin: jvmTest
}

/** Whether a file is one a framework collects as a test, in its own language; false for a file of a language krudo does not read. */
export const isTestFile = (path: string): boolean => {
  const language = languageOf(path)
  return language !== undefined && testFileOf[language](path)
}

/** The Go package path of a file: the module path and its directory. */
const goPackageOf = (path: string, module: string | undefined): string | undefined => {
  if (module === undefined) return undefined
  const at = path.lastIndexOf('/')
  const dir = at === -1 ? '' : path.slice(0, at)
  return dir === '' ? module : `${module}/${dir}`
}

/** Whether a layer claims a file: by a path glob on its path, or by a package glob on the package it belongs to. */
const layerClaims = (layer: Rules['layers'][number], file: FileFacts, context: EvaluateContext): boolean => {
  if (layer.include.paths.some((pattern) => matchGlob(pattern, file.path))) return true
  const pkg = context.packageOf?.(file.path, file.language) ?? goPackageOf(file.path, context.go.module)
  return pkg !== undefined && layer.include.packages.some((pattern) => matchGlob(pattern, pkg))
}

/**
 * Evaluates rules over import lists (F5). Pure: the same rules over the same
 * facts give the same findings, whatever language or extractor produced the
 * lists. Findings are ordered by path, line, imported, then rule.
 */
export const evaluate = (rules: Rules, files: ReadonlyArray<FileFacts>, context: EvaluateContext): Evaluation => {
  const findings: Array<Finding> = []
  const unverified: Array<UnverifiedFile> = []
  const perLanguage = new Map<Language, Coverage>(
    languages.map((language) => [
      language,
      { language, files: 0, imports: 0, resolved: 0, unresolved: 0, unverified: 0, parseErrors: 0 }
    ])
  )
  const tally = (language: Language, bumps: Partial<Record<keyof Coverage, number>>): void => {
    const c = perLanguage.get(language)!
    perLanguage.set(language, {
      language,
      files: c.files + (bumps.files ?? 0),
      imports: c.imports + (bumps.imports ?? 0),
      resolved: c.resolved + (bumps.resolved ?? 0),
      unresolved: c.unresolved + (bumps.unresolved ?? 0),
      unverified: c.unverified + (bumps.unverified ?? 0),
      parseErrors: c.parseErrors + (bumps.parseErrors ?? 0)
    })
  }

  for (const file of files) {
    tally(file.language, { files: 1 })
    if (file.extraction.kind === 'unverified') {
      unverified.push({
        path: file.path,
        language: file.language,
        reason: file.extraction.reason,
        verifiedBy: file.extraction.verifiedBy
      })
      tally(file.language, { unverified: 1 })
      continue
    }
    // tree-sitter reads left to right: an error after a whole import list cannot change the imports (decision 24).
    if (file.extraction.parseError) tally(file.language, { parseErrors: 1 })
    const short = file.extraction.listShort
    if (short !== undefined) {
      unverified.push({
        path: file.path,
        language: file.language,
        reason: short.reason,
        verifiedBy: short.verifiedBy
      })
      // The file is unverified as a whole; what was read is still counted.
      tally(file.language, {
        imports: file.imports.length,
        resolved: file.imports.filter((imported) => imported.resolution.kind !== 'unverified').length,
        unverified: 1
      })
      continue
    }
    let resolved = 0
    let unresolved: { readonly reason: string; readonly verifiedBy: string } | undefined
    for (const imported of file.imports) {
      if (imported.resolution.kind === 'unverified') {
        unresolved ??= imported.resolution
        continue
      }
      resolved++
      if (isKrudoOwn(file.path) || testFileOf[file.language](file.path)) continue
      const target = imported.resolution.kind === 'path' ? imported.resolution.path : imported.resolution.specifier
      for (const layer of rules.layers) {
        if (!layerClaims(layer, file, context)) continue
        for (const forbid of layer.forbidImport) {
          const hit = forbid.targets.find((candidate) => matchGlobPath(candidate, target))
          if (hit === undefined) continue
          findings.push({
            rule: ruleId(layer.name, hit),
            layer: layer.name,
            severity: forbid.severity,
            path: file.path,
            line: imported.line,
            importer: file.path,
            imported: target,
            rationale: forbid.rationale,
            remediation: forbid.remediation,
            source: 'tree-sitter',
            revision: context.revision,
            digest: file.digest
          })
        }
      }
    }
    if (unresolved === undefined) {
      tally(file.language, { imports: file.imports.length, resolved })
    } else {
      unverified.push({
        path: file.path,
        language: file.language,
        reason: unresolved.reason,
        verifiedBy: unresolved.verifiedBy
      })
      tally(file.language, { imports: file.imports.length, resolved, unresolved: 1, unverified: 1 })
    }
  }

  findings.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.line - b.line ||
      a.imported.localeCompare(b.imported) ||
      a.rule.localeCompare(b.rule)
  )
  unverified.sort((a, b) => a.path.localeCompare(b.path))
  return { findings, unverified, coverage: [...perLanguage.values()].filter((c) => c.files > 0) }
}

// ---------------------------------------------------------------------------
// lint — gather the facts of the working tree and of the baseline, then evaluate
// ---------------------------------------------------------------------------

/** Options of a lint. */
export interface LintOptions {
  /** The krudo root, absolute. */
  readonly root: string
  /** Only this folder, relative to the root. */
  readonly path?: string | undefined
  /** The revision to measure from; default: the merge-base with the default branch. */
  readonly baseline?: string | undefined
  /** `--diff <a..b>`: only the files that differ between the two revisions, read at the head; the base is the baseline (decision 66). */
  readonly diff?: { readonly from: string; readonly base: string; readonly head: string } | undefined
  /** The languages in scope (`designs.languages`); undefined: every language krudo reads. */
  readonly languages?: ReadonlyArray<Language> | undefined
}

/** What `designs.languages` allows: every language, a list of them, or a message saying why the lint cannot run. */
type Allowed =
  | { readonly ok: true; readonly languages: ReadonlyArray<Language> | undefined }
  | { readonly ok: false; readonly message: string }

/**
 * Why `krudo.config.ts` could not be loaded. The loader's first line names the
 * failure and its next lines say where in the file; a diagnostic keeps them.
 */
export const configUnloadable = (error: unknown): string => {
  const [first, ...rest] = (error instanceof Error ? error.message : String(error)).split('\n')
  return [`${krudoConfigFile} could not be loaded: ${first}`, ...rest.map((line) => `  ${line.trim()}`)].join('\n')
}

/**
 * The krudo root's `krudo.config.ts`: loaded, or absent. A config that cannot
 * be loaded is a message, so every verb that reads `designs` stops before any
 * file or source is asked for: nothing could be checked, and that is never a
 * pass (decision 27).
 */
export type DesignConfig =
  { readonly ok: true; readonly config: KrudoConfig | undefined } | { readonly ok: false; readonly message: string }

/** Reads the krudo root's `krudo.config.ts` once, for the languages and the sources of `designs`. */
export const designConfig = async (root: string): Promise<DesignConfig> => {
  try {
    const loaded = await loadKrudoConfig(root, root)
    return 'absent' in loaded ? { ok: true, config: undefined } : { ok: true, config: loaded.config }
  } catch (error) {
    return { ok: false, message: configUnloadable(error) }
  }
}

/**
 * `designs.languages` of a loaded config. Undefined when it names none: every
 * language krudo reads is in scope. An empty list, or a language krudo does
 * not read, stops the check (decision 27).
 */
export const languagesOf = (config: KrudoConfig | undefined): Allowed => {
  const named = config?.designs?.languages
  if (named === undefined) return { ok: true, languages: undefined }
  if (named.length === 0) {
    return {
      ok: false,
      message: `designs.languages in ${krudoConfigFile} is empty: it names no language, so nothing could be checked. Name the languages this repository counts: ${languages.join(', ')}`
    }
  }
  const unknown = named.filter((language) => !languages.includes(language))
  if (unknown.length > 0) {
    return {
      ok: false,
      message: `designs.languages in ${krudoConfigFile} names ${unknown.map((name) => `"${name}"`).join(', ')}; krudo reads ${languages.join(', ')}`
    }
  }
  return { ok: true, languages: named }
}

/**
 * Reads `designs.languages` from the krudo root's `krudo.config.ts`. Undefined
 * when it names none: every language krudo reads is in scope. A config that
 * cannot be loaded, an empty list, or a language krudo does not read stops the
 * lint: nothing could be checked, and that is never a pass (decision 27).
 */
export const allowedLanguages = async (root: string): Promise<Allowed> => {
  const loaded = await designConfig(root)
  return loaded.ok ? languagesOf(loaded.config) : loaded
}

/** What `lint` returns: the result, or a usage error with its message. */
export type LintAnswer =
  { readonly ok: true; readonly result: RuleLintResult } | { readonly ok: false; readonly message: string }

/** A tree to read: the working tree, or a revision. Its files are every file of the tree, source or not. */
export interface Tree {
  readonly files: ReadonlyArray<string>
  readonly read: (path: string) => string | undefined
  /** Reads many paths in one pass — one `git cat-file --batch` process for a revision's blobs (issue 30). Absent means the path is not in the tree at that revision, the same answer per-path `read` gives. The working tree needs no batch (readFileSync, no fork) and leaves this off. */
  readonly readAll?: (paths: ReadonlyArray<string>) => Map<string, string>
  readonly revision: string
}

/** The working tree of a krudo root, at HEAD: `none` when there is no git. */
export const workingTree = (root: string): Tree => ({
  files: worktreeFiles(root),
  read: (path) => readWorktree(root, path),
  revision: headSha(root) ?? 'none'
})

/** The tree of a krudo root as a revision committed it, whatever the working tree holds. */
export const treeAt = (root: string, revision: string): Tree => ({
  files: filesAt(root, revision),
  read: (path) => readBlob(root, revision, path),
  // One batch for the many source files, one pass (issue 30); the per-path read
  // stays for the handful of config reads the resolvers make (go.mod,
  // tsconfig.json, package.json) and for change.ts's one-file reads. A missing
  // baseline file answers undefined here, so factsOf leaves it out of the
  // baseline facts and nothing is grandfathered from a file the baseline does
  // not have — the same policy the per-file readBlob had.
  readAll: (paths) => {
    const text = new Map<string, string>()
    for (const [path, blob] of batchReadBlobs(root, revision, paths)) text.set(path, blob.toString('utf8'))
    return text
  },
  revision
})

/** A copy of a tree whose every read is timed into `stats` and remembered by path: the cost of reading the tree, and of what. */
const timedTree = (tree: Tree, stats: { ms: number; files: Set<string> }): Tree => {
  const { readAll } = tree
  const read = (path: string): string | undefined => {
    const at = performance.now()
    const text = tree.read(path)
    stats.ms += performance.now() - at
    stats.files.add(path)
    return text
  }
  if (readAll === undefined) return { files: tree.files, revision: tree.revision, read }
  return {
    files: tree.files,
    revision: tree.revision,
    read,
    // A pre-read is timed as one call, and every path asked of it is remembered with the reads it stands for.
    readAll: (paths) => {
      const at = performance.now()
      const text = readAll(paths)
      stats.ms += performance.now() - at
      for (const path of paths) stats.files.add(path)
      return text
    }
  }
}

/**
 * The facts of one file: extract, then resolve (F5, F13). Undefined when the
 * file cannot be read or has no language krudo reads. The gate and `evidence
 * imports` read a file through this one function. A computed import whose
 * call names its module is placed by the extractor (a literal, a template,
 * or a top-level const value); a template prefix arrives marked, and the
 * resolver places the directory it names — a rule that covers the prefix
 * checks that edge; it is never placed as one module.
 */
export const fileFacts = (tree: Tree, path: string, context: ResolveContext): FileFacts | undefined => {
  const text = tree.read(path)
  const language = languageOf(path)
  const extraction = text === undefined || language === undefined ? undefined : extractImports(text, path)
  if (text === undefined || language === undefined || extraction === undefined) return undefined
  return {
    path,
    language,
    digest: sha256(text),
    extraction: {
      kind: 'imports',
      parseError: extraction.parseError,
      listShort: extraction.listShort
    },
    imports: extraction.imports.flatMap((imported) => resolveImports(language, imported, path, context))
  }
}

/** What one tree gave the evaluator. */
export interface TreeFacts {
  readonly facts: ReadonlyArray<FileFacts>
  /** A digest of every file read, so the same facts are the same digest (F1). */
  readonly digest: string
  readonly context: ResolveContext
}

/**
 * Reads a tree's files into facts within `scope`: extract, then resolve.
 * Files that cannot be read are left out, and so is a language outside
 * `allowed`: it is out of scope, neither read nor unverified. With `only`,
 * none but those paths is read. The resolvers still see every file of the
 * tree, since an import can end in any of them.
 */
export const factsOf = (
  tree: Tree,
  scope: string,
  allowed: ReadonlyArray<Language> | undefined,
  only?: ReadonlyArray<string> | undefined
): TreeFacts => {
  const context = resolveContext(tree.files, tree.read)
  const wanted = only === undefined ? undefined : new Set(only)
  const scoped = sourceFiles(tree.files).filter(
    (path) =>
      (allowed === undefined || allowed.includes(languageOf(path)!)) &&
      (wanted === undefined || wanted.has(path)) &&
      (scope === '' || path === scope || path.startsWith(`${scope}/`))
  )
  // One pass for the tree's scoped files when it offers one (issue 30): the
  // loop reads from the pre-read, and the per-path reads stay for the trees
  // that offer none — the working tree, and designgates' trees.
  const pre = tree.readAll?.(scoped)
  const reading: Tree =
    pre === undefined ? tree : { files: tree.files, revision: tree.revision, read: (path) => pre.get(path) }
  const facts: Array<FileFacts> = []
  const digests: Array<string> = []
  for (const path of scoped) {
    const fact = fileFacts(reading, path, context)
    if (fact === undefined) continue
    digests.push(`${path}:${fact.digest}`)
    facts.push(fact)
  }
  return { facts, digest: sha256(digests.sort().join('\n')), context }
}

const keyOf = (finding: Pick<Finding, 'rule' | 'path' | 'imported'>): string =>
  `${finding.rule}\n${finding.path}\n${finding.imported}`

const empty: RuleLintResult = {
  rules: defaultRulesPath,
  baseline: { revision: 'none', from: 'none', how: 'none' },
  findings: [],
  grandfathered: [],
  unverified: [],
  hints: [],
  coverage: [],
  sources: [],
  next: '',
  report: ''
}

/**
 * The language of a resolved import path: the file's language when the
 * resolution names a file; otherwise the directory's package language — python
 * through its `__init__.py`, go through a Go file under it — and undefined when
 * krudo cannot name one (a JVM star import resolving to a directory).
 */
const resolvedLanguageOf = (path: string, facts: ReadonlyArray<FileFacts>): Language | undefined => {
  const file = languageOf(path)
  if (file !== undefined) return file
  if (facts.some((fact) => fact.path === `${path}/__init__.py`)) return 'python'
  if (facts.some((fact) => fact.language === 'go' && fact.path.startsWith(`${path}/`))) return 'go'
  return undefined
}

/**
 * The forbid targets that name a folder, where an import resolves to a path
 * under the folder that neither the target nor any other target of the same
 * rule matches. Such a target matches only what resolves to that path (a Go or
 * Python package, a Java or Kotlin star import), never a file or a package
 * under the folder, so those imports are silently kept. Coverage is judged on
 * the imports that resolve under the folder, not on the files that sit under
 * it: a folder with no imports resolving under it gets no hint, and a bare
 * `__init__.py` no ordinary import resolves to neither — the hint is about
 * imports silently missed, not files that could be missed later.
 */
const folderTargetHints = (rules: Rules, facts: ReadonlyArray<FileFacts>, root: string): ReadonlyArray<Hint> => {
  const hints: Array<Hint> = []
  const seen = new Set<string>()
  for (const layer of rules.layers) {
    for (const forbid of layer.forbidImport) {
      for (const target of forbid.targets) {
        if (target.includes('*')) continue
        const resolved = new Set<string>()
        for (const fact of facts) {
          for (const entry of fact.imports) {
            if (entry.resolution.kind === 'path' && entry.resolution.path.startsWith(`${target}/`))
              resolved.add(entry.resolution.path)
          }
        }
        // The targets of the rule are taken together: a resolved path is covered when any other target matches it.
        // No Go exemption is needed: a Go package import resolves to the folder itself, never starting with
        // `${target}/`, and a Go file is never a resolution target — so a path resolved under the folder is
        // one the folder target really misses.
        const uncovered = [...resolved].filter(
          (path) => !forbid.targets.some((other) => other !== target && matchGlobPath(other, path))
        )
        if (uncovered.length === 0) continue
        const folder = statSync(join(root, target), { throwIfNoEntry: false })
        if (folder === undefined || !folder.isDirectory()) continue
        const languages = [
          ...new Set(
            uncovered
              .map((path) => resolvedLanguageOf(path, facts))
              .filter((lang): lang is Language => lang !== undefined)
          )
        ].sort()
        // A resolved path of a language krudo cannot name (a JVM star import
        // resolving to a directory with no __init__.py and no Go file) leaves
        // the list empty, and the hint's sentence names the languages — a hint
        // that names none has no sense, so it is skipped.
        if (languages.length === 0) continue
        const rule = ruleId(layer.name, target)
        if (seen.has(rule)) continue
        seen.add(rule)
        hints.push({
          rule,
          target,
          text: `${target} names a folder. It matches only an import that resolves to that path (a Go or Python package, a Java or Kotlin star import), never the ${languages.join(', ')} files under it; add "${target}/**" to match those.`
        })
      }
    }
  }
  return hints
}

/**
 * Runs the lint: the working tree against the rules, measured from the
 * baseline (A1, A2). A violation also present at the baseline is grandfathered;
 * an unverified file is reported at head and never grandfathered (A5, F9).
 *
 * With `diff` (decision 66) only the files that differ between the range's two
 * revisions are read, each as its head committed it, and the base of the range
 * is the baseline: the same range gives the same answer whatever the working
 * tree holds.
 */
export const lint = (options: LintOptions): LintAnswer => {
  // The run is measured for its opt-in timing line: the numbers leave only behind DEBUG=krudo:lint, and never touch the result.
  const started = performance.now()
  const baselineReads = { ms: 0, files: new Set<string>() }
  // One line per run, whatever exit it takes: the format lives here, once.
  const timingLine = () =>
    `baseline ${baseline.revision.slice(0, 7)}: ${baselineReads.files.size} files, ${Math.round(baselineReads.ms)} ms reading the baseline, ${Math.round(performance.now() - started)} ms total`
  const { root, languages: allowed } = options
  const rulesRel = defaultRulesPath
  const rulesAbs = join(root, rulesRel)
  if (!existsSync(rulesAbs)) {
    return {
      ok: false,
      message: `no rules file at ${rulesRel}; create one (a layers file in the plainer-code v1alpha1 schema)`
    }
  }
  const parsed = parseRules(readFileSync(rulesAbs, 'utf8'))
  if (!parsed.ok)
    return { ok: false, message: `the rules file at ${rulesRel} does not load:\n  ${parsed.reasons.join('\n  ')}` }

  // What is read at the head, and what it is measured from.
  let headTree: Tree
  let scope = ''
  let only: ReadonlyArray<string> | undefined
  let baseline: Baseline = empty.baseline
  let diff: DiffRange | undefined
  if (options.diff !== undefined) {
    const { from, base, head } = options.diff
    const changed = diffNames(root, base, head)
    // A range that names nothing is never a clean lint (decision 43's rule, for a range).
    if (changed.length === 0)
      return { ok: false, message: `nothing differs between ${from.split('..')[0]} and ${from.split('..')[1]}` }
    // A deleted file is nothing to read at the head; it is still a file of the range.
    only = changed.filter((file) => file.status !== 'D').map((file) => file.path)
    headTree = treeAt(root, head)
    baseline = { revision: base, from, how: 'diff' }
    diff = { from, base, head, files: changed.map((file) => file.path) }
  } else {
    scope = (options.path ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    headTree = workingTree(root)
    if (options.baseline !== undefined) {
      const sha = revParse(root, options.baseline)
      if (sha === undefined) return { ok: false, message: `unknown revision "${options.baseline}"` }
      baseline = { revision: sha, from: options.baseline, how: 'given' }
    } else {
      const branch = defaultBranch(root)
      const sha = branch === undefined ? undefined : mergeBase(root, branch.ref)
      if (branch !== undefined && sha !== undefined) baseline = { revision: sha, from: branch.name, how: 'merge-base' }
    }
  }

  const headRevision = headTree.revision
  const headFacts = factsOf(headTree, scope, allowed, only)
  const sources: Array<Source> = [
    { source: 'tree-sitter', query: 'imports', revision: headRevision, digest: headFacts.digest }
  ]

  // Nothing was in scope: every file the scope named is of a language
  // krudo does not read — a folder of documents, or a range of
  // documentation. Nothing is violated, so the exit stays 0, and the
  // result says so instead of kept (issue 20). The empty set is read at
  // the head: a file the range deleted is nothing to read there either,
  // and one that could not be read is left out by factsOf's contract.
  if (headFacts.facts.length === 0) {
    const label = diff !== undefined ? sinceLabel(diff.from) : scope === '' ? 'the krudo root' : scope
    debugLint(timingLine())
    return {
      ok: true,
      result: {
        ...empty,
        baseline,
        ...(diff === undefined ? {} : { diff }),
        sources,
        emptyScope: label,
        next: nothingToLintLine(label)
      }
    }
  }

  const headEval = evaluate(parsed.rules, headFacts.facts, {
    go: headFacts.context.go,
    revision: headRevision,
    packageOf: headFacts.context.packageOf
  })

  let baselineFindings: ReadonlyArray<Finding> = []
  if (baseline.revision !== 'none') {
    // The baseline read is the cost being priced (issue 30): the tree goes to factsOf through a timed copy.
    const baseFacts = factsOf(timedTree(treeAt(root, baseline.revision), baselineReads), scope, allowed, only)
    baselineFindings = evaluate(parsed.rules, baseFacts.facts, {
      go: baseFacts.context.go,
      revision: baseline.revision,
      packageOf: baseFacts.context.packageOf
    }).findings
    sources.push({ source: 'tree-sitter', query: 'imports', revision: baseline.revision, digest: baseFacts.digest })
  }

  const baselineKeys = new Set(baselineFindings.map(keyOf))
  const findings = headEval.findings.filter((f) => !baselineKeys.has(keyOf(f)))
  const grandfathered = headEval.findings.filter((f) => baselineKeys.has(keyOf(f)))
  // A hint claims something about the whole tree, so it is made only when the whole tree was read.
  const hints = diff === undefined && scope === '' ? folderTargetHints(parsed.rules, headFacts.facts, root) : []
  const next =
    findings.length > 0
      ? `Fix the ${count(findings.length, 'violation')} the lint named, then run krudo rule lint again.`
      : headEval.unverified.length > 0
        ? 'Nothing new violates the rules, but some files could not be evaluated; see coverage.'
        : hints.length > 0
          ? `A target names a folder alone: add to ${rulesRel} the form that matches the files under it, then run krudo rule lint again.`
          : 'The architecture rules are kept. Run krudo rule lint again after moving code.'

  debugLint(timingLine())
  return {
    ok: true,
    result: {
      ...empty,
      baseline,
      ...(diff === undefined ? {} : { diff }),
      findings,
      grandfathered,
      unverified: headEval.unverified,
      hints,
      coverage: headEval.coverage,
      sources,
      next
    }
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const findingLines = (f: Finding): ReadonlyArray<string> => [
  `  ${bad(`${f.path}:${f.line}`)}  imports ${f.imported}  ${f.severity === 'warning' ? caution(f.rule) : f.rule}  [forbidden]`,
  `    ${f.rationale}`,
  `    ${quiet('→')} ${f.remediation}`,
  ''
]

/** How a named revision reads in a sentence: a full sha as seven characters, a range as its two, anything else as it was given. */
const sinceLabel = (from: string): string =>
  from
    .split('..')
    .map((part) => (/^[0-9a-f]{40}$/.test(part) ? part.slice(0, 7) : part))
    .join('..')

/** The line a lint with nothing in scope reads: the scope it named, then why (issue 20). */
const nothingToLintLine = (scope: string): string => `Nothing to lint under ${scope}: no file of a language krudo reads`

/** The `baseline:` line: the revision and how it was chosen (decision 44). */
const baselineNote = (baseline: Baseline): string => {
  if (baseline.how === 'none') return 'none — every violation is new'
  const revision = baseline.revision.slice(0, 7)
  // A range reads as it was given, each end a branch name or seven characters of a sha (decision 44's rule, for both ends).
  if (baseline.how === 'diff') return `${sinceLabel(baseline.from)} (given with --diff)`
  return baseline.how === 'given'
    ? `${revision} (given with --baseline)`
    : `${revision} (merge-base with ${baseline.from})`
}

/** The text the command prints without `--json`: findings, grandfathered, hints, the coverage line, then next. */
export const textOf = (result: RuleLintResult): string => {
  const lines: Array<string> = []
  if (result.emptyScope !== undefined) {
    lines.push(nothingToLintLine(result.emptyScope), '')
  } else if (result.findings.length > 0) {
    lines.push(
      head(
        result.baseline.how === 'none'
          ? // No baseline to be new since: the head says so, in the words of the baseline line below it.
            `${count(result.findings.length, 'violation')}; there is no baseline, so every violation is new:`
          : `${count(result.findings.length, 'violation')} new since ${sinceLabel(result.baseline.from)}:`
      ),
      ''
    )
    lines.push(...result.findings.flatMap(findingLines))
  } else if (result.unverified.length === 0) {
    lines.push(good(`The architecture rules are kept (${result.rules}).`), '')
  } else {
    // Unverified files are grouped by language and reason: a tree with a
    // hundred TypeScript files should read as one fact, not a hundred lines.
    const groups = new Map<string, { language: string; reason: string; verifiedBy: string; paths: Array<string> }>()
    for (const u of result.unverified) {
      const key = `${u.language}\n${u.reason}`
      const group = groups.get(key) ?? { language: u.language, reason: u.reason, verifiedBy: u.verifiedBy, paths: [] }
      group.paths.push(u.path)
      groups.set(key, group)
    }
    lines.push(
      `Nothing new violates the rules. ${count(result.unverified.length, 'file')} could not be evaluated; none of them counts as a pass:`,
      ''
    )
    for (const g of groups.values()) {
      const shown = g.paths
        .slice(0, 3)
        .map((p) => quiet(p))
        .join(', ')
      const more = g.paths.length > 3 ? ` and ${g.paths.length - 3} more` : ''
      lines.push(
        `  ${g.language}: ${count(g.paths.length, 'file')} ${g.reason} (${shown}${more}) — verified by ${g.verifiedBy}`
      )
    }
    lines.push('')
  }
  if (result.grandfathered.length > 0) {
    lines.push(
      quiet(
        `${count(result.grandfathered.length, 'violation')} already at ${sinceLabel(result.baseline.from)}, kept on the record:`
      )
    )
    for (const f of result.grandfathered)
      lines.push(
        quiet(
          `  ${f.path}:${f.line}  imports ${f.imported}  ${f.severity === 'warning' ? caution(f.rule) : f.rule}  [forbidden]`
        )
      )
    lines.push('')
  }
  for (const hint of result.hints) lines.push(caution(`${hint.rule}: ${hint.text}`), '')
  // An empty scope read nothing, so it names no coverage: the line would claim an empty measure.
  if (result.emptyScope === undefined)
    lines.push(`${quiet('coverage:')} ${coverageLine(result.coverage, result.unverified)}`)
  lines.push(quiet(`baseline: ${baselineNote(result.baseline)}`))
  lines.push('', `${quiet('next:')} ${result.next}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// The verb and the command
// ---------------------------------------------------------------------------

/** Reads a range as `--diff` takes it: `<a>..<b>`, two revisions and nothing else (decision 66). */
const rangeOf = (given: string): { readonly base: string; readonly head: string } | undefined => {
  const parts = given.split('..')
  if (parts.length !== 2) return undefined
  const [base, head] = parts as [string, string]
  return REVISION_PATTERN.test(base) && REVISION_PATTERN.test(head) ? { base, head } : undefined
}

/** What the arguments of `krudo rule lint` say. */
interface Parsed {
  readonly root: string | undefined
  readonly path: string | undefined
  readonly baseline: string | undefined
  readonly diff: string | undefined
  readonly help: boolean
}

/** Parses the arguments of `krudo rule lint`. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        baseline: { type: 'string' },
        diff: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    })
    if (positionals.length > 1) throw new UsageError({ message: 'rule lint takes at most one path' })
    return {
      root: values.root,
      path: positionals[0],
      baseline: values.baseline,
      diff: values.diff,
      help: values.help ?? false
    }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

const help = `krudo rule lint: evaluate imports against the architecture rules

Reads krudo/architecture/rules.yaml, a layers file in the plainer-code
v1alpha1 schema that loads unchanged, and evaluates the imports of every file
krudo reads under the krudo root: Go, TypeScript, JavaScript, Python, Java and
Kotlin. Each language has one extractor and one resolver. A file krudo could
not evaluate is unverified, with the reason and what would verify it, and
never counts as clean: a parse error that holds or breaks an import, or an
import that names no module (import(name)), leaves the file so. A violation
present at the baseline is grandfathered: only violations new since then
fail. The baseline line says how it was chosen, and the JSON's baseline.how
says the same: (merge-base with <branch>), (given with --baseline),
(given with --diff), or none — every violation is new. No model is called,
and nothing is written.

With --diff <a>..<b> only the files that differ between the two revisions
are read, each as the head committed it, and the base of the range is the
baseline. The working tree is not read: the same range gives the same answer
wherever the tree stands. The result's diff names the range and its files.
A range goes with neither a path nor --baseline, and one whose revisions are
the same, or that changes nothing, is a usage error.

A target names what the resolver places: a Go import is a package directory,
a TypeScript or JavaScript import a file, a Python import one or the other,
and a Java or Kotlin type import the class file, a star import the package
directory. Name a directory and what is under it with dir/**; the bare form
still matches only the directory itself. A full import path that names the
bare directory is matched by the bare form, not dir/**. In a lint of the
whole tree, a target that names a folder alone, over imports that resolve
under the folder and match no other target of its rule, comes back as a
hint with the form to add: a note, never a finding.

designs.languages in krudo.config.ts narrows the lint to the languages a
repository counts; a file of another language is out of scope. Test files
(_test.go, a.test.ts, test_a.py, ATest.java) and krudo's own wiring
(krudo.config.ts, krudo/) are never importers.

The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top. A path is relative to the current directory
(an absolute path works too) and must be under the krudo root: one outside
it, or one that is not there, is a usage error, never a clean lint.

Usage:
  krudo rule lint [path] [--baseline <rev>] [--diff <a>..<b>] [--json]
  krudo rule lint --help

Arguments:
  path   A folder to lint, relative to the current directory, under the
         krudo root. Default: the whole krudo root.

Options:
  --root <dir>       The krudo root. Default: found as described above
  --baseline <rev>   Violations present at this revision are grandfathered,
                     used as given. Default: the merge-base with the default
                     branch
  --diff <a>..<b>    Only the files that differ between two revisions, read
                     at the head; the base is the baseline
  --json             Print JSON instead of text
  -h, --help         Show what this command does

Exit codes:
  0  Nothing new violates the rules and every file was evaluated
  1  New violations, or files krudo could not evaluate
  2  Usage error, including no rules file

Example:
  $ krudo rule lint
  1 violation new since main:

    internal/domain/order.go:3  imports internal/storage  domain/internal/storage  [forbidden]
      The domain depends only on its own ports.
      → Declare a port and wire it in internal/app

  coverage: go 1,326 imports resolved · ts 214 imports resolved, 2 files unverified (a tsconfig path alias)
  baseline: 8f2a91c (merge-base with main)

  next: Fix the 1 violation the lint named, then run krudo rule lint again.`

const usage = (message: string): VerbResult<RuleLintResult> => ({
  exit: 2,
  result: empty,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

/**
 * The folder to lint, relative to the krudo root: the path as it was given,
 * read from where the command ran and kept only under the krudo root. The
 * krudo root itself is the whole root. A path that is not there is a usage
 * error: a scope that names nothing must never read as a clean lint (decision 43).
 */
const scopeOf = (
  root: string,
  here: string,
  named: string
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly message: string } => {
  const absolute = resolve(here, isAbsolute(named) ? canonical(named) : named)
  const path = absolute === root ? '' : underRoot(root, absolute)
  if (path === undefined) return { ok: false, message: `"${named}" is outside the krudo root ${root}` }
  if (!existsSync(join(root, path))) return { ok: false, message: `nothing at ${path} under the krudo root` }
  return { ok: true, path }
}

/** The `rule lint` verb: the daemon and the MCP door call it directly; it prints nothing (P4). */
export const ruleLintVerb: Verb<RuleLintResult> = {
  name: 'rule_lint',
  run: async (args, cwd) => {
    let parsed: Parsed
    try {
      parsed = parse(args)
      // The one revision guard (issue 17): refused before git is asked, with the
      // shared message. A revision the pattern accepts goes to git, whose own
      // error for an unknown one propagates unchanged.
      if (parsed.baseline !== undefined) throwIfNotRevision(parsed.baseline)
    } catch (e) {
      return usage(e instanceof Error ? e.message : String(e))
    }
    if (parsed.help) return { exit: 0, result: empty, text: help, diagnostics: [] }
    // A range is one way of saying what to lint and what to measure it from: it goes with neither a baseline nor a path.
    const range = parsed.diff === undefined ? undefined : rangeOf(parsed.diff)
    if (parsed.diff !== undefined) {
      if (parsed.baseline !== undefined) return usage('--diff and --baseline both say what to measure from: give one')
      if (parsed.path !== undefined) return usage('give a path or --diff <a..b>, not both')
      if (range === undefined)
        return usage(`not a revision range: "${parsed.diff}": --diff <a..b> takes two revisions with two dots between`)
    }
    // Both are read as the system names them: macOS hands out `/var/…` where it reports `/private/var/…` for one folder.
    const here = canonical(cwd)
    const root = canonical(codeRoot(here, parsed.root))
    const allowed = await allowedLanguages(root)
    if (!allowed.ok) return usage(allowed.message)
    let diff: NonNullable<LintOptions['diff']> | undefined
    if (range !== undefined) {
      if (headSha(root) === undefined) return usage(`--diff needs a git repository with commits: ${root} is not in one`)
      const base = revParse(root, range.base)
      if (base === undefined) return usage(`unknown revision "${range.base}"`)
      const head = revParse(root, range.head)
      if (head === undefined) return usage(`unknown revision "${range.head}"`)
      diff = { from: parsed.diff!, base, head }
    }
    const scope = parsed.path === undefined ? undefined : scopeOf(root, here, parsed.path)
    if (scope !== undefined && !scope.ok) return usage(scope.message)
    const answer = lint({
      root,
      path: scope === undefined ? undefined : scope.path,
      baseline: parsed.baseline,
      diff,
      languages: allowed.languages
    })
    if (!answer.ok) return usage(answer.message)
    const exit = answer.result.findings.length > 0 || answer.result.unverified.length > 0 ? 1 : 0
    return { exit, result: answer.result, text: textOf(answer.result), diagnostics: [] }
  }
}

/** The `krudo rule lint` command. */
export const ruleLint: Command = {
  name: 'rule lint',
  summary: 'Evaluate imports against the architecture rules; only new violations fail',
  help,
  main: async (args, cwd) => {
    try {
      const result = await ruleLintVerb.run(args, cwd)
      return emit(result, args.includes('--json'))
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${help}`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }
}
