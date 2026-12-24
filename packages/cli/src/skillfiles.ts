import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SkillBindings, SkillSlot } from '@krudo/core'
import { skills } from './skills.js'

// ---------------------------------------------------------------------------
// The roots and precedence (S2)
// ---------------------------------------------------------------------------

/**
 * Where a skill file lives, in the order of precedence: the repository's own
 * `krudo/skills`, the host repository's `.agents/skills` and `.claude/skills`
 * (read only), the built-ins in the binary, then the user's folder.
 */
export type SkillSource = 'repo' | 'agents' | 'claude' | 'built-in' | 'user'

/** Every source, in the order of precedence. */
export const skillSources: ReadonlyArray<SkillSource> = ['repo', 'agents', 'claude', 'built-in', 'user']

/** The folders of the sources under the krudo root. A built-in is in the binary and the user root is under the home directory. */
const folders: Readonly<Record<'repo' | 'agents' | 'claude', string>> = {
  repo: 'krudo/skills',
  agents: '.agents/skills',
  claude: '.claude/skills'
}

/** The user's skills folder: `KRUDO_SKILLS_HOME`, else `~/.config/krudo/skills`, beside krudo's config and memory. */
export const userSkillsHome = (): string => {
  const given = process.env['KRUDO_SKILLS_HOME']
  return given !== undefined && given !== '' ? given : join(homedir(), '.config', 'krudo', 'skills')
}

// ---------------------------------------------------------------------------
// One skill file (S1), and a file that is not one (S3)
// ---------------------------------------------------------------------------

/** One skill file krudo can read. */
export interface SkillFile {
  readonly name: string
  readonly description: string
  /** The body: the file with its frontmatter stripped. */
  readonly body: string
  readonly source: SkillSource
  /** The file, relative to the krudo root; a built-in has none. */
  readonly path: string | undefined
}

/** A file that is not a skill krudo can read: which one, and why. Never fatal to another skill (S3). */
export interface InvalidSkillFile {
  readonly path: string
  readonly reason: string
}

/** Where a file is, as the report names it. */
export interface SkillPlace {
  readonly source: SkillSource
  /** The path the report names; a built-in has none. */
  readonly path?: string | undefined
  /** The folder the file is in. A skill's name must equal it; a built-in has no folder. */
  readonly folder?: string | undefined
}

/** What reading a skill file gives: the skill, or the reason the file is not one. */
export type ReadSkill =
  { readonly ok: true; readonly skill: SkillFile } | { readonly ok: false; readonly reason: string }

/** A skill name, as the Agent Skills standard writes it: lower-case letters, digits and single hyphens. */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** The frontmatter of a SKILL.md, and what follows it; undefined when the file has no closed frontmatter block. */
const frontmatterOf = (text: string): { readonly fields: string; readonly body: string } | undefined => {
  // The block opens the file with a line that is only `---`, and closes with a line that is only `---` or `...`.
  const open = /^---[^\S\n]*\r?\n/.exec(text)
  if (open === null) return undefined
  const rest = text.slice(open[0].length)
  const close = /^(?:---|\.\.\.)[^\S\n]*$/m.exec(rest)
  if (close === null) return undefined
  return { fields: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length).trim() }
}

/** Reads a SKILL.md: its name and description from the frontmatter, and the body under it. */
export const readSkill = (text: string, place: SkillPlace): ReadSkill => {
  const refuse = (reason: string): ReadSkill => ({ ok: false, reason })
  const parts = frontmatterOf(text)
  if (parts === undefined) {
    return refuse(
      text.startsWith('---')
        ? 'the frontmatter is never closed (--- or ...)'
        : 'the file does not open with a frontmatter block (---)'
    )
  }
  let fields: unknown
  try {
    fields = parseYaml(parts.fields)
  } catch (error) {
    const why = error instanceof Error ? (error.message.split('\n')[0] ?? error.message) : String(error)
    return refuse(`the frontmatter is not valid YAML: ${why}`)
  }
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    return refuse('the frontmatter is not a mapping of fields')
  }
  const record = fields as Record<string, unknown>

  const name = record['name']
  if (typeof name !== 'string' || name === '') return refuse('the frontmatter has no name')
  if (!NAME.test(name)) return refuse(`the name "${name}" is not lower-case letters, digits and single hyphens`)
  if (name.length > 64) return refuse('the name is longer than 64 characters')
  if (place.folder !== undefined && name !== place.folder) {
    return refuse(`the name "${name}" differs from its folder "${place.folder}"`)
  }

  // A description is one line of metadata. A block scalar in the frontmatter
  // ends with a line break YAML keeps; it is not part of what was written.
  const description = typeof record['description'] === 'string' ? record['description'].trim() : record['description']
  if (typeof description !== 'string' || description === '') return refuse('the frontmatter has no description')
  if (description.length > 1024) return refuse('the description is longer than 1024 characters')

  return { ok: true, skill: { name, description, body: parts.body, source: place.source, path: place.path } }
}

// ---------------------------------------------------------------------------
// The resolver: first match by precedence, every copy named (S2)
// ---------------------------------------------------------------------------

/** A skill and every copy of it, the copy that resolves first. */
export interface ResolvedSkill {
  readonly name: string
  /** The copy that resolves: the first by precedence. */
  readonly skill: SkillFile
  /** Every copy that reads as this skill, in the order of precedence. */
  readonly copies: ReadonlyArray<SkillFile>
}

/** Every skill a project has, and every file that is not one. */
export interface SkillIndex {
  /** Every skill that resolves, by name, in name order. */
  readonly skills: ReadonlyArray<ResolvedSkill>
  /** Every file that is not a skill krudo can read, in the order of the roots. Never fatal to another skill (S3). */
  readonly invalid: ReadonlyArray<InvalidSkillFile>
}

/** What the resolver reads. */
export interface SkillRoots {
  /** The krudo root, absolute. */
  readonly root: string
  /** The user's skills folder. Default: {@link userSkillsHome}. */
  readonly userHome?: string | undefined
}

/** The skill folders directly under a root, in name order; none when the root is not there. */
const foldersUnder = (dir: string): ReadonlyArray<string> => {
  try {
    // A name never starts with a dot, so a dot-folder is no skill folder.
    return readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .sort()
  } catch {
    return []
  }
}

/** Reads `<dir>/<folder>/SKILL.md`. Undefined when the folder holds no such file. */
const skillFileIn = (dir: string, folder: string, place: Omit<SkillPlace, 'folder'>): ReadSkill | undefined => {
  const abs = join(dir, folder, 'SKILL.md')
  let stat
  try {
    stat = statSync(abs)
  } catch {
    return undefined
  }
  if (!stat.isFile()) return undefined
  let text: string
  try {
    text = readFileSync(abs, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error)
    return { ok: false, reason: `the file could not be read: ${code}` }
  }
  return readSkill(text, { ...place, folder })
}

/**
 * Resolves every skill a project has (S2). Each root is read in the order of
 * precedence; a name in several roots resolves to the first, and the others
 * are kept as its copies. A file that is not a skill is left out of
 * resolution and reported, so one bad file never hides another skill (S3).
 */
export const resolveSkills = (options: SkillRoots): SkillIndex => {
  const { root } = options
  const userHome = options.userHome ?? userSkillsHome()
  const byName = new Map<string, Array<SkillFile>>()
  const invalid: Array<InvalidSkillFile> = []

  const add = (skill: SkillFile): void => {
    const copies = byName.get(skill.name) ?? []
    copies.push(skill)
    byName.set(skill.name, copies)
  }

  // One root on disk: every skill folder under `dir`, each file named as `shown` says.
  const readRoot = (dir: string, source: SkillSource, shown: (folder: string) => string): void => {
    for (const folder of foldersUnder(dir)) {
      const path = shown(folder)
      const read = skillFileIn(dir, folder, { source, path })
      if (read === undefined) continue
      if (read.ok) add(read.skill)
      else invalid.push({ path, reason: read.reason })
    }
  }

  for (const source of ['repo', 'agents', 'claude'] as const) {
    const base = folders[source]
    readRoot(join(root, base), source, (folder) => `${base}/${folder}/SKILL.md`)
  }
  for (const shipped of skills) {
    const read = readSkill(shipped.text, { source: 'built-in', path: undefined })
    if (read.ok) add(read.skill)
    else invalid.push({ path: `built-in ${shipped.name}`, reason: read.reason })
  }
  readRoot(userHome, 'user', (folder) => join(userHome, folder, 'SKILL.md'))

  const found: Array<ResolvedSkill> = [...byName.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, copies]) => ({ name, skill: copies[0]!, copies }))
  return { skills: found, invalid }
}

/** The skill folders directly under a folder: those with a `SKILL.md`. */
const skillFoldersIn = (dir: string): ReadonlyArray<string> =>
  foldersUnder(dir).filter((folder) => {
    try {
      return statSync(join(dir, folder, 'SKILL.md')).isFile()
    } catch {
      return false
    }
  })

/** A `KRUDO_SKILLS_HOME` that names the folder above the skills, so none are read. */
export interface SkillsHomeTooHigh {
  /** What `KRUDO_SKILLS_HOME` names. It holds no skill folder. */
  readonly home: string
  /** The folder under it that holds the skills. */
  readonly skills: string
  /** How many skills that folder holds. */
  readonly held: number
}

/**
 * Finds a `KRUDO_SKILLS_HOME` that names the folder above the skills: it
 * holds no skill folder itself, and a folder under it holds some. krudo reads
 * none from there; the verbs say so, rather than let the skills vanish.
 */
export const skillsHomeTooHigh = (): SkillsHomeTooHigh | undefined => {
  const given = process.env['KRUDO_SKILLS_HOME']
  if (given === undefined || given === '') return undefined
  const home = userSkillsHome()
  if (skillFoldersIn(home).length > 0) return undefined
  for (const sub of foldersUnder(home)) {
    const held = skillFoldersIn(join(home, sub)).length
    if (held > 0) return { home, skills: join(home, sub), held }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Bindings: a skill for a role slot (S5)
// ---------------------------------------------------------------------------

/** Every slot a skill can be bound to, in the order of the spec. */
export const skillSlots: ReadonlyArray<SkillSlot> = ['review', 'design', 'planner', 'summarize', 'explain']

/** The slot each role answers. A role with no entry is sent no skill, whatever is bound. The Referee and the change Reviewer share `review`: one skill for both kinds of review. */
const slotsOf: Readonly<Partial<Record<string, SkillSlot>>> = {
  referee: 'review',
  reviewer: 'review',
  planner: 'planner',
  summarizer: 'summarize',
  explainer: 'explain',
  // The orchestrator answers the design slot (S6): its assignment is a design verb's work.
  orchestrator: 'design'
}

/** The slot a role answers, or undefined when it answers none. */
export const skillSlotOf = (role: string): SkillSlot | undefined => slotsOf[role]

/**
 * A role's instructions with a skill appended (S5): the instructions, then the
 * skill under a heading of its own, so the rules that follow still read as
 * separate from it.
 */
export const withSkill = (instructions: string, skill: SkillFile): string =>
  `${instructions}\n\n### Skill: ${skill.name}\n\n${skill.body}`

/**
 * The skill bound to the slot a role answers (S5): the copy that resolves, or
 * undefined when the role answers no slot, nothing is bound to it, or what is
 * bound names no skill.
 */
export const boundSkill = (bindings: SkillBindings | undefined, role: string, root: string): SkillFile | undefined => {
  const slot = skillSlotOf(role)
  const name = slot === undefined ? undefined : bindings?.[slot]
  if (name === undefined) return undefined
  return resolveSkills({ root }).skills.find((skill) => skill.name === name)?.skill
}

/** The file a binding is written in. */
const configFile = 'krudo.config.ts'

/** A binding that resolves: the slot, the skill it names, and where that skill resolved. */
export interface SkillBinding {
  readonly slot: SkillSlot
  readonly skill: string
  readonly source: SkillSource
  readonly path: string | undefined
}

/** A bad skill file, a bad `skills` field, or a binding that names no skill. Each says where to fix it and why. */
export type SkillFinding =
  | { readonly kind: 'file'; readonly path: string; readonly reason: string }
  | { readonly kind: 'config'; readonly path: string; readonly reason: string }
  | {
      readonly kind: 'binding'
      readonly path: string
      readonly slot: SkillSlot
      readonly skill: string
      readonly reason: string
    }

/** What checking the bindings gives: every finding, and every binding that resolves. */
export interface SkillBindingsResult {
  readonly findings: ReadonlyArray<SkillFinding>
  readonly bindings: ReadonlyArray<SkillBinding>
}

const isSlot = (key: string): key is SkillSlot => (skillSlots as ReadonlyArray<string>).includes(key)

/**
 * Checks the `skills` field of a `krudo.config.ts` against the resolved
 * skills. A binding that names a skill resolves to where that skill comes
 * from; one that names nothing is a finding at the config file, as is a field
 * that is not a slot or a name.
 */
export const skillBindings = (bindings: SkillBindings | undefined, index: SkillIndex): SkillBindingsResult => {
  const findings: Array<SkillFinding> = []
  const resolved: Array<SkillBinding> = []
  if (bindings === undefined) return { findings, bindings: resolved }
  if (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings)) {
    findings.push({ kind: 'config', path: configFile, reason: 'skills must map a slot to a skill name' })
    return { findings, bindings: resolved }
  }
  const record = bindings as Record<string, unknown>

  for (const slot of skillSlots) {
    const skill = record[slot]
    if (skill === undefined) continue
    if (typeof skill !== 'string' || skill === '') {
      findings.push({ kind: 'config', path: configFile, reason: `skills.${slot} must be a skill name` })
      continue
    }
    const found = index.skills.find((candidate) => candidate.name === skill)
    if (found === undefined) {
      findings.push({
        kind: 'binding',
        path: configFile,
        slot,
        skill,
        reason: `skills.${slot} names "${skill}", which resolves to no skill`
      })
      continue
    }
    resolved.push({ slot, skill, source: found.skill.source, path: found.skill.path })
  }
  for (const key of Object.keys(record)) {
    if (isSlot(key)) continue
    findings.push({
      kind: 'config',
      path: configFile,
      reason: `skills.${key} is not a slot (${skillSlots.join(', ')})`
    })
  }
  return { findings, bindings: resolved }
}
