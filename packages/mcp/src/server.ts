import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills'
import type { Tool } from './tools.js'
import {
  claimsAnswer,
  briefAnswer,
  briefFromCodeAnswer,
  briefsAnswer,
  answerAnswer,
  agreeAnswer,
  aiCheckAnswer,
  aiSetupRulesAnswer,
  examplesAnswer,
  generateAnswer,
  healAnswer,
  reviewAnswer,
  gapsAnswer,
  doneAnswer,
  claimNextAnswer,
  needsTheUser,
  failureOf,
  type VerbAnswer
} from './answers.js'

/**
 * What the door knows about the caller when it makes a request.
 * `agreedBy` is set when the harness put the question to the user (elicitation).
 */
export interface CallContext {
  /** The channel through which the call arrived ('agent' for MCP). */
  readonly channel: 'agent'
  /** Set when the user confirmed through elicitation. */
  readonly agreedBy?: 'elicitation' | undefined
}

/**
 * One prompt the door serves beside its tools. A skill is served as a prompt
 * under its name, so a client that lists prompts shows the project's skills
 * (S10).
 */
export interface ServedPrompt {
  /** The prompt's name: the skill's name. */
  readonly name: string
  /** What it is for, as a client lists it. */
  readonly description: string
  /** The text a client is given: the skill's body. */
  readonly text: string
}

/**
 * Options for `serveMcp`. The server knows nothing about how a verb works;
 * it only knows how to call one and format its answer.
 */
export interface ServeOptions {
  /**
   * The version the handshake reports, as `krudo --version` prints it. The
   * starter gives it, so the handshake and the CLI read one source.
   */
  readonly version: string
  /** The instructions shown to the client after connect: what the server is for, and how to start. */
  readonly instructions: string
  /** The tools, in the order of the spec. */
  readonly tools: ReadonlyArray<Tool>
  /** The prompts the door serves, one per skill. Unset: it serves none and advertises no prompts. */
  readonly prompts?: ReadonlyArray<ServedPrompt> | undefined
  /**
   * Built-in skills to advertise through the SDK Skills extension (SEP-2640).
   * Each entry is a skill name, its one-line description, and its full SKILL.md
   * text. When supplied, a SkillCatalog is built from these entries and attached
   * to the server before connecting; when omitted, no skills extension is
   * registered and skills/list stays unreachable.
   *
   * Skill resolution lives in `packages/cli` — this field is populated by
   * `makeMcp`. `packages/mcp` only receives the data; it never reads skill files.
   *
   * Scope: built-in skills only (defined in `packages/cli/src/skills.ts`).
   * Project-local skills from `.agents/skills/` are excluded until
   * `nodeSkillFiles` integration is validated in a follow-up spike.
   */
  readonly skills?: ReadonlyArray<{ readonly name: string; readonly description: string; readonly text: string }>
  /**
   * Runs the verb behind a tool. The server does not run verbs itself —
   * it passes each call to this function and formats the answer.
   *
   * @param name   The tool name (e.g. `krudo_claims`).
   * @param args   The arguments the tool's `toArgs` spelled.
   * @param cwd    The working directory for the call.
   * @param context What the door knows about its caller.
   */
  readonly call: (name: string, args: ReadonlyArray<string>, cwd: string, context: CallContext) => Promise<VerbAnswer>
}

/**
 * The answer for one tool. A vocabulary tool carries its own `answer`;
 * a legacy tool is answered by the switch below, which knows its name.
 */
const answerFor = (tool: Tool, verbAnswer: VerbAnswer): unknown =>
  tool.answer !== undefined ? tool.answer(verbAnswer) : legacyAnswerFor(tool.name, verbAnswer)

/** Maps a legacy tool name to its answer function. */
const legacyAnswerFor = (name: string, verbAnswer: VerbAnswer): unknown => {
  switch (name) {
    case 'krudo_claim_next':
      return claimNextAnswer(verbAnswer)
    case 'krudo_claims':
      return claimsAnswer(verbAnswer)
    case 'krudo_brief':
      return briefAnswer(verbAnswer)
    case 'krudo_brief_from_code':
      return briefFromCodeAnswer(verbAnswer)
    case 'krudo_briefs':
      return briefsAnswer(verbAnswer)
    case 'krudo_answer':
      return answerAnswer(verbAnswer)
    case 'krudo_agree':
      return agreeAnswer(verbAnswer)
    case 'krudo_ai_check':
      return aiCheckAnswer(verbAnswer)
    case 'krudo_ai_setup_rules':
      return aiSetupRulesAnswer(verbAnswer)
    case 'krudo_examples':
      return examplesAnswer(verbAnswer)
    case 'krudo_generate':
      return generateAnswer(verbAnswer)
    case 'krudo_heal':
      return healAnswer(verbAnswer)
    case 'krudo_review':
      return reviewAnswer(verbAnswer)
    case 'krudo_gaps':
      return gapsAnswer(verbAnswer)
    case 'krudo_done':
      return doneAnswer(verbAnswer)
    default:
      return { error: true, message: `Unknown tool: ${name}`, next: 'krudo --help' }
  }
}

/** JSON Schema for the confirmation of a user-gated tool, for the elicitInput call. */
const confirmJsonSchema = {
  type: 'object' as const,
  properties: {
    confirmed: { type: 'boolean' as const, title: 'Confirmed', description: 'Yes to agree, No to cancel.' }
  },
  required: ['confirmed']
}

/** The command a gated tool stands for: what the user is told to type in a terminal when the door cannot ask them (P3). */
const commandOf = (tool: Tool, args: ReadonlyArray<string>): string =>
  (tool.noun === undefined || tool.verb === undefined
    ? `krudo brief agree ${args.join(' ')}`
    : `krudo ${tool.noun} ${tool.verb} ${args.join(' ')}`
  ).trimEnd()

/** The answer of a tool that needs the user: an error the agent surfaces, never works around. */
const needsTheUserResponse = (command: string) => {
  const structured = needsTheUser(command)
  return { isError: true as const, content: [{ type: 'text' as const, text: JSON.stringify(structured) }] }
}
/**
 * Serves the krudo tools, a prompt per skill when any are given, and the
 * built-in skills through the SDK Skills extension, over stdio.
 *
 * Returns a promise that resolves when stdin closes (the server is done).
 * stdout is the protocol channel; log with console.error or not at all.
 */
export const serveMcp = async (options: ServeOptions): Promise<void> => {
  const { version, instructions, tools, skills, call } = options
  // The prompts are fixed when the client connects, as the tools are: a
  // skill added while a session is open is served to the next session.
  const prompts = options.prompts ?? []
  const cwd = process.cwd()
  const agentContext: CallContext = { channel: 'agent' }

  // The Skills extension (SEP-2640) catalog is async to build, so it is ready
  // before the transport connects; attach() below only works on a fresh server.
  // Skills resolve to '<name>/SKILL.md' in memory — the text carries the
  // frontmatter the catalog parses.
  const catalog =
    skills && skills.length > 0
      ? await SkillCatalog.load(
          memorySkillFiles(Object.fromEntries(skills.map((skill) => [`${skill.name}/SKILL.md`, skill.text])))
        )
      : undefined

  return new Promise<void>((resolve) => {
    serveStdio(() => {
      const server = new McpServer(
        { name: 'krudo', version },
        {
          capabilities: { tools: {}, ...(prompts.length > 0 ? { prompts: {} } : {}) },
          instructions
        }
      )

      for (const prompt of prompts) {
        server.registerPrompt(prompt.name, { description: prompt.description }, () => ({
          description: prompt.description,
          messages: [{ role: 'user', content: { type: 'text', text: prompt.text } }]
        }))
      }
      // attach() declares the skills capability and registers the skills
      // methods; it must run before serveStdio connects the transport.
      catalog?.attach(server)

      for (const tool of tools) {
        server.registerTool(
          tool.name,
          {
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            annotations: tool.annotations
          },
          async (args: Record<string, unknown>, ctx) => {
            // Any tool marked userGate puts its question to the user before the verb
            // runs as the user's word (P3). Before the question, the verb is called
            // once as an agent, to look the record up. With elicitation, the user's
            // word travels with the call; declined, cancelled or unsupported, the
            // answer is needsTheUser and the verb never runs as the user.
            const verbArgs = tool.toArgs(args)
            if (tool.userGate === true && tool.userQuestion !== undefined) {
              const command = commandOf(tool, verbArgs)
              try {
                // The record is looked up before the user is asked. Called as an agent, a verb whose
                // gate comes after its record checks answers a usage error for a call that cannot be
                // made (an id that is not there; R9, decision 113), and that is returned without a
                // question. Anything else goes on to the user: the verb stopped at its gate, keeps its
                // gate first, or failed in some other way.
                const lookup = await call(tool.name, verbArgs, cwd, { channel: 'agent' })
                const usageError = lookup.exit === 2 ? failureOf(lookup, commandOf(tool, [])) : undefined
                if (usageError !== undefined) {
                  return {
                    isError: true as const,
                    content: [{ type: 'text' as const, text: JSON.stringify(usageError) }]
                  }
                }
                const result = await ctx.mcpReq.elicitInput({
                  message: tool.userQuestion(args),
                  requestedSchema: confirmJsonSchema
                })
                const accepted =
                  result.action === 'accept' &&
                  (result.content as { confirmed?: boolean } | undefined)?.confirmed === true
                if (!accepted) return needsTheUserResponse(command)
                const context: CallContext = { channel: 'agent', agreedBy: 'elicitation' }
                const structured = answerFor(tool, await call(tool.name, verbArgs, cwd, context))
                if (typeof structured === 'object' && structured !== null && 'error' in structured) {
                  return {
                    isError: true as const,
                    content: [{ type: 'text' as const, text: JSON.stringify(structured) }]
                  }
                }
                return {
                  structuredContent: structured,
                  content: [{ type: 'text' as const, text: JSON.stringify(structured) }]
                }
              } catch {
                return needsTheUserResponse(command)
              }
            }

            try {
              const verbArgs = tool.toArgs(args)
              const verbAnswer = await call(tool.name, verbArgs, cwd, agentContext)
              const structured = answerFor(tool, verbAnswer)
              // If the answer is a ToolError, return it as an isError response.
              // Don't use structuredContent for errors as it fails outputSchema validation.
              if (typeof structured === 'object' && structured !== null && 'error' in structured) {
                const json = JSON.stringify(structured)
                return {
                  isError: true,
                  content: [{ type: 'text' as const, text: json }]
                }
              }
              const json = JSON.stringify(structured)
              return {
                structuredContent: structured,
                content: [{ type: 'text' as const, text: json }]
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              const structured = { error: true, message, next: 'krudo --help' }
              return {
                isError: true,
                content: [{ type: 'text' as const, text: JSON.stringify(structured) }]
              }
            }
          }
        )
      }

      return server
    })

    // The StdioServerTransport watches stdin; we also watch it here to know
    // when the server is done so callers can await serveMcp.
    process.stdin.once('close', resolve)
    process.stdin.once('end', resolve)
  })
}
