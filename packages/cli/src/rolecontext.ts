import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildContext, renderDictionary, type ContextLayers, type Dictionary, type RuleOverride } from '@krudo/agents'
import type { Role } from '@krudo/agents'
import type { KrudoConfig } from '@krudo/core'
import type { Index } from './claims.js'
import { codeMap, type CodeMap } from './codemap.js'
import { toDictionary } from './dictionary.js'
import { loadKrudoConfig } from './krudoconfig.js'
import { memoryOf } from './roleport.js'
import { boundSkill, withSkill, type SkillFile } from './skillfiles.js'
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
  /**
   * The whole text of files read for this brief, each with its path.
   * When absent, no files layer is added.
   */
  readonly files?: ReadonlyArray<{ readonly path: string; readonly text: string }> | undefined
}

// ---------------------------------------------------------------------------
// roleContext
// ---------------------------------------------------------------------------

/** What roleContext returns: the built context, the dictionary, the code map it was rendered from, and the rule overrides. */
export interface RoleContextResult {
  /** The full context text to send to the role. */
  readonly context: string
  /**
   * The dictionary the context was rendered from. A gate must check a role's
   * answer against this same dictionary, so that the prompt and the gate
   * cannot disagree.
   */
  readonly dictionary: Dictionary
  /** The text of the code map the context was rendered from. Empty when there is none. */
  readonly code: string
  /**
   * The code map the context was rendered from. Undefined when the role gets
   * no code layer: the Author, or any role under `codeMap: false`.
   */
  readonly map: CodeMap | undefined
  /**
   * The rule overrides from krudo.config.ts. Returned here so every report
   * can show them (the spec: shown in every report).
   */
  readonly ruleOverrides: ReadonlyArray<RuleOverride>
}

/**
 * Builds the context a role is sent, from the project's own files.
 *
 * Layer order (fixed): role → rules → project rules → dictionary → code → files → brief → memory.
 *
 * The Author is not sent the code layer, and no role is when krudo.config.ts
 * turns the code map off. The files a caller read for the brief follow the
 * code layer. Rule narrowings agreed on the brief are applied:
 * the narrowed rule is left out of the project rules, and a line names it
 * with its reason. A skill bound in krudo.config.ts to the slot this role
 * answers is appended to the role's instructions (S5).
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

  // 4. Load krudo.config.ts: the rule overrides, the code map setting, and
  //    the skill bound to the slot this role answers (S5). A config that
  //    cannot be loaded adds nothing, as it never did.
  let ruleOverrides: ReadonlyArray<RuleOverride> = []
  let codeMapSetting: KrudoConfig['codeMap']
  let skill: SkillFile | undefined
  try {
    const configResult = await loadKrudoConfig(pkgPath, index.root)
    if ('config' in configResult) {
      ruleOverrides = (configResult.config.ruleOverrides ?? []).map((r) => ({
        rule: r.rule,
        reason: r.reason
      }))
      codeMapSetting = configResult.config.codeMap
      skill = boundSkill(configResult.config.skills, role.name, pkgPath)
    }
  } catch {
    ruleOverrides = []
  }

  // 5. Build the code map (all roles except Author), unless the config turns it off.
  const map = role.name === 'author' || codeMapSetting === false ? undefined : codeMap(pkgPath, codeMapSetting)
  const code = map?.text ?? ''

  // 6. Build the brief layer.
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

  // 7. Recall memory entries for the tags.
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

  // 8. Build the layers and call buildContext.
  const layers: ContextLayers = {
    role: skill === undefined ? role.instructions : withSkill(role.instructions, skill),
    projectRules,
    dictionary: renderDictionary(dictionary),
    code: code || undefined,
    files: source.files && source.files.length > 0 ? source.files : undefined,
    brief: briefLayer,
    memory: memoryEntries.length > 0 ? [...memoryEntries] : undefined
  }

  const context = buildContext(layers, ruleOverrides)

  return { context, ruleOverrides, dictionary, code, map }
}
