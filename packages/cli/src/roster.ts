import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, matchesGlob, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { Box, renderToString, Text } from 'ink'
import React from 'react'
import { parse as parseYaml } from 'yaml'
import type { Command } from './command.js'
import { frontmatterOf } from './frontmatter.js'
import { canonical, codeRoot } from './gitrev.js'
import { loadKrudoConfig } from './krudoconfig.js'
import { resolveSkills } from './skillfiles.js'
import { relativeTo, resolveWorkspace } from './workspace.js'
import { emit, type Verb, type VerbResult } from './verb.js'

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
  /** What the agent is for; the one field `agents lint` requires (R2). */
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
  readonly path: string
  readonly reason: string
}

/** The roster: every agent that reads, and every file that is not one. */
export interface Roster {
  readonly agents: ReadonlyArray<AgentFile>
  readonly invalid: ReadonlyArray<InvalidAgentFile>
}

/** The name an agent file may carry: lower-case letters, digits and hyphens (R1). */
const NAME = /^[a-z0-9-]+$/

/**
 * The folder the roster reads, from the `designs.roster` config value; default
 * `krudo/agents` (decision 102). An absolute roster is canonicalised because
 * `root` already is: one that reaches the same folder through a symlink would
 * otherwise stop matching the `startsWith` containment check in `shown` and be
 * echoed back as an absolute path instead of a root-relative one.
 */
export const rosterFolder = (root: string, roster?: string | undefined): string => {
  if (roster === undefined || roster === '') return join(root, 'krudo', 'agents')
  return isAbsolute(roster) ? canonical(roster) : join(root, roster)
}

/** A string array the frontmatter holds; undefined when the field is absent, a reason when it is the wrong shape. */
const stringsOf = (
  value: unknown,
  field: string
): { ok: true; value?: ReadonlyArray<string> } | { ok: false; reason: string } => {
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
        ? 'the frontmatter block is never closed — add a closing --- line'
        : 'the file must start with a frontmatter block: add --- on the first line, then description: <what this agent does>, then ---'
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
    return refuse('the frontmatter must be a mapping of fields — add description: <what this agent does>')
  }
  const record = fields as Record<string, unknown>

  const name = file.slice(file.lastIndexOf('/') + 1, -'.md'.length)
  if (!NAME.test(name)) return refuse(`the name "${name}" is not lower-case letters, digits and hyphens`)

  const description = typeof record['description'] === 'string' ? record['description'].trim() : ''

  const model = record['model']
  if (model !== undefined && typeof model !== 'string') return refuse("the frontmatter's model is not a string")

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
      permissions: permissions === undefined ? undefined : { read: read ?? [], edit: edit ?? [], tools: tools ?? [] },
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
      invalid.push({ path: rel, reason: 'the file could not be read' })
      continue
    }
    const read = readAgent(text, rel)
    if (read.ok) agents.push(read.agent)
    else invalid.push({ path: rel, reason: read.reason })
  }
  agents.sort((a, b) => a.name.localeCompare(b.name))
  invalid.sort((a, b) => a.path.localeCompare(b.path))
  return { agents, invalid }
}

// ---------------------------------------------------------------------------
// The verbs (R3, decision 104)
// ---------------------------------------------------------------------------

/** One agent as `agents list` answers it. */
export interface RosterListAgent {
  readonly name: string
  readonly description: string
  readonly runner: AgentRunner
  readonly permissions: AgentPermissions | undefined
  readonly skills: ReadonlyArray<string>
}

/** What `agents list` answers. */
export interface RosterListResult {
  readonly agents: ReadonlyArray<RosterListAgent>
  readonly invalid: ReadonlyArray<InvalidAgentFile>
  readonly next: string
  /** A list writes nothing. */
  readonly report: ''
}

/** One refusal of `agents lint` (R2). */
export interface RosterFinding {
  readonly file: string
  readonly check: 'description' | 'glob' | 'skill'
  readonly text: string
}

/** What `agents lint` answers. */
export interface RosterLintResult {
  readonly findings: ReadonlyArray<RosterFinding>
  readonly invalid: ReadonlyArray<InvalidAgentFile>
  readonly next: string
  /** A lint writes nothing. */
  readonly report: ''
}

/** The root as the two verbs take it: `--root`, found upward, else the git top. */
const parseRootArgs = (args: ReadonlyArray<string>): { root?: string; help: boolean } | { error: string } => {
  try {
    const { values } = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: { root: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    })
    return { ...(values.root === undefined ? {} : { root: values.root }), help: values.help ?? false }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * The krudo root, the roster folder and the skills of the project, as both
 * verbs read them. A workspace that does not resolve leaves the config out:
 * the default folder and the roots as they are are still read.
 */
const readRosterRoot = async (
  cwd: string,
  rootArg: string | undefined
): Promise<{ root: string; roster?: string | undefined }> => {
  const root = codeRoot(cwd, rootArg)
  try {
    const workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root: rootArg }))
    const pkg = workspace.packages[0]
    if (pkg === undefined) return { root }
    const config = await loadKrudoConfig(pkg.path, workspace.root).catch(() => ({ absent: true as const }))
    if ('absent' in config) return { root }
    return { root, roster: config.config.designs?.roster }
  } catch {
    return { root }
  }
}

const listHelp = `krudo agents list: the agents of the roster

One row per agent file under krudo/agents (designs.roster when the config
names one): its name, what it is for, how it runs, what it may edit and
which skills it uses. A file that does not read is listed under invalid and
never hides the others.

An agent is a file, not code: krudo/agents/<name>.md, the name lower-case
letters, digits and hyphens, the frontmatter's description the one required
field. agents lint is the only gate.

No model is called. Nothing is written.

The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top; --root is a path relative to the current directory.

Usage:
  krudo agents list [--root <dir>] [--json]
  krudo agents list --help

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  The agents, empty or not
  2  Usage error

Example:
  $ krudo agents list
  The agents, krudo/agents — 2 agents:

    shipper  Ships the cart changes.
        runner model, edits src/cart/**
    pilot    Flies the releases.
        runner headless-agent, skills ship-it`

const lintHelp = `krudo agents lint: the only gate of the roster

Refuses, one finding each: a frontmatter with no description; a permission
glob that is empty or that no path can match; a skill no root resolves.
A file that does not read is reported under invalid — it is refused too.

Clean, the roster is ready for design assign to name its agents. No model
is called. Nothing is written.

The krudo root is --root, else the nearest directory upward that uses krudo,
else the git repository's top; --root is a path relative to the current directory.

Usage:
  krudo agents lint [--root <dir>] [--json]
  krudo agents lint --help

Options:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show what this command does

Exit codes:
  0  The agents list is clean
  1  Findings
  2  Usage error

Example:
  $ krudo agents lint
  The agents, krudo/agents:

    shipper.md — the frontmatter has no description — add description: <what this agent does>

  1 finding. Fix the file; agents lint is the only gate.`

const emptyList = (): RosterListResult => ({ agents: [], invalid: [], next: '', report: '' })
const emptyLint = (): RosterLintResult => ({ findings: [], invalid: [], next: '', report: '' })

const usageList = (message: string): VerbResult<RosterListResult> => ({
  exit: 2,
  result: emptyList(),
  text: '',
  diagnostics: [`krudo: ${message}`]
})

const usageLint = (message: string): VerbResult<RosterLintResult> => ({
  exit: 2,
  result: emptyLint(),
  text: '',
  diagnostics: [`krudo: ${message}`]
})

const agentLine = (a: RosterListAgent): string => {
  const parts: Array<string> = [`runner ${a.runner}`]
  if (a.permissions?.read.length) parts.push(`reads ${a.permissions.read.join(', ')}`)
  if (a.permissions?.edit.length) parts.push(`edits ${a.permissions.edit.join(', ')}`)
  if (a.skills.length > 0) parts.push(`skills ${a.skills.join(', ')}`)
  return parts.join(', ')
}

const listText = (result: RosterListResult, folder: string, rel: string): string => {
  if (result.agents.length === 0 && result.invalid.length === 0) {
    return `The agents list is empty.\n\nAdd ${rel}/<name>.md — no code, description required.`
  }

  const cols = process.stdout.columns ?? 9999
  const nameWidth = Math.max(0, ...result.agents.map((a) => a.name.length))

  const agentRows = result.agents.map((a) =>
    React.createElement(
      Box,
      { key: a.name, flexDirection: 'row', alignItems: 'flex-start' },
      React.createElement(
        Box,
        { width: 2 + nameWidth + 2, flexShrink: 0 },
        React.createElement(Text, { bold: true }, `  ${a.name.padEnd(nameWidth)}`)
      ),
      React.createElement(
        Box,
        { flexDirection: 'column', flexShrink: 1, flexGrow: 1 },
        React.createElement(Text, { wrap: 'wrap' }, a.description || '(no description)'),
        React.createElement(Text, { dimColor: true }, agentLine(a))
      )
    )
  )

  const invalidRows =
    result.invalid.length > 0
      ? [
          React.createElement(Text, { key: 'blank-inv' }, ' '),
          React.createElement(Text, { key: 'inv-header' }, 'Invalid:'),
          ...result.invalid.map((i) =>
            React.createElement(Text, { key: i.path, wrap: 'wrap' }, `  ${i.path} — ${i.reason}`)
          )
        ]
      : []

  const root = React.createElement(
    Box,
    { flexDirection: 'column' },
    React.createElement(
      Text,
      {},
      `The agents, ${folder} — ${result.agents.length} ${result.agents.length === 1 ? 'agent' : 'agents'}:`
    ),
    React.createElement(Text, {}, ' '),
    ...agentRows,
    ...invalidRows
  )

  return renderToString(root, { columns: cols })
}

const lintText = (result: RosterLintResult, folder: string, rel: string, agents: number): string => {
  if (agents === 0 && result.findings.length === 0 && result.invalid.length === 0) {
    return `The agents list is empty: nothing to lint.\n\nAdd the first: ${rel}/<name>.md — no code, description required.`
  }
  if (result.findings.length === 0 && result.invalid.length === 0) {
    return 'The agents list is clean: every agent reads.'
  }

  const cols = process.stdout.columns ?? 9999
  const count = result.findings.length + result.invalid.length

  const findingRows = result.findings.map((f, i) =>
    React.createElement(Text, { key: i, wrap: 'wrap' }, `  ${f.file} — ${f.text}`)
  )
  const invalidRows = result.invalid.map((inv, i) =>
    React.createElement(Text, { key: `inv-${i}`, wrap: 'wrap' }, `  ${inv.path} — ${inv.reason}`)
  )

  const root = React.createElement(
    Box,
    { flexDirection: 'column' },
    React.createElement(Text, {}, `The agents, ${folder}:`),
    React.createElement(Text, {}, ' '),
    ...findingRows,
    ...invalidRows,
    React.createElement(Text, {}, ' '),
    React.createElement(
      Text,
      {},
      `${count} finding${count === 1 ? '' : 's'}. Fix the file; agents lint is the only gate.`
    )
  )

  return renderToString(root, { columns: cols })
}

/** The glob check: an empty or blank glob, or one `matchesGlob` cannot take (decision 103). */
const globFinding = (field: 'read' | 'edit' | 'tools', glob: string): string | undefined => {
  if (glob.trim() === '') return `the ${field} glob "${glob}" is empty`
  try {
    matchesGlob('probe.ts', glob)
  } catch {
    return `the ${field} glob "${glob}" is not a glob a path can match`
  }
  return undefined
}

/** The checks of one agent that reads: description, globs, skills (R2). */
const findingsOf = (agent: AgentFile, skillNames: ReadonlySet<string>): ReadonlyArray<RosterFinding> => {
  const findings: Array<RosterFinding> = []
  if (agent.description === '') {
    findings.push({
      file: agent.file,
      check: 'description',
      text: 'the frontmatter has no description — add description: <what this agent does>'
    })
  }
  for (const field of ['read', 'edit', 'tools'] as const) {
    for (const glob of agent.permissions?.[field] ?? []) {
      const why = globFinding(field, glob)
      if (why !== undefined) findings.push({ file: agent.file, check: 'glob', text: why })
    }
  }
  for (const skill of agent.skills) {
    if (!skillNames.has(skill)) {
      findings.push({
        file: agent.file,
        check: 'skill',
        text: `the skill "${skill}" resolves in no root (krudo/skills, .agents/skills, .claude/skills, the built-ins, the user's)`
      })
    }
  }
  return findings
}

const makeList = (): Command & { run: Verb<RosterListResult>['run'] } => {
  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<RosterListResult>> => {
    const parsed = parseRootArgs(args)
    if ('error' in parsed) return usageList(parsed.error)
    if (parsed.help) return { exit: 0, result: emptyList(), text: listHelp, diagnostics: [] }
    if (parsed.root !== undefined && !existsSync(resolve(cwd, parsed.root))) {
      return usageList(`no directory ${parsed.root}`)
    }
    const where = await readRosterRoot(cwd, parsed.root)
    const roster = readRoster(where.root, { roster: where.roster })
    const folder = rosterFolder(where.root, where.roster)
    const rel = relativeTo(where.root, folder)
    const result: RosterListResult = {
      agents: roster.agents.map(({ name, description, runner, permissions, skills }) => ({
        name,
        description,
        runner,
        permissions,
        skills
      })),
      invalid: roster.invalid,
      next:
        roster.agents.length === 0 && roster.invalid.length === 0
          ? `Add ${rel}/<name>.md — no code is needed.`
          : 'krudo agents lint',
      report: ''
    }
    return { exit: 0, result, text: listText(result, folder, rel), diagnostics: [] }
  }
  const cmd: Command = {
    name: 'agents list',
    summary: 'The agents of the roster, read from the files',
    help: listHelp,
    main: async (args, cwd) => {
      const answer = await run(args, cwd)
      emit(answer, args.includes('--json'))
      return answer.exit
    }
  }
  return { ...cmd, run }
}

const makeLint = (): Command & { run: Verb<RosterLintResult>['run'] } => {
  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<RosterLintResult>> => {
    const parsed = parseRootArgs(args)
    if ('error' in parsed) return usageLint(parsed.error)
    if (parsed.help) return { exit: 0, result: emptyLint(), text: lintHelp, diagnostics: [] }
    if (parsed.root !== undefined && !existsSync(resolve(cwd, parsed.root))) {
      return usageLint(`no directory ${parsed.root}`)
    }
    const where = await readRosterRoot(cwd, parsed.root)
    const roster = readRoster(where.root, { roster: where.roster })
    const folder = rosterFolder(where.root, where.roster)
    const skillNames = new Set(resolveSkills({ root: where.root }).skills.map((s) => s.name))
    const findings = roster.agents.flatMap((agent) => findingsOf(agent, skillNames))
    const count = findings.length + roster.invalid.length
    const result: RosterLintResult = {
      findings,
      invalid: roster.invalid,
      next:
        count !== 0
          ? `Fix the first: ${findings[0]?.text ?? roster.invalid[0]?.reason ?? ''}`
          : roster.agents.length === 0
            ? `Add the first: ${relativeTo(where.root, folder)}/<name>.md`
            : 'The agents list is clean — design assign can name these agents.',
      report: ''
    }
    return {
      exit: count === 0 ? 0 : 1,
      result,
      text: lintText(result, folder, relativeTo(where.root, folder), roster.agents.length),
      diagnostics: []
    }
  }
  const cmd: Command = {
    name: 'agents lint',
    summary: 'The only gate of the roster: description, globs, skills',
    help: lintHelp,
    main: async (args, cwd) => {
      const answer = await run(args, cwd)
      emit(answer, args.includes('--json'))
      return answer.exit
    }
  }
  return { ...cmd, run }
}

/** The real `agents list` verb, as the daemon and the MCP door call it. */
export const rosterListVerb: Verb<RosterListResult> = {
  name: 'agents_list',
  run: async (args, cwd) => makeList().run(args, cwd)
}

/** The real `agents lint` verb, as the daemon and the MCP door call it. */
export const rosterLintVerb: Verb<RosterLintResult> = {
  name: 'agents_lint',
  run: async (args, cwd) => makeLint().run(args, cwd)
}

/** The `krudo agents list` command, on the real verb. */
export const rosterList: Command = makeList()

/** The `krudo agents lint` command, on the real verb. */
export const rosterLint: Command = makeLint()
