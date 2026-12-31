import { createRequire } from 'node:module'
import { err, messageOf, runEffect, type Command, out, UsageError } from './command.js'
import { renderRules, builderRules } from '@krudo/agents'
import { serveMcp, tools, type ServedPrompt, type VerbAnswer } from '@krudo/mcp'
import { resolveSkills, skillsHomeTooHigh } from './skillfiles.js'
import { skills } from './skills.js'
import type { VerbContext } from './verb.js'
import { resolveWorkspace } from './workspace.js'

/** The function signature that runVerbByName exports from index.ts. */
export type RunVerbByName = (
  name: string,
  args: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
) => Promise<VerbAnswer>

/** The version of this package, as `krudo --version` prints it: the handshake reports the same one. */
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

/**
 * Creates the `krudo mcp` command with injected routing.
 *
 * The factory pattern avoids a circular dependency between mcp.ts and index.ts.
 * index.ts passes runVerbByName in; that is the same routing the CLI uses.
 */
export const makeMcp = (runVerbByName: RunVerbByName): Command => ({
  name: 'mcp',
  summary: 'Start the MCP server over stdio, for a harness to call the same verbs the CLI runs',

  help: `krudo daemon mcp: serve the krudo tools over stdio for a harness

For a harness (such as Claude Code) to start, over stdio, in the project
folder. krudo finds the krudo root from that folder, as every krudo command
does from its working directory; a package path is relative to the current
directory.

The server reaches the daemon through the same routing as the CLI. Nothing
listens on a port.

One prompt per skill (S10): the server lists the skills that resolve where
it starts, and prompts/get with a skill's name returns its body, the same
text krudo skill show prints. A skill added later is served to the next
session.

Usage:
  krudo daemon mcp

Options:
  -h, --help   Show this help

The instructions the harness receives open with two lines on what krudo is
and where to start, then two on the questions krudo answers about code and
about what was decided before, then the five rules for builders:
  1. Goalposts first
  2. Relay, never answer
  3. Never edit a claim
  4. Stay on course
  5. Done is evidence

krudo setup init writes the MCP entry into the config of each agent host the
project already uses: .mcp.json for Claude Code, opencode.json for opencode,
.pi/mcp.json for Pi, .cursor/mcp.json for Cursor, .gemini/settings.json for
Gemini CLI.

Exit codes: the process stays running until stdin closes. Exit 0 on clean
  shutdown, 1 on an unexpected error.

Example:
  $ krudo daemon mcp
  (server runs until stdin closes)`,

  main: async (args, _cwd) => {
    if (args.includes('--help') || args.includes('-h')) {
      out(makeMcp(runVerbByName).help)
      return 0
    }
    if (args.length > 0 && !args.every((a) => a.startsWith('-'))) {
      throw new UsageError({ message: 'krudo daemon mcp takes no positional arguments' })
    }

    // Two lines on what krudo is and where to start, two on the questions it
    // answers, then the five rules, one line each. The rules assume the
    // builder already knows what krudo is, and a host lists tools by name
    // alone.
    const instructions = [
      'krudo is how this project tests: the user agrees the requirements, krudo writes the claims, and krudo_done says when they hold.',
      'Start every piece of work with krudo_brief before writing any code, even when the work looks already done — the brief\'s Verifier flags requirements existing claims already cover. Wait for the user to agree the requirements and the tests. The goalposts come from krudo, not from your own reading: krudo_claim_next says what is left, krudo_claim_brief what one claim demands, and krudo_done what is proven.',
      'For a question about code, ask krudo first: krudo_evidence_callers says who calls a symbol, krudo_evidence_implementations what implements an interface, krudo_evidence_search where the symbols are, and krudo_evidence_imports what a file imports and where each import resolves.',
      'The callers and the implementations krudo names are the evidence the gates of a design and of a change hold the work to. For what was decided before, and why, ask krudo_recall_search.',
      renderRules(builderRules)
    ].join('\n')

    // Await the server — it resolves when stdin closes.
    await serveMcp({
      version,
      instructions,
      tools,
      prompts: await skillPrompts(),
      // Skill content is defined in skills.ts; packages/mcp receives data only.
      // Scope decision: built-in skills only. Project-local (.agents/skills/)
      // skills are excluded — they vary per repository and require nodeSkillFiles
      // validation. Revisit when the extension stabilises further.
      skills,
      call: async (name, verbArgs, verbCwd, context) => {
        // Map the tool name to the name the registry knows (strip the krudo_ prefix); a
        // vocabulary name the registry holds under another name is translated on the way.
        const verbName = name.replace(/^krudo_/, '')
        return runVerbByName(verbName, verbArgs, verbCwd, context)
      }
    })

    return 0
  }
})

/**
 * The skills that resolve where the server starts, one prompt each (S10).
 * The root is the one the tools work on, found from the same directory. Where
 * krudo finds no root the tools still serve and only the prompts are left
 * out; a line on stderr says so, since a harness that lists no prompts
 * should know it was krudo that found nothing, not the harness.
 */
const skillPrompts = async (): Promise<ReadonlyArray<ServedPrompt>> => {
  try {
    const workspace = await runEffect(resolveWorkspace({ start: process.cwd() }))
    const root = workspace.packages[0]?.path ?? workspace.root
    const tooHigh = skillsHomeTooHigh()
    if (tooHigh !== undefined) {
      err(
        `krudo daemon mcp: no skills from ${tooHigh.home}: KRUDO_SKILLS_HOME names the folder that holds the skills themselves; set it to ${tooHigh.skills}`
      )
    }
    return resolveSkills({ root }).skills.map(({ skill }) => ({
      name: skill.name,
      description: skill.description,
      text: skill.body
    }))
  } catch (error) {
    err(`krudo daemon mcp: no prompts: ${messageOf(error)}`)
    return []
  }
}
