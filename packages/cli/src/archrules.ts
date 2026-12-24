import { parse as parseYaml } from 'yaml'

// ---------------------------------------------------------------------------
// The rules file (A1, §4): a plainer-code v1alpha1 boundary-rules document
// ---------------------------------------------------------------------------

/** The closed severity vocabulary of the rules file. */
export type Severity = 'error' | 'warning'

/** What selects the files of one layer: repo-relative path globs and/or import-path globs. */
export interface LayerSelector {
  /** Repository-relative path globs, anchored at the krudo root. */
  readonly paths: ReadonlyArray<string>
  /** Import-path globs: for Go, the full package path (`module/dir`). */
  readonly packages: ReadonlyArray<string>
}

/** One constraint: the members of its layer must not import any of the targets. */
export interface ForbidImport {
  /** Path globs against the import specifier or the resolved repository path. */
  readonly targets: ReadonlyArray<string>
  readonly severity: Severity
  /** Why the constraint exists. Required. */
  readonly rationale: string
  /** What to do instead. Required. */
  readonly remediation: string
}

/** One named layer: the selector that claims its files and the constraints they must honor. */
export interface LayerRules {
  readonly name: string
  readonly include: LayerSelector
  readonly forbidImport: ReadonlyArray<ForbidImport>
}

/** A parsed rules file. */
export interface Rules {
  readonly version: 'v1alpha1'
  readonly layers: ReadonlyArray<LayerRules>
}

/** What `parseRules` returns: the rules, or every reason the file was refused. */
export type ParsedRules =
  { readonly ok: true; readonly rules: Rules } | { readonly ok: false; readonly reasons: ReadonlyArray<string> }

/** Where the rules file lives by default, relative to the krudo root. */
export const defaultRulesPath = 'krudo/architecture/rules.yaml'

const TOP_KEYS = ['version', 'layers']
const LAYER_KEYS = ['name', 'include', 'forbid_import']
const SELECTOR_KEYS = ['paths', 'packages']
const FORBID_KEYS = ['targets', 'severity', 'rationale', 'remediation']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const unknownKeys = (value: Record<string, unknown>, allowed: ReadonlyArray<string>): ReadonlyArray<string> =>
  Object.keys(value).filter((key) => !allowed.includes(key))

const stringList = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as ReadonlyArray<string>) : undefined

// ---------------------------------------------------------------------------
// The glob matcher (ported from plainer-code's internal/audit/glob.go)
// ---------------------------------------------------------------------------

type Token = { readonly kind: 'literal'; readonly text: string } | { readonly kind: 'star' } | { readonly kind: 'any' }

const splitSegments = (pattern: string): ReadonlyArray<string> => pattern.split('/').filter((segment) => segment !== '')

/** Compiles one segment that is not `**` into tokens; undefined when it holds a character class or is empty. */
const compileSegment = (segment: string): ReadonlyArray<Token> | undefined => {
  if (segment.includes('[')) return undefined
  const tokens: Array<Token> = []
  let literal = ''
  for (const char of segment) {
    if (char === '*') {
      if (literal !== '') tokens.push({ kind: 'literal', text: literal })
      tokens.push({ kind: 'star' })
      literal = ''
    } else if (char === '?') {
      if (literal !== '') tokens.push({ kind: 'literal', text: literal })
      tokens.push({ kind: 'any' })
      literal = ''
    } else {
      literal += char
    }
  }
  if (literal !== '') tokens.push({ kind: 'literal', text: literal })
  return tokens.length === 0 ? undefined : tokens
}

/**
 * Why a pattern cannot be evaluated, or undefined when it can: empty, an
 * empty segment (a leading or trailing slash, or `//`), or a character class.
 */
export const globProblem = (pattern: string): string | undefined => {
  if (pattern.trim() === '') return 'glob pattern is empty'
  if (pattern !== pattern.trim()) return `glob pattern "${pattern}" has whitespace at its edge`
  if (pattern.includes('\\')) return `glob pattern "${pattern}" has a backslash`
  for (const segment of pattern.split('/')) {
    if (segment === '') return `glob pattern "${pattern}" has an empty segment`
    if (segment === '**') continue
    if (compileSegment(segment) === undefined)
      return `glob pattern "${pattern}" has a character class or an empty segment`
  }
  return undefined
}

const matchTokens = (tokens: ReadonlyArray<Token>, value: string): boolean => {
  const head = tokens[0]
  if (head === undefined) return value === ''
  const rest = tokens.slice(1)
  switch (head.kind) {
    case 'any':
      return value !== '' && matchTokens(rest, value.slice(1))
    case 'star':
      for (let skip = 0; skip <= value.length; skip++) {
        if (matchTokens(rest, value.slice(skip))) return true
      }
      return false
    case 'literal':
      return value.startsWith(head.text) && matchTokens(rest, value.slice(head.text.length))
  }
}

const matchSegments = (pattern: ReadonlyArray<string>, value: ReadonlyArray<string>): boolean => {
  const head = pattern[0]
  if (head === undefined) return value.length === 0
  const rest = pattern.slice(1)
  if (head === '**') {
    for (let skip = 0; skip <= value.length; skip++) {
      if (matchSegments(rest, value.slice(skip))) return true
    }
    return false
  }
  const first = value[0]
  if (first === undefined) return false
  const tokens = compileSegment(head)
  return tokens !== undefined && matchTokens(tokens, first) && matchSegments(rest, value.slice(1))
}

/**
 * Whether a `/`-separated value matches a pattern, anchored at both ends.
 * `*` and `?` match within one segment; `**` spans any number of segments,
 * including zero. Character classes are not supported and never match.
 */
export const matchGlob = (pattern: string, value: string): boolean =>
  matchSegments(splitSegments(pattern), splitSegments(value))

/**
 * The import-aware matcher for forbid targets: the pattern matches the whole
 * value or any segment-aligned suffix of it, so `internal/storage` matches
 * `github.com/x/mod/internal/storage` but never `internal/storage-fake`.
 */
export const matchGlobPath = (pattern: string, value: string): boolean => {
  if (matchGlob(pattern, value)) return true
  const patternSegments = splitSegments(pattern)
  const valueSegments = splitSegments(value)
  if (patternSegments.length === 0 || patternSegments.length >= valueSegments.length) return false
  for (let start = 0; start <= valueSegments.length - patternSegments.length; start++) {
    if (matchSegments(patternSegments, valueSegments.slice(start))) return true
  }
  return false
}

/** The id of one constraint as a finding reports it: the layer and the target. */
export const ruleId = (layer: string, target: string): string => `${layer}/${target}`

// ---------------------------------------------------------------------------
// parseRules
// ---------------------------------------------------------------------------

/**
 * Reads a boundary-rules document strictly: a field the `v1alpha1` schema
 * does not name is refused at every level, then the document is checked
 * against the schema's rules. A plainer-code rules file loads unchanged.
 */
export const parseRules = (text: string): ParsedRules => {
  let root: unknown
  try {
    root = parseYaml(text)
  } catch (error) {
    return {
      ok: false,
      reasons: [`the rules file is not YAML: ${error instanceof Error ? error.message : String(error)}`]
    }
  }
  if (!isRecord(root)) return { ok: false, reasons: ['the rules file is not a mapping of fields'] }

  const reasons: Array<string> = []
  for (const key of unknownKeys(root, TOP_KEYS)) reasons.push(`unknown field "${key}" at the top of the rules file`)
  if (root['version'] !== 'v1alpha1') reasons.push(`rules version "${String(root['version'])}" is not v1alpha1`)

  const rawLayers = root['layers']
  if (!Array.isArray(rawLayers) || rawLayers.length === 0) {
    reasons.push('the rules file declares no layers')
    return { ok: false, reasons }
  }

  const layers: Array<LayerRules> = []
  const seen = new Set<string>()
  rawLayers.forEach((rawLayer, index) => {
    const at = `layer ${index}`
    if (!isRecord(rawLayer)) {
      reasons.push(`${at} is not a mapping`)
      return
    }
    const name = rawLayer['name']
    const where = typeof name === 'string' && name.trim() !== '' ? `layer "${name}"` : at
    for (const key of unknownKeys(rawLayer, LAYER_KEYS)) reasons.push(`${where}: unknown field "${key}"`)
    if (typeof name !== 'string' || name.trim() === '') {
      reasons.push(`${at}: layer name is required`)
    } else if (seen.has(name)) {
      reasons.push(`${where}: declared more than once`)
    } else {
      seen.add(name)
    }

    const include = rawLayer['include']
    // A list that is absent is empty; a list of the wrong shape is refused.
    const listOr = (key: string): ReadonlyArray<string> | undefined =>
      include !== undefined && !isRecord(include)
        ? undefined
        : isRecord(include) && include[key] !== undefined
          ? stringList(include[key])
          : []
    const paths = isRecord(include) ? listOr('paths') : undefined
    const packages = isRecord(include) ? listOr('packages') : undefined
    if (!isRecord(include)) {
      reasons.push(`${where}: include is required`)
    } else {
      for (const key of unknownKeys(include, SELECTOR_KEYS)) reasons.push(`${where}: unknown field "${key}" in include`)
      for (const [key, list] of [
        ['paths', paths],
        ['packages', packages]
      ] as const) {
        if (list === undefined) reasons.push(`${where}: ${key} must be a list of globs`)
      }
      if ((paths === undefined || paths.length === 0) && (packages === undefined || packages.length === 0)) {
        reasons.push(`${where}: the layer selector needs at least one path or package pattern`)
      }
      for (const pattern of [...(paths ?? []), ...(packages ?? [])]) {
        const problem = globProblem(pattern)
        if (problem !== undefined) reasons.push(`${where}: ${problem}`)
      }
    }

    const forbidImport: Array<ForbidImport> = []
    const rawForbid = rawLayer['forbid_import']
    if (!Array.isArray(rawForbid) || rawForbid.length === 0) {
      reasons.push(`${where}: declares no forbid_import constraints`)
    } else {
      rawForbid.forEach((raw, i) => {
        const atForbid = `${where} forbid_import ${i}`
        if (!isRecord(raw)) {
          reasons.push(`${atForbid} is not a mapping`)
          return
        }
        for (const key of unknownKeys(raw, FORBID_KEYS)) reasons.push(`${atForbid}: unknown field "${key}"`)
        const targets = stringList(raw['targets'])
        if (targets === undefined || targets.length === 0) reasons.push(`${atForbid}: declares no targets`)
        for (const target of targets ?? []) {
          const problem = globProblem(target)
          if (problem !== undefined) reasons.push(`${atForbid}: ${problem}`)
        }
        const rawSeverity = raw['severity']
        let severity: Severity = 'error'
        if (rawSeverity !== undefined && rawSeverity !== '') {
          if (rawSeverity === 'error' || rawSeverity === 'warning') severity = rawSeverity
          else reasons.push(`${atForbid}: severity "${String(rawSeverity)}" is not error or warning`)
        }
        const rationale = raw['rationale']
        const remediation = raw['remediation']
        if (typeof rationale !== 'string' || rationale.trim() === '') reasons.push(`${atForbid}: requires a rationale`)
        if (typeof remediation !== 'string' || remediation.trim() === '')
          reasons.push(`${atForbid}: requires a remediation`)
        if (
          targets !== undefined &&
          targets.length > 0 &&
          typeof rationale === 'string' &&
          typeof remediation === 'string'
        ) {
          forbidImport.push({ targets, severity, rationale, remediation })
        }
      })
    }

    if (typeof name === 'string' && paths !== undefined && packages !== undefined) {
      layers.push({ name, include: { paths, packages }, forbidImport })
    }
  })

  if (reasons.length > 0) return { ok: false, reasons }
  return { ok: true, rules: { version: 'v1alpha1', layers } }
}
