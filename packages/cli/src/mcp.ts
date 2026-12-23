import { type Command, out, UsageError } from './command.js'
import { renderRules, builderRules } from '@krudo/agents'
import { serveMcp, tools, type VerbAnswer } from '@krudo/mcp'
import { skills } from './skills.js'
import type { VerbContext } from './verb.js'

/** The function signature that runVerbByName exports from index.ts. */
export type RunVerbByName = (
  name: string,
  args: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
) => Promise<VerbAnswer>

/**
 * Creates the `krudo mcp` command with injected routing.
 *
 * The factory pattern avoids a circular dependency between mcp.ts and index.ts.
 * index.ts passes runVerbByName in; that is the same routing the CLI uses.
 */
export const makeMcp = (runVerbByName: RunVerbByName): Command => ({
  name: 'mcp',
  summary: 'Start the MCP server over stdio, for a harness to call the same verbs the CLI runs',

  help: `krudo daemon mcp: serve twelve krudo tools over stdio for a harness

For a harness (such as Claude Code) to start, over stdio, in the project
folder. krudo finds the krudo root from that folder, as every krudo command
does from its working directory; a package path is relative to the current
directory.

The server reaches the daemon through the same routing as the CLI. Nothing
listens on a port.

Usage:
  krudo daemon mcp

Options:
  -h, --help   Show this help

The instructions the harness receives open with two lines on what krudo is
and where to start, then the five rules for builders:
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

    // Two lines on what krudo is and where to start, then the five rules, one
    // line each. The rules assume the builder already knows what krudo is,
    // and a host lists tools by name alone.
    const instructions = [
      'krudo is how this project tests: the user agrees the requirements, krudo writes the claims, and krudo_done says when they hold.',
      'Start every piece of work with krudo_brief before writing any code, and wait for the user to agree the requirements and the tests.',
      renderRules(builderRules)
    ].join('\n')

    // Await the server — it resolves when stdin closes.
    await serveMcp({
      instructions,
      tools,
      // Skill content is defined in skills.ts; packages/mcp receives data only.
      // Scope decision: built-in skills only. Project-local (.agents/skills/)
      // skills are excluded — they vary per repository and require nodeSkillFiles
      // validation. Revisit when the extension stabilises further.
      skills,
      call: async (name, verbArgs, verbCwd, context) => {
        // Map the tool name to the verb name (strip the krudo_ prefix).
        const verbName = name.replace(/^krudo_/, '')
        return runVerbByName(verbName, verbArgs, verbCwd, context)
      }
    })

    return 0
  }
})
