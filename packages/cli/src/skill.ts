import { parseArgs } from 'node:util'
import React from 'react'
import { Box, renderToString, Text } from 'ink'
import { type Command, err, messageOf, runEffect, UsageError } from './command.js'
import {
  resolveSkills,
  skillBindings,
  skillsHomeTooHigh,
  type InvalidSkillFile,
  type SkillBinding,
  type SkillFile,
  type SkillFinding,
  type SkillIndex,
  type SkillSource,
  type SkillsHomeTooHigh
} from './skillfiles.js'
import { loadKrudoConfig } from './krudoconfig.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One copy of a skill: which root it is in, and its file when it has one (a built-in does not). */
export interface SkillCopy {
  readonly source: SkillSource
  readonly path?: string | undefined
}

/** One skill as `skill list` names it: the copy that resolves, and every copy. */
export interface ListedSkill {
  readonly name: string
  readonly description: string
  /** The root of the copy that resolves. */
  readonly source: SkillSource
  /** The file of the copy that resolves. A built-in has none. */
  readonly path?: string | undefined
  /** Every copy, the one that resolves first. */
  readonly copies: ReadonlyArray<SkillCopy>
}

/** The result of `krudo skill list`, identical on every door (P1). */
export interface SkillListResult {
  /** Every skill, by name. */
  readonly skills: ReadonlyArray<ListedSkill>
  /** Every file that is not a skill krudo can read (S3). */
  readonly invalid: ReadonlyArray<InvalidSkillFile>
  readonly next: string
  /** The verb writes nothing, so there is no report. */
  readonly report: ''
}

/** The result of `krudo skill show <name>`, identical on every door (P1). */
export interface SkillShowResult {
  readonly name: string
  readonly description: string
  /** The root of the copy that resolves. */
  readonly source: SkillSource
  /** The file of the copy that resolves. A built-in has none. */
  readonly path?: string | undefined
  /** The body of the skill: the file with its frontmatter stripped. */
  readonly text: string
  /** Every copy, the one that resolves first. */
  readonly copies: ReadonlyArray<SkillCopy>
  readonly next: string
  readonly report: ''
}

/** The result of `krudo skill lint`, identical on every door (P1). */
export interface SkillLintResult {
  /** How many skills resolve. A file that is not a skill is not among them. */
  readonly skills: number
  /** Every file that is not a skill, every bad `skills` field, and every binding that names no skill. */
  readonly findings: ReadonlyArray<SkillFinding>
  /** Every binding that resolves, and where its skill comes from. */
  readonly bindings: ReadonlyArray<SkillBinding>
  readonly next: string
  readonly report: ''
}

const copyOf = (file: SkillFile): SkillCopy => ({ source: file.source, path: file.path })

/** A `KRUDO_SKILLS_HOME` that names the folder above the skills: said on stderr, as the other diagnostics are. */
const tooHighNote = (tooHigh: SkillsHomeTooHigh): string =>
  `krudo: KRUDO_SKILLS_HOME names the folder that holds the skills themselves; ${tooHigh.home} holds none, and ${tooHigh.skills} holds ${plurality(tooHigh.held, 'skill')}. Set KRUDO_SKILLS_HOME to ${tooHigh.skills}.`

/** The diagnostics of a read: a user root that was moved one folder too high. */
const readDiagnostics = (): ReadonlyArray<string> => {
  const tooHigh = skillsHomeTooHigh()
  return tooHigh === undefined ? [] : [tooHighNote(tooHigh)]
}

const plurality = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

// ---------------------------------------------------------------------------
// The krudo root
// ---------------------------------------------------------------------------

/** The krudo root of a call: `--root`, else found upward. A usage error when there is none. */
const rootOf = async (cwd: string, root: string | undefined): Promise<string | UsageError> => {
  try {
    const workspace = await runEffect(resolveWorkspace({ start: cwd, root }))
    return workspace.packages[0]?.path ?? workspace.root
  } catch (error) {
    return new UsageError({ message: messageOf(error) })
  }
}

// ---------------------------------------------------------------------------
// list (S2, S9)
// ---------------------------------------------------------------------------

const listNext = 'krudo skill show <name> reads one in full.'

const emptyList: SkillListResult = { skills: [], invalid: [], next: listNext, report: '' }

const listResult = (index: SkillIndex): SkillListResult => ({
  skills: index.skills.map((resolved) => ({
    name: resolved.name,
    description: resolved.skill.description,
    source: resolved.skill.source,
    path: resolved.skill.path,
    copies: resolved.copies.map(copyOf)
  })),
  invalid: [...index.invalid],
  next: listNext,
  report: ''
})

/**
 * The text of `krudo skill list`: each skill with its source and file, its
 * description, and the copies it shadows. Description lines wrap within their
 * column so continuation lines never land at column 0.
 */
export const listText = (result: SkillListResult): string => {
  const nameWidth = Math.max(0, ...result.skills.map((skill) => skill.name.length))
  const pillWidth = Math.max(0, ...result.skills.map((skill) => `[${skill.source}]`.length))

  const skillRows = result.skills.map((skill) => {
    const pill = `[${skill.source}]`.padEnd(pillWidth)
    // A description of several lines reads as one; path appended at the end.
    const description = skill.description.replace(/\s+/g, ' ').trim()
    const descWithPath = skill.path === undefined ? description : `${description}  (${skill.path})`
    const shadows = skill.copies
      .slice(1)
      .map((copy, i) => React.createElement(Text, { key: i, wrap: 'wrap' }, `also ${copy.path ?? copy.source}`))

    return React.createElement(
      Box,
      { key: skill.name, flexDirection: 'row', alignItems: 'flex-start' },
      // Name column: fixed width, never shrinks.
      React.createElement(
        Box,
        { width: 2 + nameWidth + 2, flexShrink: 0 },
        React.createElement(Text, {}, `  ${skill.name.padEnd(nameWidth)}`)
      ),
      // Pill column: fixed width, never shrinks.
      React.createElement(Box, { width: pillWidth + 2, flexShrink: 0 }, React.createElement(Text, {}, pill)),
      // Description column: wraps within the remaining terminal width.
      React.createElement(
        Box,
        { flexDirection: 'column', flexShrink: 1, flexGrow: 1 },
        React.createElement(Text, { wrap: 'wrap' }, descWithPath),
        ...shadows
      )
    )
  })

  const invalidNodes: Array<React.ReactNode> =
    result.invalid.length > 0
      ? [
          React.createElement(Text, { key: 'blank-invalid' }, ' '),
          React.createElement(
            Text,
            { key: 'invalid' },
            `${plurality(result.invalid.length, 'file')} ${result.invalid.length === 1 ? 'is' : 'are'} not a skill krudo can read; krudo skill lint says why.`
          )
        ]
      : []

  const root = React.createElement(
    Box,
    { flexDirection: 'column' },
    React.createElement(Text, { key: 'header' }, `${plurality(result.skills.length, 'skill')}:`),
    React.createElement(Text, { key: 'blank' }, ' '),
    ...skillRows,
    ...invalidNodes,
    React.createElement(Text, { key: 'blank-next' }, ' '),
    React.createElement(Text, { key: 'next' }, `next: ${result.next}`)
  )

  // Use the terminal width when available; fall back to a large value so that
  // non-TTY contexts (pipes, tests) receive unwrapped lines.
  return renderToString(root, { columns: process.stdout.columns ?? 9999 })
}

// ---------------------------------------------------------------------------
// show (S9)
// ---------------------------------------------------------------------------

/** A skill name, as the Agent Skills standard writes it. */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

const showNext = 'krudo skill list names every skill.'

const emptyShow: SkillShowResult = {
  name: '',
  description: '',
  source: 'built-in',
  text: '',
  copies: [],
  next: showNext,
  report: ''
}

// ---------------------------------------------------------------------------
// lint (S3, S5, S9)
// ---------------------------------------------------------------------------

/** The file a binding is written in. */
const configFile = 'krudo.config.ts'

const emptyLint: SkillLintResult = { skills: 0, findings: [], bindings: [], next: '', report: '' }

/**
 * Checks the bindings of a `krudo.config.ts` against the resolved skills. A
 * config that cannot be loaded is one finding at the file: the check could
 * not run, which is never a pass.
 */
const bindingsOf = async (root: string, index: SkillIndex): Promise<Pick<SkillLintResult, 'findings' | 'bindings'>> => {
  try {
    const config = await loadKrudoConfig(root, root)
    if (!('config' in config)) return { findings: [], bindings: [] }
    const checked = skillBindings(config.config.skills, index)
    return { findings: [...checked.findings], bindings: checked.bindings }
  } catch (error) {
    return {
      findings: [
        { kind: 'config', path: configFile, reason: `${configFile} could not be loaded: ${messageOf(error)}` }
      ],
      bindings: []
    }
  }
}

/** The text of `krudo skill lint`: each finding by its file with its reason, or the bindings that resolve. */
export const lintText = (result: SkillLintResult): string => {
  const lines: Array<string> = []
  if (result.findings.length > 0) {
    lines.push(`${plurality(result.findings.length, 'finding')}:`, '')
    for (const finding of result.findings) lines.push(`  ${finding.path}`, `    ${finding.reason}`)
  } else {
    const bindings = result.bindings.length === 0 ? 'no bindings' : plurality(result.bindings.length, 'binding')
    lines.push(`Every skill file reads and every binding resolves: ${plurality(result.skills, 'skill')}, ${bindings}.`)
    if (result.bindings.length > 0) {
      const slotWidth = Math.max(...result.bindings.map((binding) => binding.slot.length)) + 2
      const skillWidth = Math.max(...result.bindings.map((binding) => binding.skill.length)) + 2
      lines.push('')
      for (const binding of result.bindings) {
        const where = binding.path === undefined ? '' : `  ${binding.path}`
        lines.push(
          `  ${binding.slot.padEnd(slotWidth)}${binding.skill.padEnd(skillWidth)}${binding.source.padEnd(6)}${where}`
        )
      }
    }
  }
  lines.push('', `next: ${result.next}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Arguments and help
// ---------------------------------------------------------------------------

/** What the arguments of a skill verb say. */
interface Parsed {
  readonly root: string | undefined
  readonly names: ReadonlyArray<string>
  readonly help: boolean
}

/** Parses the arguments of a skill verb. Throws `UsageError` on a bad flag. */
const parse = (args: ReadonlyArray<string>): Parsed => {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { root: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    })
    return { root: values.root, names: positionals, help: values.help ?? false }
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
}

const roots = `A skill is a folder with a SKILL.md whose frontmatter names it and says what
it is for. krudo reads four roots, and a name in several resolves to the
first: krudo/skills (the repository, for krudo; it overrides a built-in),
.agents/skills and .claude/skills (the host repository; read only), the
built-ins krudo ships, then ~/.config/krudo/skills (yours; KRUDO_SKILLS_HOME
names another folder for it: the one that holds the skill folders).`

const options = `Options:
  --root <dir>   The krudo root, as a path relative to the current directory.
                 Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show what this command does`

const listHelp = `krudo skill list: every skill this project has, and where each resolves

${roots}

Every skill is listed with the copy that resolves, its description, and the
copies it shadows. Read one in full with krudo skill show <name>. A file that
is not a skill is counted at the end; krudo skill lint says why. No model is
called.

Usage:
  krudo skill list [--root <dir>] [--json]
  krudo skill list --help

${options}
                 --json gives { skills: [{ name, description, source, path, copies }],
                 invalid: [{ path, reason }], next, report }

Exit codes: 0 always.

Example:
  $ krudo skill list
  2 skills:

    code-review  [agents]  .agents/skills/code-review/SKILL.md
                 Review the changes since a fixed point along two axes.
    krudo-done   [built-in]
                 Use before stopping any piece of work. Run \`krudo done\` and stop only when it passes.
                 also .agents/skills/krudo-done/SKILL.md`

const showHelp = `krudo skill show: read one skill

Prints the body of the skill, with its frontmatter stripped. A name in
several roots resolves to the first; --json also names every copy. No model
is called.

${roots}

Usage:
  krudo skill show <name> [--root <dir>] [--json]
  krudo skill show --help

Arguments:
  name   The skill's name: the name in its frontmatter, the same as its folder.

${options}
                 --json gives { name, description, source, path, text, copies, next, report }

Exit codes:
  0  The skill was found
  2  Usage error, including a name that resolves to no skill

Example:
  $ krudo skill show krudo-done
  Before acting, read \`krudo/AGENTS.md\` in this repository.
  ...`

const lintHelp = `krudo skill lint: check the skill files and the bindings

Every SKILL.md under the four roots is checked against the Agent Skills
format: it opens with a frontmatter block, the block is valid YAML, and it
names the skill (lower-case letters, digits and hyphens, the same as its
folder) and describes it. Every skills.<slot> in krudo.config.ts is checked
against the skills that resolve. Each finding names the file to fix and says
why. A file that is not a skill never hides another skill. No model is
called, and nothing is written.

${roots}

Usage:
  krudo skill lint [--root <dir>] [--json]
  krudo skill lint --help

${options}
                 --json gives { skills, findings: [{ kind, path, slot?, skill?, reason }],
                 bindings: [{ slot, skill, source, path? }], next, report }

Slots: review, design, planner, summarize, explain. A bound skill's body is
appended to the instructions of the role that answers the slot.

Exit codes:
  0  Every file reads and every binding resolves
  1  Findings
  2  Usage error`

const usage = <R>(result: R, message: string): VerbResult<R> => ({
  exit: 2,
  result,
  text: '',
  diagnostics: [`krudo: ${message}`]
})

/** The arguments parsed, or the usage answer when they do not parse. */
const parsedOr = <R>(args: ReadonlyArray<string>, empty: R): Parsed | VerbResult<R> => {
  try {
    return parse(args)
  } catch (error) {
    return usage(empty, messageOf(error))
  }
}

// ---------------------------------------------------------------------------
// The verbs — the daemon and the MCP door call them directly; they print nothing (P4)
// ---------------------------------------------------------------------------

/** `krudo skill list` (S2, S9). */
export const skillListVerb: Verb<SkillListResult> = {
  name: 'skill_list',
  run: async (args, cwd) => {
    const parsed = parsedOr(args, emptyList)
    if ('exit' in parsed) return parsed
    if (parsed.help) return { exit: 0, result: emptyList, text: listHelp, diagnostics: [] }
    if (parsed.names.length > 0) return usage(emptyList, 'skill list takes no argument')
    const root = await rootOf(cwd, parsed.root)
    if (root instanceof UsageError) return usage(emptyList, root.message)
    const result = listResult(resolveSkills({ root }))
    return { exit: 0, result, text: listText(result), diagnostics: readDiagnostics() }
  }
}

/** `krudo skill show <name>` (S9). */
export const skillShowVerb: Verb<SkillShowResult> = {
  name: 'skill_show',
  run: async (args, cwd) => {
    const parsed = parsedOr(args, emptyShow)
    if ('exit' in parsed) return parsed
    if (parsed.help) return { exit: 0, result: emptyShow, text: showHelp, diagnostics: [] }
    if (parsed.names.length !== 1) return usage(emptyShow, 'skill show takes one name')
    const name = parsed.names[0]!
    if (!NAME.test(name)) return usage(emptyShow, `not a skill name: "${name}"`)
    const root = await rootOf(cwd, parsed.root)
    if (root instanceof UsageError) return usage(emptyShow, root.message)
    const found = resolveSkills({ root }).skills.find((skill) => skill.name === name)
    if (found === undefined) {
      const notFound = usage<SkillShowResult>(emptyShow, `no skill named "${name}"; krudo skill list names the skills`)
      return { ...notFound, diagnostics: [...notFound.diagnostics, ...readDiagnostics()] }
    }
    const result: SkillShowResult = {
      name,
      description: found.skill.description,
      source: found.skill.source,
      path: found.skill.path,
      text: found.skill.body,
      copies: found.copies.map(copyOf),
      next: showNext,
      report: ''
    }
    return { exit: 0, result, text: found.skill.body, diagnostics: [] }
  }
}

/** `krudo skill lint` (S3, S5, S9). */
export const skillLintVerb: Verb<SkillLintResult> = {
  name: 'skill_lint',
  run: async (args, cwd) => {
    const parsed = parsedOr(args, emptyLint)
    if ('exit' in parsed) return parsed
    if (parsed.help) return { exit: 0, result: emptyLint, text: lintHelp, diagnostics: [] }
    if (parsed.names.length > 0) return usage(emptyLint, 'skill lint takes no argument')
    const root = await rootOf(cwd, parsed.root)
    if (root instanceof UsageError) return usage(emptyLint, root.message)
    const index = resolveSkills({ root })
    const findings: Array<SkillFinding> = index.invalid.map((file) => ({
      kind: 'file',
      path: file.path,
      reason: file.reason
    }))
    const { findings: bindingFindings, bindings } = await bindingsOf(root, index)
    findings.push(...bindingFindings)
    // A user root read as empty is a check that could not run: never a pass.
    const tooHigh = skillsHomeTooHigh()
    if (tooHigh !== undefined) {
      findings.push({
        kind: 'config',
        path: tooHigh.skills,
        reason: `KRUDO_SKILLS_HOME names the folder that holds the skills themselves; ${tooHigh.home} holds none, and this folder holds ${plurality(tooHigh.held, 'skill')}. Set KRUDO_SKILLS_HOME to it.`
      })
    }
    const result: SkillLintResult = {
      skills: index.skills.length,
      findings,
      bindings,
      next:
        findings.length > 0
          ? `Fix the ${plurality(findings.length, 'finding')}, then run krudo skill lint again.`
          : 'Run krudo skill lint again after adding a skill or changing a binding.',
      report: ''
    }
    return { exit: findings.length > 0 ? 1 : 0, result, text: lintText(result), diagnostics: [] }
  }
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

/** A command over a skill verb: prints what the verb gives, and the help too on a usage error. */
const commandOf = <R>(name: string, summary: string, help: string, verb: Verb<R>): Command => ({
  name,
  summary,
  help,
  main: async (args, cwd) => {
    try {
      return emit(await verb.run(args, cwd), args.includes('--json'))
    } catch (error) {
      if (error instanceof UsageError) {
        err(`krudo: ${error.message}\n\n${help}`)
        return 2
      }
      err(`krudo: ${messageOf(error)}`)
      return 1
    }
  }
})

/** The `krudo skill list` command. */
export const skillList: Command = commandOf(
  'skill list',
  'List every skill with the copy that resolves and every other copy',
  listHelp,
  skillListVerb
)

/** The `krudo skill show` command. */
export const skillShow: Command = commandOf(
  'skill show',
  'Read one skill: its body, with the frontmatter stripped',
  showHelp,
  skillShowVerb
)

/** The `krudo skill lint` command. */
export const skillLint: Command = commandOf(
  'skill lint',
  'Check every skill file and every skills.<slot> binding; a bad file never hides another skill',
  lintHelp,
  skillLintVerb
)
