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
 * Options for `serveMcp`. The server knows nothing about how a verb works;
 * it only knows how to call one and format its answer.
 */
export interface ServeOptions {
  /** The instructions shown to the client after connect: what the server is for, and how to start. */
  readonly instructions: string
  /** The tools, in the order of the spec. */
  readonly tools: ReadonlyArray<Tool>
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

/** Maps a tool name to its answer function. */
const answerFor = (name: string, verbAnswer: VerbAnswer): unknown => {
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

/** JSON Schema for the agree confirmation, for the elicitInput call. */
const confirmJsonSchema = {
  type: 'object' as const,
  properties: {
    confirmed: { type: 'boolean' as const, title: 'Confirmed', description: 'Yes to agree, No to cancel.' }
  },
  required: ['confirmed']
}

/** Builds the agree elicitation question from the args. A batch names the closed and passed-over numbers, so one question covers the whole decision. */
const agreeQuestion = (args: Record<string, unknown>): string => {
  const brief = typeof args['brief'] === 'string' ? args['brief'] : 'this brief'
  const what = typeof args['what'] === 'string' ? args['what'] : 'the requirements'
  const pass = typeof args['pass'] === 'string' && args['pass'] !== '' ? ` and pass ${args['pass']} over` : ''
  return `Do you, the user, agree ${what}${pass} of brief ${brief}? Only the user agrees.`
}
/**
 * Serves the krudo tools over stdio.
 *
 * Returns a promise that resolves when stdin closes (the server is done).
 * stdout is the protocol channel; log with console.error or not at all.
 */
export const serveMcp = async (options: ServeOptions): Promise<void> => {
  const { instructions, tools, skills, call } = options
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
        { name: 'krudo', version: '0.0.0' },
        {
          capabilities: { tools: {} },
          instructions
        }
      )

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
            // krudo_agree requires the user to confirm before the verb runs.
            // We use elicitation (ctx.mcpReq.elicitInput) on the 2025 era.
            // If that is not available, we fall back to needsTheUser.
            if (tool.name === 'krudo_agree') {
              const verbArgs = tool.toArgs(args)
              const command = `krudo agree ${verbArgs.join(' ')}`
              try {
                const result = await ctx.mcpReq.elicitInput({
                  message: agreeQuestion(args),
                  requestedSchema: confirmJsonSchema
                })
                // `result.action` is 'accept' | 'decline' | 'cancel'
                const accepted =
                  result.action === 'accept' && (result.content as { confirmed?: boolean })?.confirmed === true
                if (!accepted) {
                  // User declined or cancelled — return needsTheUser as an error response.
                  const structured = needsTheUser(command)
                  return {
                    isError: true,
                    content: [{ type: 'text' as const, text: JSON.stringify(structured) }]
                  }
                }
                // User confirmed through elicitation.
                const context: CallContext = { channel: 'agent', agreedBy: 'elicitation' }
                const verbAnswer = await call(tool.name, verbArgs, cwd, context)
                const structured = answerFor(tool.name, verbAnswer)
                const json = JSON.stringify(structured)
                if (typeof structured === 'object' && structured !== null && 'error' in structured) {
                  return {
                    isError: true,
                    content: [{ type: 'text' as const, text: json }]
                  }
                }
                return {
                  structuredContent: structured,
                  content: [{ type: 'text' as const, text: json }]
                }
              } catch {
                // Elicitation is not supported or threw — fall back to needsTheUser.
                const structured = needsTheUser(command)
                const json = JSON.stringify(structured)
                return {
                  isError: true,
                  content: [{ type: 'text' as const, text: json }]
                }
              }
            }

            try {
              const verbArgs = tool.toArgs(args)
              const verbAnswer = await call(tool.name, verbArgs, cwd, agentContext)
              const structured = answerFor(tool.name, verbAnswer)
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
