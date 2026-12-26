import { describe, expect, it } from 'vitest'
import { tools } from '@krudo/mcp'
import { commands } from '../src/index.js'

// ---------------------------------------------------------------------------
// A tool's description against its command's help
// ---------------------------------------------------------------------------

/** The fields of a tool this file reads. */
interface DescribedTool {
  readonly name: string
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
 * A word after "krudo" in a description that is prose, not a command: the
 * krudo root as a place, and krudo as the subject of a sentence; and words
 * that follow a one-word command ("krudo done for the brief"). A phrase
 * outside this list that names no command is a finding, since a description
 * that names a command which does not exist sends an agent to a dead end (B8).
 */
const prose = new Set(['root', 'could', 'can', 'done for'])

/**
 * What each description must still say, in the words its command's help
 * uses. A description is a second, hand-written copy of that help (B8): the
 * checks below catch a dead reference, and these catch a description that
 * drops or flips a fact, as one did that left designs and changes out of
 * recall search. Compared without case, and across a line break.
 */
const anchors: Readonly<Record<string, ReadonlyArray<string>>> = {
  krudo_claims: ['claims'],
  krudo_claim_next: ['uncovered', 'brief'],
  krudo_brief: ['brief', 'requirements', 'open questions'],
  krudo_brief_from_code: ['archaeologist', 'requirements'],
  krudo_briefs: ['most recent first', 'command that resumes'],
  krudo_answer: ['analyst', 'requirements'],
  krudo_agree: ['requirements', 'tests'],
  krudo_generate: ['gap check', 'claims'],
  krudo_heal: ['healer', 'one failing test', 'promise'],
  krudo_review: ['fouls', 'guard rails', 'report card'],
  krudo_gaps: ['business situations', 'the whole product'],
  krudo_done: ['claims', 'vacuous'],
  krudo_ai_check: ['krudo/agents.md', 'author', 'missing'],
  krudo_ai_setup_rules: ['guided interview', 'missing'],
  krudo_examples: ['example claims', 'search'],
  krudo_rule_lint: ['violations new since', 'unverified', 'coverage', 'whole tree'],
  krudo_skill_list: ['every skill this project has', 'resolves to the first', '~/.config/krudo/skills'],
  krudo_skill_show: ['frontmatter stripped', 'resolves to the first'],
  krudo_skill_lint: ['agent skills format', 'skills.<slot>', 'krudo.config.ts'],
  krudo_roster_list: ['krudo/agents', 'no model is called'],
  krudo_roster_lint: ['description', 'glob', 'skill', 'nothing is written'],
  krudo_evidence_imports: ['where it resolves', 'unverified', 'what would verify it'],
  krudo_evidence_callers: ['who calls a symbol', 'coverage', 'the language server wins'],
  krudo_evidence_implementations: ['which types implement an interface', 'coverage', 'unverified'],
  krudo_evidence_search: ['symbols whose name matches a query', 'files whose path matches', 'unverified'],
  krudo_recall_search: [
    'memory of record',
    'briefs',
    'designs',
    'changes',
    'report cards',
    'memory file',
    'each hit names its kind'
  ],
  krudo_design_open: ['krudo/architecture/rules.yaml', 'krudo rule lint', 'unverified', 'krudo/designs/<id>'],
  krudo_design_list: ['krudo/designs/', 'newest first', 'cannot be read', 'command that takes it further'],
  krudo_design_lint: ['four code gates', 'pass-over', 'krudo design agree --pass <n>', 'nothing is written'],
  krudo_design_agree: [
    'code gates run first',
    'recorded as refused',
    '--pass <n>',
    'krudo/designs/<id>/decisions.jsonl'
  ],
  krudo_design_review: ['shape agreed', 'krudo/designs/<id>/findings.json', 'anchored'],
  krudo_design_import: ['proposal.md', 'design.md', 'tasks.md', 'each checklist item', 'krudo design open'],
  krudo_design_assign: ['krudo/designs/<id>/tasks.md', 'krudo/agents', 'redesign', 'agreed'],
  krudo_change_open: [
    'five blocking',
    'unverified',
    'krudo/changes/<id>',
    'only the user agrees',
    'krudo change agree'
  ],
  krudo_change_list: ['krudo/changes/', 'newest first', 'cannot be read', 'command that takes it further'],
  krudo_change_lint: ['five blocking', 'pass-over', 'krudo change agree', 'unverified', 'nothing is written'],
  krudo_change_review: ['summarizer', 'reviewer', 'anchored', 'krudo/changes/<id>/summary.md'],
  krudo_change_ask: ['--at', 'contract', 'citation', 'matches'],
  krudo_change_agree: [
    'recorded as refused',
    '--pass <n>',
    'krudo/changes/<id>/decisions.jsonl',
    'gh pr review --approve'
  ],
  krudo_change_reject: ['rejected', 'gh pr review --request-changes', 'krudo/changes/<id>/decisions.jsonl'],
  krudo_inbox_list: [
    'one row per thing that waits',
    'finding',
    'unverified',
    'fixes it or passes it over',
    'the step that verifies it',
    'first-pass',
    'approval rate'
  ]
}

const described: ReadonlyArray<DescribedTool> = tools
const commandByName = new Map(commands.map((command) => [command.name, command]))
const toolNames = new Set(described.map((tool) => tool.name))

const commandOf = (tool: DescribedTool): { readonly name: string; readonly help: string } | undefined => {
  const name =
    tool.noun !== undefined && tool.verb !== undefined ? `${tool.noun} ${tool.verb}` : (legacyCommands[tool.name] ?? '')
  return commandByName.get(name)
}

/** A path as a description and a help may each write it: with or without a trailing slash or a full stop. */

/** A text as it is compared here: lower case, with every run of white space one space, since a help wraps its lines. */
const flat = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ')
const path = (token: string): string => token.replace(/[.,;:]+$/, '').replace(/\/+$/, '')

/** What a text says about the model: true when it says one is called, false when it says none is, undefined when it says nothing. Takes a text as `flat` gives it. */
const modelStatement = (text: string): boolean | undefined => {
  const first = /never calls a model|no model is called|calls no model|calls the model|calls a model/g.exec(text)?.[0]
  if (first === undefined) return undefined
  return first === 'calls the model' || first === 'calls a model'
}

describe('a tool description and the help of its command agree', () => {
  it('every tool stands for a registered command, and the legacy table names exactly the legacy tools', () => {
    const legacy = described.filter((tool) => tool.noun === undefined).map((tool) => tool.name)
    expect(Object.keys(legacyCommands).sort()).toEqual([...legacy].sort())
    for (const tool of described) expect(commandOf(tool), tool.name).toBeDefined()
  })

  it('every tool, and every one of its anchors, is covered', () => {
    expect(Object.keys(anchors).sort()).toEqual([...toolNames].sort())
  })

  it('every tool a description names is served', () => {
    for (const tool of described) {
      for (const match of tool.description.matchAll(/\bkrudo_[a-z][a-z0-9]*(?:_[a-z][a-z0-9]*)+\b/g)) {
        expect(toolNames.has(match[0]), `${tool.name} names ${match[0]}`).toBe(true)
      }
    }
  })

  it('every command a description names exists', () => {
    for (const tool of described) {
      for (const match of flat(tool.description).matchAll(/(^|[^\\`\w])krudo ([a-z][\w-]*)(?: ([a-z][\w-]*))?/g)) {
        const one = match[2]!
        const two = match[3] === undefined ? undefined : `${match[2]} ${match[3]}`
        // Two words name a command, unless the first is one and the second is prose; a wrong second word is not forgiven.
        const known =
          (two !== undefined && commandByName.has(two)) ||
          (commandByName.has(one) && (two === undefined || prose.has(two))) ||
          prose.has(one)
        expect(known, `${tool.name}: "krudo ${two ?? one}"`).toBe(true)
      }
    }
  })

  it('every flag a description names is named in the help of its command', () => {
    for (const tool of described) {
      const help = commandOf(tool)!.help
      for (const match of tool.description.matchAll(/--[a-z][\w-]*(?![\w-])/g)) {
        expect(help.includes(match[0]), `${tool.name} names ${match[0]}, which its help does not`).toBe(true)
      }
    }
  })

  it('every path and file a description names is in the help of its command', () => {
    for (const tool of described) {
      const help = commandOf(tool)!.help
      const tokens = [
        ...[...tool.description.matchAll(/(?:[A-Za-z0-9_.<>~-]+\/)+[A-Za-z0-9_.<>-]*/g)].map((match) => path(match[0])),
        ...[...tool.description.matchAll(/\b[a-z][a-z-]*\.(?:md|json|jsonl|ya?ml|ts|tsx|mjs)\b/g)].map(
          (match) => match[0]
        )
      ]
      for (const token of tokens) {
        expect(help.includes(token), `${tool.name} names ${token}, which its help does not`).toBe(true)
      }
    }
  })

  it('each tool still says what its anchors say, in words its help uses too', () => {
    for (const tool of described) {
      const help = flat(commandOf(tool)!.help)
      const description = flat(tool.description)
      for (const anchor of anchors[tool.name] ?? []) {
        expect(help.includes(anchor), `${tool.name}: anchor "${anchor}" is not in the help`).toBe(true)
        expect(description.includes(anchor), `${tool.name}: description no longer says "${anchor}"`).toBe(true)
      }
    }
  })

  it('a description and its help never disagree about whether a model is called', () => {
    for (const tool of described) {
      const description = flat(tool.description)
      const statements = [
        ...description.matchAll(/never calls a model|no model is called|calls no model|calls the model|calls a model/g)
      ]
      const says = statements.map((match) => match[0] === 'calls the model' || match[0] === 'calls a model')
      expect(new Set(says).size, `${tool.name} says both that a model is and is not called`).toBeLessThanOrEqual(1)
      const ofDescription = modelStatement(description)
      const ofHelp = modelStatement(flat(commandOf(tool)!.help))
      if (ofDescription === undefined) continue
      if (tool.noun !== undefined) expect(ofHelp, `${tool.name}: its help says nothing about the model`).toBeDefined()
      expect(ofHelp, `${tool.name}: description ${ofDescription ? 'calls' : 'does not call'} a model`).toBe(
        ofDescription
      )
    }
  })
})
