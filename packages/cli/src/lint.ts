import { basename } from 'node:path'
import React from 'react'
import { type Command, parse, runEffect, UsageError } from './command.js'
import { type AuditableClaim, type FeatureExport, index, type SystemExport, type DomainExport } from './claims.js'
import { parseCode } from './codes.js'
import { resolveWorkspace } from './workspace.js'
import { emit, type Verb } from './verb.js'
import { LintReport } from './ui.js'

/** A structural completeness rule, as it is named in output. */
export type Rule =
  | 'missing-outcome'
  | 'no-constrained'
  | 'no-fulfilled'
  | 'empty-feature'
  | 'no-context'
  | 'no-executor'
  | 'duplicate-id'
  | 'duplicate-code'
  | 'filename-code-mismatch'
  | 'malformed-code'
  | 'code-kind-mismatch'
  | 'code-namespace-mismatch'
  | 'missing-application-declaration'

/** A warning is advice; an error fails the lint. */
export type Severity = 'warn' | 'error'

/** One rule broken at one claim or feature. */
export interface LintResult {
  readonly rule: Rule
  readonly severity: Severity
  /** The claim's dot-path id; for a feature, its dot-path; for a duplicate, the id they share. */
  readonly id: string
  /** The file to fix, relative to the krudo root. */
  readonly file: string
  /** What is wrong, in business terms. */
  readonly message: string
}

/** What a lint found, with the counts its exit code depends on. */
export interface Report {
  readonly results: ReadonlyArray<LintResult>
  readonly warnings: number
  readonly errors: number
}

const severityOf: Record<Rule, Severity> = {
  'missing-outcome': 'warn',
  'no-constrained': 'warn',
  'no-fulfilled': 'warn',
  'empty-feature': 'warn',
  'no-context': 'warn',
  'no-executor': 'warn',
  'duplicate-id': 'error',
  'duplicate-code': 'error',
  'filename-code-mismatch': 'warn',
  'malformed-code': 'error',
  'code-kind-mismatch': 'error',
  'code-namespace-mismatch': 'warn',
  'missing-application-declaration': 'warn'
}

// A feature's dot-path is its claims' id without the requirement's slug; slugs contain no dots.
const featurePath = (claim: AuditableClaim): string => claim.id.slice(0, claim.id.lastIndexOf('.'))

// Two packages can each have a feature of the same name, so a feature is told apart by its package too.
const featureKey = (dir: string, path: string): string => JSON.stringify([dir, path])

// A feature's namespace is its own when it has one, otherwise that of its code: the order
// "krudo codes" resolves it in. A feature with neither has none, so nothing is compared with it.
const featureNamespace = (feature: FeatureExport): string | undefined =>
  feature.namespace || (feature.code ? parseCode(feature.code)?.namespace : undefined)

/** The items by their key, in first-seen order. */
const groupBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string): Map<string, Array<A>> => {
  const groups = new Map<string, Array<A>>()
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])
  return groups
}

/** What is incomplete about the claims of a workspace. Nothing is run. */
export const assess = (
  indexed: {
    readonly claims: ReadonlyArray<AuditableClaim>
    readonly features: ReadonlyArray<FeatureExport>
    readonly systems: ReadonlyArray<SystemExport>
    readonly domains: ReadonlyArray<DomainExport>
  },
  options?: {
    /**
     * The number of service bindings in the workspace's config. When non-zero,
     * the `missing-application-declaration` rule fires for features that have
     * executors but no declared applications.
     */
    readonly servicesCount?: number | undefined
  }
): Report => {
  const results: Array<LintResult> = []
  const add = (rule: Rule, id: string, file: string, message: string): void => {
    results.push({ rule, severity: severityOf[rule], id, file, message })
  }

  for (const claim of indexed.claims) {
    if (claim.meta.outcome === undefined) {
      add('missing-outcome', claim.id, claim.file, 'outcome not set — is this fulfilled or constrained?')
    }
  }

  const byFeature = groupBy(indexed.claims, (claim) => featureKey(claim.dir, featurePath(claim)))
  for (const claims of byFeature.values()) {
    const first = claims[0]!
    const path = featurePath(first)
    if (!claims.some((claim) => claim.meta.outcome === 'constrained')) {
      add('no-constrained', path, first.file, 'no constrained requirements — unhappy paths not covered')
    }
    if (!claims.some((claim) => claim.meta.outcome === 'fulfilled')) {
      add('no-fulfilled', path, first.file, 'no fulfilled requirements — happy paths not covered')
    }
  }

  // A feature's requirements may be exported from another file, so empty means no claim carries its path.
  const reported = new Set<string>()
  for (const feature of indexed.features) {
    const key = featureKey(feature.dir, feature.id)
    if (byFeature.has(key) || reported.has(key)) continue
    reported.add(key)
    add('empty-feature', feature.id, feature.file, 'no requirements — add one, or remove the feature')
  }

  // A system, domain or feature may be exported from several files: it has context if any of them gives it one.
  // A requirement may carry context too, but only the levels above it are asked for it.
  const missingContext = (
    nodes: ReadonlyArray<{
      readonly id: string
      readonly file: string
      readonly dir: string
      readonly context: string | undefined
    }>
  ): void => {
    for (const exports of groupBy(nodes, (node) => featureKey(node.dir, node.id)).values()) {
      if (exports.some((node) => node.context !== undefined)) continue
      const first = exports[0]!
      add(
        'no-context',
        first.id,
        first.file,
        'no context — describe the business background with context() or contextFromFile()'
      )
    }
  }
  missingContext(indexed.systems)
  missingContext(indexed.domains)
  missingContext(indexed.features)

  for (const claim of indexed.claims) {
    if (claim.registrationCount === 0) {
      add('no-executor', claim.id, claim.file, 'no executor piped onto it in this file — never run as declared')
    }
  }

  for (const claims of groupBy(indexed.claims, (claim) => claim.id).values()) {
    const [first, ...others] = claims
    if (first === undefined || others.length === 0) continue
    add('duplicate-id', first.id, first.file, `also declared in ${others.map((claim) => claim.file).join(', ')}`)
  }

  // duplicate-code: two requirements share the same frozen code.
  const allCoded: Array<{ code: string; id: string; file: string }> = []
  for (const claim of indexed.claims) {
    if (claim.code) allCoded.push({ code: claim.code, id: claim.id, file: claim.file })
  }
  for (const feature of indexed.features) {
    if (feature.code) allCoded.push({ code: feature.code, id: feature.id, file: feature.file })
  }
  for (const nodes of groupBy(allCoded, (n) => n.code).values()) {
    const [first, ...others] = nodes
    if (first === undefined || others.length === 0) continue
    add(
      'duplicate-code',
      first.code,
      first.file,
      `code '${first.code}' is used by more than one node: ${[first.id, ...others.map((n) => n.id)].join(', ')}`
    )
  }

  // filename-code-mismatch: code in source does not match the file's name.
  // Only fires when the node is the sole coded node in its file, so a shared feature file
  // that holds several requirements is not asked to be renamed — only files dedicated to
  // one coded node need to follow the naming convention.
  const codedPerFile = new Map<string, number>()
  for (const claim of indexed.claims) {
    if (claim.code) codedPerFile.set(claim.file, (codedPerFile.get(claim.file) ?? 0) + 1)
  }
  for (const feature of indexed.features) {
    if (feature.code) codedPerFile.set(feature.file, (codedPerFile.get(feature.file) ?? 0) + 1)
  }

  const checkFilename = (code: string, file: string, id: string): void => {
    const base = basename(file)
    // Skip index files — they aggregate re-exports and are not the canonical declaration file.
    if (base === 'index.ts' || base === 'index.js') return
    // Skip when the file has more than one coded node: it is a shared file, not a per-code file.
    if ((codedPerFile.get(file) ?? 0) > 1) return
    const parsed = parseCode(code)
    if (!parsed) return
    const expectedFeature = `${code}.feature.ts`
    const expectedReq = `${code}.ts`
    const matches = parsed.kind === 'F' ? base === expectedFeature : base === expectedReq
    if (!matches) {
      const expected = parsed.kind === 'F' ? expectedFeature : expectedReq
      add(
        'filename-code-mismatch',
        id,
        file,
        `file is '${base}' but code '${code}' expects '${expected}' — rename it in your editor, which updates the imports`
      )
    }
  }
  for (const claim of indexed.claims) {
    if (claim.code) checkFilename(claim.code, claim.file, claim.id)
  }
  for (const feature of indexed.features) {
    if (feature.code) checkFilename(feature.code, feature.file, feature.id)
  }

  // malformed-code: the code does not match <NAMESPACE>-<F|R>.<slug>.
  // code-kind-mismatch: a requirement with an F code, or a feature with an R code.
  // code-namespace-mismatch: a requirement whose namespace differs from its feature's.
  // Each feature's namespace, keyed by package dir + feature id, so a requirement can
  // look up its parent feature's.
  const featureNamespaceByKey = new Map<string, string>()
  for (const feature of indexed.features) {
    const namespace = featureNamespace(feature)
    if (namespace !== undefined) featureNamespaceByKey.set(featureKey(feature.dir, feature.id), namespace)
  }

  const checkCodeShape = (code: string, id: string, file: string, kind: 'F' | 'R', dir: string): void => {
    const parsed = parseCode(code)
    if (!parsed) {
      add('malformed-code', id, file, `code '${code}' is not <NAMESPACE>-<F|R>.<slug>`)
      return
    }
    if (parsed.kind !== kind) {
      add(
        'code-kind-mismatch',
        id,
        file,
        `code '${code}' has kind '${parsed.kind}' but the node is a ${kind === 'F' ? 'feature' : 'requirement'}`
      )
      return
    }
    // For requirements, check that the namespace matches the parent feature's when the feature has one.
    if (kind === 'R') {
      const featureDotPath = id.slice(0, id.lastIndexOf('.'))
      const parentNamespace = featureNamespaceByKey.get(featureKey(dir, featureDotPath))
      if (parentNamespace !== undefined && parentNamespace !== parsed.namespace) {
        add(
          'code-namespace-mismatch',
          id,
          file,
          `code '${code}' has namespace '${parsed.namespace}' but its feature has namespace '${parentNamespace}'`
        )
      }
    }
  }

  for (const claim of indexed.claims) {
    if (claim.code) checkCodeShape(claim.code, claim.id, claim.file, 'R', claim.dir)
  }
  for (const feature of indexed.features) {
    if (feature.code) checkCodeShape(feature.code, feature.id, feature.file, 'F', feature.dir)
  }

  // missing-application-declaration: a feature has executors but no declared applications,
  // while the workspace config declares services. Advisory only — severity is 'warn'.
  const n = options?.servicesCount ?? 0
  if (n > 0) {
    // Build a set of feature paths that have at least one executor.
    const featuresWithExecutors = new Set(
      indexed.claims.filter((c) => c.registrationCount > 0).map((c) => featureKey(c.dir, featurePath(c)))
    )
    for (const feature of indexed.features) {
      const key = featureKey(feature.dir, feature.id)
      if (!featuresWithExecutors.has(key)) continue
      if (feature.applications !== undefined && feature.applications.length > 0) continue
      add(
        'missing-application-declaration',
        feature.id,
        feature.file,
        `Feature has no declared applications but config has ${n} service(s) — declare applications on the feature or an ancestor.`
      )
    }
  }

  const errors = results.filter((result) => result.severity === 'error').length
  return { results, warnings: results.length - errors, errors }
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The report as text: a block per result, then the counts. Used by --json path. */
export const format = (report: Report): string => {
  const blocks = report.results.map(
    (result) =>
      `  ${result.severity.toUpperCase().padEnd(5)} ${result.id}\n        ${result.file}\n        ${result.message}`
  )
  const summary = `${count(report.warnings, 'warning')}, ${count(report.errors, 'error')}`
  return blocks.length === 0 ? summary : `${blocks.join('\n\n')}\n\n${summary}`
}

/**
 * The verb for `krudo lint`. The daemon and the MCP door call this directly;
 * the CLI calls it and passes the result to `emit`.
 */
export const lintVerb: Verb<Report> = {
  name: 'lint',
  run: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'lint takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )
    const indexed = await runEffect(index(workspace))
    const report = assess(indexed)
    const diagnostics = indexed.errors.map((error) => `krudo: could not load ${error.file}: ${error.message}`)
    return {
      exit: report.errors === 0 && indexed.errors.length === 0 ? 0 : 1,
      result: report,
      text: React.createElement(LintReport, {
        results: report.results,
        warnings: report.warnings,
        errors: report.errors
      }),
      diagnostics
    }
  }
}

/** `krudo lint`: what is incomplete about the claims. */
export const lint: Command = {
  name: 'lint',
  summary: 'Check the claims for completeness: outcomes, context, executors, duplicates',
  help: `krudo lint: check the claims for completeness

Reads the feature files, as "krudo claims" does, and reports what is missing.
Nothing is run. A warning is advice; an error fails the lint.

Rules:
  missing-outcome         warn   a requirement has no outcome: fulfilled or constrained
  no-constrained          warn   a feature has requirements, but none is constrained
  no-fulfilled            warn   a feature has requirements, but none is fulfilled
  empty-feature           warn   a feature has no requirements
  no-context              warn   a system, domain or feature has no context: its business background
  no-executor             warn   a requirement is exported with no executor piped onto it
  duplicate-id            error  two requirements share one dot-path id
  duplicate-code          error  two nodes share the same frozen claim code
  filename-code-mismatch  warn   the file's name does not match the code in source (single-node files only)
  malformed-code          error  the code is not <NAMESPACE>-<F|R>.<slug>
  code-kind-mismatch      error  a requirement with an F code, or a feature with an R code
  code-namespace-mismatch warn   a requirement whose namespace differs from its feature's

Context is recommended for every system, domain and feature, with context() or
contextFromFile(). A requirement may carry it too, but is not asked for it.

krudo reads claim files only: every *.feature.ts file, and every other .ts file
that imports system, domain, feature, or requirement from @krudo/core. An
executor piped onto a requirement in a test file is not seen, so such a
requirement is reported as having no executor.

Usage:
  krudo lint [--root <dir>] [--json] [package]

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text: the results, then the counts
  package        The krudo root: a package name, or a path relative to the current directory.
                It must use krudo, or be the repository root

Scope: the repository is one unit. krudo keeps one folder, krudo/, at its root;
a krudo folder kept deeper down is found from inside it.
Exit codes: 0 when there is no error, whatever the warnings; 1 when there is
one, or a claim file could not be loaded; 2 for a usage error.

Example:
  $ krudo lint
    WARN  shopping-cart.i-can-add-a-product-to-my-shopping-cart
          krudo/CART-R.add-to-cart.ts
          outcome not set — is this fulfilled or constrained?

  1 warning, 0 errors`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    const result = await lintVerb.run(args, cwd)
    return emit(result, parsed.json)
  }
}
