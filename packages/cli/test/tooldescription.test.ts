import { describe, expect, it } from 'vitest'
import { tools } from '@krudo/mcp'
import { commands } from '../src/index.js'

// ---------------------------------------------------------------------------
// A tool's description against its command's help
// ---------------------------------------------------------------------------

/** The fields of a tool this file reads. */
interface DescribedTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly noun?: string | undefined
  readonly verb?: string | undefined
}

/** The command each legacy tool stands for. A vocabulary tool's command is its own name. */
const legacyCommands: Readonly<Record<string, string>> = {
  krudo_claims: 'claim list',
  krudo_claim_next: 'claim next',
  krudo_brief: 'brief',
  krudo_brief_from_code: 'brief from-code',
  krudo_briefs: 'brief list',
  krudo_answer: 'brief answer',
  krudo_agree: 'brief agree',
  krudo_generate: 'brief generate',
  krudo_heal: 'claim heal',
  krudo_review: 'brief review',
  krudo_gaps: 'claim gaps',
  krudo_done: 'done',
  krudo_ai_check: 'setup ai',
  krudo_ai_setup_rules: 'setup ai',
  krudo_examples: 'setup examples'
}

/**
 * "krudo <word>" in a description that is prose, not a command: the krudo
 * root as a place, and krudo as the subject of a sentence. A phrase outside
 * this list that names no command is a finding, since a description that
 * names a command which does not exist sends an agent to a dead end (B8).
 */
const prose = new Set(['krudo root', 'krudo could', 'krudo can'])

const described = tools as unknown as ReadonlyArray<DescribedTool>
const commandByName = new Map(commands.map((command) => [command.name, command]))
const toolNames = new Set(described.map((tool) => tool.name))

const commandOf = (tool: DescribedTool): { readonly name: string; readonly help: string } | undefined => {
  const name =
    tool.noun !== undefined && tool.verb !== undefined ? `${tool.noun} ${tool.verb}` : (legacyCommands[tool.name] ?? '')
  return commandByName.get(name)
}

/** A path as a description and a help may each write it: with or without a trailing slash or a full stop. */
const path = (token: string): string => token.replace(/[.,;:]+$/, '').replace(/\/+$/, '')

describe('a tool description and the help of its command agree', () => {
  it('every tool stands for a registered command', () => {
    for (const tool of described) expect(commandOf(tool), tool.name).toBeDefined()
  })

  it('every tool a description names is served', () => {
    for (const tool of described) {
      for (const match of tool.description.matchAll(/krudo_[a-z]+_[a-z]+/g)) {
        expect(toolNames.has(match[0]), `${tool.name} names ${match[0]}`).toBe(true)
      }
    }
  })

  it('every command a description names exists', () => {
    for (const tool of described) {
      for (const match of tool.description.matchAll(/(^|[^`\w])krudo ([a-z][\w-]*)(?: ([a-z][\w-]*))?/g)) {
        const two = match[3] === undefined ? undefined : `${match[2]} ${match[3]}`
        const one = match[2]!
        const known = (two !== undefined && commandByName.has(two)) || commandByName.has(one)
        expect(known || prose.has(`krudo ${one}`), `${tool.name}: "krudo ${two ?? one}"`).toBe(true)
      }
    }
  })

  it('every flag a description names is an option of its command', () => {
    for (const tool of described) {
      const help = commandOf(tool)!.help
      for (const match of tool.description.matchAll(/--[a-z][\w-]*/g)) {
        expect(help.includes(match[0]), `${tool.name} names ${match[0]}, which its command does not take`).toBe(true)
      }
    }
  })

  it('every path a description names is in the help of its command', () => {
    for (const tool of described) {
      const help = commandOf(tool)!.help
      for (const match of tool.description.matchAll(/(?:[A-Za-z0-9_.~-]+\/)+[A-Za-z0-9_.<>-]*/g)) {
        expect(help.includes(path(match[0])), `${tool.name} names ${match[0]}, which its help does not`).toBe(true)
      }
    }
  })

  it('a vocabulary tool and its command say the same about whether a model is called', () => {
    for (const tool of described) {
      if (tool.noun === undefined) continue
      const firstLine = tool.description.split('\n')[0]!
      expect(/Calls the model/.test(firstLine), tool.name).toBe(/calls the model/i.test(commandOf(tool)!.help))
    }
  })
})
