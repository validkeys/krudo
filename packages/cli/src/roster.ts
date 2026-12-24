import { readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

// ---------------------------------------------------------------------------
// The agent file (R1, decision 102)
// ---------------------------------------------------------------------------

/** A runner: the model answers directly, or the agent launches headless. */
export type AgentRunner = 'model' | 'headless-agent'

/** What the agent may read, edit and call, as globs and a tool allowlist. */
export interface AgentPermissions {
  readonly read: ReadonlyArray<string>
  readonly edit: ReadonlyArray<string>
  readonly tools: ReadonlyArray<string>
}

/**
 * One agent of the roster: `krudo/agents/<name>.md` read whole. The name comes
 * from the filename; the body is the instructions. The file is data — no code
 * adds an agent (R2).
 */
export interface AgentFile {
  readonly name: string
  /** What the agent is for; the one field `roster lint` requires (R2). */
  readonly description: string
  readonly model: string | undefined
  readonly runner: AgentRunner
  readonly permissions: AgentPermissions | undefined
  readonly steps: ReadonlyArray<string>
  readonly skills: ReadonlyArray<string>
  readonly body: string
  /** The file, relative to the krudo root. */
  readonly file: string
}

/** A file that is not an agent krudo can read: which one, and why. Never fatal to another agent (R2). */
export interface InvalidAgentFile {
  readonly file: string
  readonly reason: string
}

/** The roster: every agent that reads, and every file that is not one. */
export interface Roster {
  readonly agents: ReadonlyArray<AgentFile>
  readonly invalid: ReadonlyArray<InvalidAgentFile>
}

/** The name an agent file may carry: lower-case letters, digits and hyphens (R1). */
const NAME = /^[a-z0-9-]+$/

/** The folder the roster reads, from the `designs.roster` config value; default `krudo/agents` (decision 102). */
export const rosterFolder = (root: string, roster?: string | undefined): string => {
  if (roster === undefined || roster === '') return join(root, 'krudo', 'agents')
  return isAbsolute(roster) ? roster : join(root, roster)
}

/** The frontmatter of an agent file, and what follows it; undefined when the file has no closed frontmatter block. */
const frontmatterOf = (text: string): { readonly fields: string; readonly body: string } | undefined => {
  const open = /^---[^\S\n]*\r?\n/.exec(text)
  if (open === null) return undefined
  const rest = text.slice(open[0].length)
  const close = /^(?:---|\.\.\.)[^\S\n]*$/m.exec(rest)
  if (close === null) return undefined
  return { fields: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length).trim() }
}

/** A string array the frontmatter holds; undefined when the field is absent, a reason when it is the wrong shape. */
const stringsOf = (value: unknown, field: string): { ok: true; value?: ReadonlyArray<string> } | { ok: false; reason: string } => {
  if (value === undefined) return { ok: true }
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    return { ok: false, reason: `the frontmatter's ${field} is not a list of strings` }
  }
  return { ok: true, value: value as ReadonlyArray<string> }
}

/** Reads one agent file into an AgentFile, or the reason it is not one. */
const readAgent = (text: string, file: string): { ok: true; agent: AgentFile } | { ok: false; reason: string } => {
  const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })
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

  const name = file.slice(file.lastIndexOf('/') + 1, -'.md'.length)
  if (!NAME.test(name)) return refuse(`the name "${name}" is not lower-case letters, digits and hyphens`)

  const description = typeof record['description'] === 'string' ? record['description'].trim() : ''

  const model = record['model']
  if (model !== undefined && typeof model !== 'string') return refuse('the frontmatter\'s model is not a string')

  const runner = record['runner'] ?? 'model'
  if (runner !== 'model' && runner !== 'headless-agent') {
    return refuse(`the frontmatter's runner is neither model nor headless-agent: ${String(runner)}`)
  }

  const permissions = record['permissions']
  let read: ReadonlyArray<string> | undefined
  let edit: ReadonlyArray<string> | undefined
  let tools: ReadonlyArray<string> | undefined
  if (permissions !== undefined) {
    if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) {
      return refuse("the frontmatter's permissions is not a mapping of read, edit and tools")
    }
    const perms = permissions as Record<string, unknown>
    for (const [field, value] of Object.entries(perms)) {
      const list = stringsOf(value, `permissions.${field}`)
      if (!list.ok) return refuse(list.reason)
      if (field === 'read') read = list.value
      else if (field === 'edit') edit = list.value
      else if (field === 'tools') tools = list.value
      else return refuse(`the frontmatter's permissions holds a field R1 does not name: ${field}`)
    }
  }

  const steps = stringsOf(record['steps'], 'steps')
  if (!steps.ok) return refuse(steps.reason)
  const skills = stringsOf(record['skills'], 'skills')
  if (!skills.ok) return refuse(skills.reason)

  return {
    ok: true,
    agent: {
      name,
      description,
      model: typeof model === 'string' ? model : undefined,
      runner,
      permissions:
        permissions === undefined
          ? undefined
          : { read: read ?? [], edit: edit ?? [], tools: tools ?? [] },
      steps: steps.value ?? [],
      skills: skills.value ?? [],
      body: parts.body,
      file
    }
  }
}

/**
 * Reads the roster: one agent per `<name>.md` under the roster folder —
 * `krudo/agents` by default, `designs.roster` when the config names one. A
 * file that does not read is an `invalid` entry and never hides the others.
 */
export const readRoster = (root: string, options?: { readonly roster?: string | undefined }): Roster => {
  const folder = rosterFolder(root, options?.roster)
  let entries: ReadonlyArray<string>
  try {
    entries = readdirSync(folder)
  } catch {
    return { agents: [], invalid: [] }
  }
  // Every file is named as the report shows it: the roster folder as the
  // config or the default took it, relative to the root when it was.
  const shown = (entry: string): string => {
    const base = root !== '' && folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : folder
    return join(base, entry)
  }
  const agents: Array<AgentFile> = []
  const invalid: Array<InvalidAgentFile> = []
  for (const entry of entries.filter((e) => e.endsWith('.md')).sort()) {
    const file = join(folder, entry)
    const rel = shown(entry)
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      invalid.push({ file: rel, reason: 'the file could not be read' })
      continue
    }
    const read = readAgent(text, rel)
    if (read.ok) agents.push(read.agent)
    else invalid.push({ file: rel, reason: read.reason })
  }
  agents.sort((a, b) => a.name.localeCompare(b.name))
  invalid.sort((a, b) => a.file.localeCompare(b.file))
  return { agents, invalid }
}
