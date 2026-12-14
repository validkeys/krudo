import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseSync } from 'oxc-parser'
import type { ExportNamedDeclaration, Statement } from '@oxc-project/types'
import { buildContext, renderDictionary, type ContextLayers, type Dictionary, type RuleOverride } from '@krudo/agents'
import type { Role } from '@krudo/agents'
import type { Index } from './claims.js'
import { toDictionary } from './dictionary.js'
import { loadKrudoConfig } from './krudoconfig.js'
import { memoryOf } from './roleport.js'
import type { Brief } from './briefstore.js'
import { claimBelongsToPackage, relativeTo, type WorkspacePackage } from './workspace.js'

// ---------------------------------------------------------------------------
// RoleContextSource
// ---------------------------------------------------------------------------

/**
 * The raw inputs a caller supplies to `roleContext`. It gathers from the
 * project; `roleContext` orders and formats them.
 */
export interface RoleContextSource {
  /** The claims index, already loaded. */
  readonly index: Index
  /** The absolute path of the package directory. */
  readonly pkgPath: string
  /**
   * The brief to include, when the verb is acting on one.
   * When absent, no brief layer is added.
   */
  readonly brief?: Brief | undefined
  /**
   * Feature names whose memory entries to recall.
   * Used to filter the recall to the area in scope.
   */
  readonly tags: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// codeDigest
// ---------------------------------------------------------------------------

/** The maximum total characters in the code digest. */
const CODE_DIGEST_MAX = 6000

/**
 * Collects the names of exports from one TypeScript source file using the oxc
 * parser. Returns an empty array when the file cannot be parsed.
 */
const exportsOf = (filePath: string): ReadonlyArray<string> => {
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  try {
    const result = parseSync(filePath, text)
    const names: Array<string> = []
    for (const stmt of result.program.body as Statement[]) {
      if (stmt.type !== 'ExportNamedDeclaration') continue
      const decl = stmt as ExportNamedDeclaration
      // Named exports: `export { foo, bar }`
      if (decl.specifiers && decl.specifiers.length > 0) {
        for (const spec of decl.specifiers) {
          if (spec.local.type === 'Identifier') names.push(spec.local.name)
        }
      }
      // `export const foo = ...` or `export function foo() ...`
      if (decl.declaration) {
        const d = decl.declaration
        if (d.type === 'VariableDeclaration') {
          for (const v of d.declarations) {
            if (v.id.type === 'Identifier') names.push(v.id.name)
          }
        } else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id?.type === 'Identifier') {
          names.push(d.id.name)
        }
      }
    }
    return names
  } catch {
    return []
  }
}

/** Recursively collects all .ts files from a directory, excluding node_modules and krudo/. */
const collectTsFiles = (dir: string): ReadonlyArray<string> => {
  const files: Array<string> = []
  let names: Array<string>
  try {
    names = readdirSync(dir) as Array<string>
  } catch {
    return []
  }
  for (const name of names) {
    const full = join(dir, name)
    let isDir: boolean
    let isFile: boolean
    try {
      const stat = statSync(full)
      isDir = stat.isDirectory()
      isFile = stat.isFile()
    } catch {
      continue
    }
    if (isDir) {
      // Skip node_modules, dist, and krudo/ — the implementation is listed to be known.
      if (name === 'node_modules' || name === 'dist' || name === 'krudo') continue
      files.push(...collectTsFiles(full))
    } else if (isFile && name.endsWith('.ts') && !name.endsWith('.d.ts')) {
      files.push(full)
    }
  }
  return files
}

/**
 * Builds a compact digest of the codebase: which .ts files exist under src/,
 * each with the names of what it exports. Capped at six thousand characters.
 *
 * The implementation is listed to be known, never shown whole.
 */
export const codeDigest = (pkgPath: string): string => {
  const srcDir = join(pkgPath, 'src')
  if (!existsSync(srcDir)) return ''

  const files = collectTsFiles(srcDir)
  const lines: Array<string> = []
  let total = 0

  for (const file of files) {
    const relPath = relative(pkgPath, file)
    const names = exportsOf(file)
    const line = names.length > 0 ? `${relPath}: ${names.join(', ')}` : relPath
    if (total + line.length + 1 > CODE_DIGEST_MAX) break
    lines.push(line)
    total += line.length + 1
  }

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// roleContext
// ---------------------------------------------------------------------------

/** What roleContext returns: the built context, the dictionary and code it was rendered from, and the rule overrides. */
export interface RoleContextResult {
  /** The full context text to send to the role. */
  readonly context: string
  /**
   * The dictionary the context was rendered from. A gate must check a role's
   * answer against this same dictionary, so that the prompt and the gate
   * cannot disagree.
   */
  readonly dictionary: Dictionary
  /** The code digest the context was rendered from. Empty when there is none. */
  readonly code: string
  /**
   * The rule overrides from krudo.config.ts. Returned here so every report
   * can show them (the spec: shown in every report).
   */
  readonly ruleOverrides: ReadonlyArray<RuleOverride>
}

/**
 * Builds the context a role is sent, from the project's own files.
 *
 * Layer order (fixed): role → rules → project rules → dictionary → code → brief → memory.
 *
 * The Author is not sent the code layer. Rule narrowings agreed on the brief
 * are applied: the narrowed rule is left out of the project rules, and a line
 * names it with its reason.
 *
 * Nothing here decides anything. It gathers, and `buildContext` orders.
 */
export const roleContext = async <I, O>(source: RoleContextSource, role: Role<I, O>): Promise<RoleContextResult> => {
  const { index, pkgPath, brief, tags } = source

  // 1. Load project rules from krudo/AGENTS.md.
  let projectRules: string | undefined
  const agentsMd = join(pkgPath, 'krudo', 'AGENTS.md')
  if (existsSync(agentsMd)) {
    try {
      projectRules = readFileSync(agentsMd, 'utf8').trim() || undefined
    } catch {
      projectRules = undefined
    }
  }

  // 2. Apply brief-level rule narrowings to project rules.
  //    A narrowed rule is left out of the project rules the role is sent,
  //    and a line names it with its reason.
  const ruleNarrowings = brief?.ruleOverrides ?? []
  if (ruleNarrowings.length > 0 && projectRules !== undefined) {
    let narrowed = projectRules
    const narrowingNotes: Array<string> = []
    for (const narrowing of ruleNarrowings) {
      // Remove sentences containing the rule text from the project rules.
      // We do a simple line-by-line filter: exclude lines that contain the rule text.
      const lines = narrowed.split('\n')
      const filtered = lines.filter((line) => !line.includes(narrowing.rule))
      narrowed = filtered.join('\n')
      narrowingNotes.push(
        `Rule narrowed for this brief: "${narrowing.rule}" — ${narrowing.reason} (agreed by ${narrowing.agreed.by})`
      )
    }
    projectRules = [narrowed.trim(), ...narrowingNotes].filter(Boolean).join('\n')
    if (!projectRules.trim()) projectRules = undefined
  }

  // 3. Build the dictionary for this package. A claim's dir is relative to
  // the workspace root, so membership is decided the way the rest of krudo
  // decides it; pkgPath itself is absolute.
  const pkg: WorkspacePackage = { name: '', path: pkgPath, dir: relativeTo(index.root, pkgPath) }
  const inPackage = (dir: string): boolean => claimBelongsToPackage(dir, pkg, index.root)
  const pkgIndex: Index = {
    ...index,
    claims: index.claims.filter((c) => inPackage(c.dir)),
    features: index.features.filter((f) => inPackage(f.dir))
  }
  const dictionary = toDictionary(pkgIndex, pkg.dir)

  // 4. Build the code digest (all roles except Author).
  const code = role.name === 'author' ? undefined : codeDigest(pkgPath)

  // 5. Build the brief layer.
  let briefLayer: ContextLayers['brief'] | undefined
  if (brief !== undefined) {
    briefLayer = {
      text: brief.text,
      rounds: brief.rounds
        .filter((r) => r.by === 'agent' || r.by === 'user')
        .map((r) => ({
          question: r.by === 'agent' ? r.text : '',
          answer: r.by === 'user' ? r.text : ''
        }))
        .filter((r) => r.question || r.answer)
    }
  }

  // 6. Recall memory entries for the tags.
  let memoryEntries: ReadonlyArray<string> = []
  if (tags.length > 0) {
    try {
      const memory = await memoryOf(pkgPath)
      const hits = await memory.recall('', { tags: [...tags], limit: 10 })
      // If not in a session, close after use.
      if (process.env['KRUDO_SESSION'] !== '1') {
        await memory.close()
      }
      memoryEntries = hits.map((h) => h.entry.text)
    } catch {
      // Memory unavailable: skip silently.
      memoryEntries = []
    }
  }

  // 7. Load ruleOverrides from krudo.config.ts.
  let ruleOverrides: ReadonlyArray<RuleOverride> = []
  try {
    const configResult = await loadKrudoConfig(pkgPath, index.root)
    if ('config' in configResult) {
      ruleOverrides = (configResult.config.ruleOverrides ?? []).map((r) => ({
        rule: r.rule,
        reason: r.reason
      }))
    }
  } catch {
    ruleOverrides = []
  }

  // 8. Build the layers and call buildContext.
  const layers: ContextLayers = {
    role: role.instructions,
    projectRules,
    dictionary: renderDictionary(dictionary),
    code: code || undefined,
    brief: briefLayer,
    memory: memoryEntries.length > 0 ? [...memoryEntries] : undefined
  }

  const context = buildContext(layers, ruleOverrides)

  return { context, ruleOverrides, dictionary, code: code || '' }
}
