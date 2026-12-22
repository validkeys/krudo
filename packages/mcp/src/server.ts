import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import type { Tool } from './tools.js'
import {
  claimsAnswer,
  briefAnswer,
  briefsAnswer,
  answerAnswer,
  agreeAnswer,
  generateAnswer,
  healAnswer,
  reviewAnswer,
  gapsAnswer,
  doneAnswer,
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
  /** The instructions shown to the client after connect: what the server is for, and how to start. */
  readonly instructions: string
  /** Every tool: the legacy thirteen, then the vocabulary tools. */
  readonly tools: ReadonlyArray<Tool>
  /** The prompts the door serves, one per skill. Unset: it serves none and advertises no prompts. */
  readonly prompts?: ReadonlyArray<ServedPrompt> | undefined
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
    case 'krudo_claims':
      return claimsAnswer(verbAnswer)
    case 'krudo_brief':
      return briefAnswer(verbAnswer)
    case 'krudo_briefs':
      return briefsAnswer(verbAnswer)
    case 'krudo_answer':
      return answerAnswer(verbAnswer)
    case 'krudo_agree':
      return agreeAnswer(verbAnswer)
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
 * Serves the krudo tools, and a prompt per skill when any are given, over stdio.
 *
 * Returns a promise that resolves when stdin closes (the server is done).
 * stdout is the protocol channel; log with console.error or not at all.
 */
export const serveMcp = (options: ServeOptions): Promise<void> => {
  const { instructions, tools, call } = options
  // The prompts are fixed when the client connects, as the tools are: a
  // skill added while a session is open is served to the next session.
  const prompts = options.prompts ?? []
  const cwd = process.cwd()
  const agentContext: CallContext = { channel: 'agent' }

  return new Promise<void>((resolve) => {
    serveStdio(() => {
      const server = new McpServer(
        { name: 'krudo', version: '0.0.0' },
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
                const structured = answerFor(tool, verbAnswer)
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
