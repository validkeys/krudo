import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tools } from '@krudo/mcp'
import { commands } from '../src/index.js'
import { pointerBlock, projectRulesTemplate } from '../src/projectrules.js'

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
const prose = new Set(['root', 'could', 'can', 'decides', 'done for'])

/** The one-word group names: a group name alone shows the group's help, and exits 0. */
const groups = new Set([
  'brief',
  'claim',
  'setup',
  'daemon',
  'design',
  'change',
  'skill',
  'agents',
  'rule',
  'evidence',
  'recall',
  'inbox'
])

/**
 * The words a help or the project rules use for krudo as a subject, not as a
 * command: "The krudo root", "krudo keeps one folder", "krudo ai finds those
 * gaps" — the last of these was a finding, and became one. Every word here is
 * one krudo would never spell a command with.
 */
const cliProse = new Set([
  ...prose,
  'action',
  'answers',
  'asks',
  'asked',
  'calls',
  'cannot',
  'commands',
  'command',
  'configuration',
  'defaults',
  'does',
  'exit',
  'expects',
  'explore',
  'finds',
  'first',
  'folder',
  'gathers',
  'generates',
  'has',
  'is',
  'keeps',
  'mcp',
  'names',
  'needs',
  'never',
  'note',
  'prints',
  'reads',
  'registered',
  'rules',
  'ships',
  'starts',
  'tools',
  'traces',
  'when',
  'writes'
])

/**
 * What each description must still say, in the words its command's help
 * uses. A description is a second, hand-written copy of that help (B8): the
 * checks below catch a dead reference, and these catch a description that
 * drops or flips a fact, as one did that left designs and changes out of
 * recall search. Compared without case, and across a line break.
 *
 * An anchor is a phrase, since a single word says little. When a help and its
 * description change a phrase together, the anchor fails with "not in the
 * help" until it is edited by hand: that is the moment to look at both texts.
 */
const anchors: Readonly<Record<string, ReadonlyArray<string>>> = {
  krudo_claims: ['whether it is proven'],
  krudo_claim_next: ['uncovered claim'],
  krudo_brief: ['brief', 'requirements', 'open questions'],
  krudo_brief_from_code: ['existing source files', 'archaeologist'],
  krudo_briefs: ['most recent first', 'command that resumes'],
  krudo_answer: ['re-run the analyst', 'cannot determine from the brief alone', 'as written'],
  krudo_agree: ["record the user's agreement for one brief", 'only the user runs it'],
  krudo_generate: ['gap check', 'claims'],
  krudo_heal: ['healer', 'one failing test', 'promise'],
  krudo_review: ['fouls', 'guard rails', 'report card'],
  krudo_gaps: ['business situations', 'the whole product'],
  krudo_done: ['passes at every', 'is vacuous'],
  krudo_ai_check: ['krudo/agents.md', 'author reads', 'still hold'],
  krudo_ai_setup_rules: ['guided interview', 'missing'],
  krudo_examples: ['example claims', 'search'],
  krudo_rule_lint: ['violations new since', 'unverified', 'coverage', 'whole tree'],
  krudo_skill_list: ['every skill this project has', 'resolves to the first', '~/.config/krudo/skills'],
  krudo_skill_show: ['frontmatter stripped', 'resolves to the first'],
  krudo_skill_lint: ['agent skills format', 'skills.<slot>', 'krudo.config.ts'],
  krudo_agents_list: ['krudo/agents', 'no model is called'],
  krudo_agents_lint: ['description', 'glob', 'skill', 'nothing is written'],
  krudo_evidence_imports: ['where it resolves', 'unverified', 'what would verify it'],
  krudo_evidence_callers: ['who calls a symbol', 'coverage', 'the language server wins'],
  krudo_evidence_implementations: ['which types implement an interface', 'coverage', 'unverified'],
  krudo_evidence_search: ['symbols whose name matches a query', 'files whose path matches', 'unverified'],
  krudo_recall_search: [
    'memory of record',
    'open findings',
    'review findings',
    'report cards beside the briefs',
    'lessons, findings and report cards',
    'what it was about',
    'id is itself a query',
    'each hit names its kind'
  ],
  krudo_feature_plan: ['krudo/architecture/rules.yaml', 'krudo rule lint', 'unverified', 'krudo/designs/<id>'],
  krudo_feature_list: ['krudo/designs/', 'newest first', 'cannot be read', 'command that takes it further'],
  krudo_feature_lint: ['four code gates', 'pass-over', 'krudo feature agree --pass <n>', 'nothing is written'],
  krudo_feature_agree: [
    'code gates run first',
    'recorded as refused',
    '--pass <n>',
    'krudo/designs/<id>/decisions.jsonl'
  ],
  krudo_feature_review: ['shape agreed', 'krudo/designs/<id>/findings.json', 'anchored'],
  krudo_feature_import: ['proposal.md', 'design.md', 'tasks.md', 'each checklist item', 'krudo feature plan'],
  krudo_feature_assign: [
    'krudo/designs/<id>/tasks.md',
    'krudo/designs/<id>/decisions.jsonl',
    'krudo/agents',
    'the task tree',
    'assigned decision naming the agents',
    'redesign'
  ],
  krudo_change_open: ['five blocking', 'unverified', 'krudo/changes/<id>', 'krudo change agree, krudo change reject'],
  krudo_change_list: ['krudo/changes/', 'newest first', 'cannot be read', 'command that takes it further'],
  krudo_change_lint: ['five blocking', 'pass-over', 'krudo change agree', 'unverified', 'nothing is written'],
  krudo_change_review: [
    'summarizer',
    'reviewer',
    'each anchored at a line the diff changed',
    'one digest per file of the diff'
  ],
  krudo_change_ask: ['--at', 'a question about a passage of the change', 'every claim rests on a citation'],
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
  ],
  krudo_brief_open: [
    'the dictionary and the codebase',
    'knows enough to write requirements',
    'instead of inventing requirements',
    'krudo/briefs/'
    // The cross-references moved to the tool names krudo_answer and
    // krudo_brief_agree, pinned in packages/mcp/test/tools.test.ts.
  ],
  krudo_brief_list: [
    'most recent first',
    'opening text',
    'how many of its gaps are still pending',
    'command that resumes it'
  ],
  krudo_brief_agree: [
    "the user's agreement for one brief",
    'only the user',
    'freezes every claim in scope',
    'krudo claim agree'
  ],
  krudo_brief_review: [
    'the fouls and the guard rails',
    'report card',
    'the fouls need no model',
    'the model is called',
    'saved on the brief',
    'each foul is remembered'
  ],
  krudo_brief_answer: ['re-run the analyst', 'cannot determine from the brief alone', 'as written'],
  krudo_brief_generate: ['gap check', 'claims'],
  krudo_brief_from_code: ['existing source files', 'archaeologist']
}

/** A vocabulary tool whose command is spelled otherwise on the command line: `krudo brief` opens a brief. */
const otherCommands: Readonly<Record<string, string>> = {
  krudo_brief_open: 'brief',
  krudo_brief_from_code: 'brief from-code',
  krudo_agents_list: 'agents list',
  krudo_agents_lint: 'agents lint'
}

const described: ReadonlyArray<DescribedTool> = tools
const commandByName = new Map(commands.map((command) => [command.name, command]))
const toolNames = new Set(described.map((tool) => tool.name))

/**
 * Whether some prefix of the words — one `from` words long, then one longer,
 * then one longer still — is a registered command. One helper for every text
 * this file checks, so the command-name decision is written once. Each check
 * still adds its own genre rules: an MCP answer instructs, so after a group
 * its next word must make a command too; a help may say "krudo brief calls
 * the model" and mean it, so a prefix here is enough.
 */
const namesCommandFrom = (words: ReadonlyArray<string>, from: number): boolean =>
  [from, from + 1, from + 2].some((n) => commandByName.has(words.slice(0, n).join(' ')))

const commandOf = (tool: DescribedTool): { readonly name: string; readonly help: string } | undefined => {
  const name =
    tool.noun !== undefined && tool.verb !== undefined ? `${tool.noun} ${tool.verb}` : (legacyCommands[tool.name] ?? '')
  return commandByName.get(otherCommands[tool.name] ?? name)
}

/** A text as it is compared here: lower case, with every run of white space one space, since a help wraps its lines. */
const flat = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ')

/** A path as a description and a help may each write it: with or without a trailing slash or a full stop. */
const path = (token: string): string => token.replace(/[.,;:]+$/, '').replace(/\/+$/, '')

/**
 * The ways a text says whether a model is called. A text may use only these:
 * a help reworded to "needs no model" or "runs without a model" would be
 * invisible to the check below, and should be reworded back or added here.
 */
const MODEL_STATEMENT =
  /never calls a model|no model is called|calls no model|the model is called|asks the model|calls the model|calls a model/

/** Every statement a text makes about the model, in order. Takes a text as `flat` gives it. */
const modelStatements = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(new RegExp(MODEL_STATEMENT.source, 'g'))].map((match) => match[0])

/** Whether one statement says a model is called. */
const callsModel = (statement: string): boolean =>
  statement !== 'never calls a model' && statement !== 'no model is called' && statement !== 'calls no model'

/** What a text says about the model: true when it says one is called, false when it says none is, undefined when it says nothing. */
const modelStatement = (text: string): boolean | undefined => {
  const first = modelStatements(text)[0]
  return first === undefined ? undefined : callsModel(first)
}

describe('a tool description and the help of its command agree', () => {
  it('every tool stands for a registered command, and the legacy table names exactly the legacy tools', () => {
    const legacy = described.filter((tool) => tool.noun === undefined).map((tool) => tool.name)
    expect(Object.keys(legacyCommands).sort()).toEqual([...legacy].sort())
    for (const tool of described) expect(commandOf(tool), tool.name).toBeDefined()
  })

  it('every tool is covered by at least one anchor that is a phrase', () => {
    expect(Object.keys(anchors).sort()).toEqual([...toolNames].sort())
    for (const tool of described) {
      expect(
        (anchors[tool.name] ?? []).some((anchor) => anchor.includes(' ')),
        tool.name
      ).toBe(true)
    }
  })

  it('every command the MCP answers name, in a next step, a fallback or an instruction to type or run, is a command the CLI has', () => {
    // The older tools' answers were written when a tool's name was taken for its command: krudo answer, krudo agree, krudo review.
    // A command is named where a string literal opens with it, or where it follows "Run", "run" or "type": a sentence that
    // merely speaks of krudo is not checked. After a group (krudo brief …), the second word must make a command too, or
    // `krudo brief answr` would pass because `krudo brief` opens a brief with that word as its text.
    const named: Array<{ file: string; line: number; phrase: string }> = []
    for (const file of ['answers.ts', 'server.ts', 'tools.ts']) {
      readFileSync(join(import.meta.dirname, '../../mcp/src', file), 'utf8')
        .split('\n')
        .forEach((text, at) => {
          if (text.trim().startsWith('//') || text.trim().startsWith('*')) return
          for (const match of text.matchAll(
            /(?:[`'"]|Run |run |type )krudo ((?:[a-z][a-z-]*)(?: [a-z][a-z-]*){0,2})/g
          )) {
            const words = match[1]!.split(' ')
            const shortest = words.length > 1 && groups.has(words[0]!) ? 2 : 1
            if (!namesCommandFrom(words, shortest)) named.push({ file, line: at + 1, phrase: match[1]! })
          }
        })
    }
    expect(named).toEqual([])
  })

  it('every command a help text or the project rules name is a command the CLI has', () => {
    // The helps and the template were written when several verbs were
    // top-level: krudo heal, krudo agree, krudo review, krudo gaps, krudo
    // briefs. Whoever copies such a name — a person from a help, an agent
    // from the project rules every scaffold writes — is refused with exit 2,
    // unknown command. Every `krudo <words>` in a help or in the template
    // must be a registered command, a group name alone (its group help), or
    // prose about krudo.
    const texts: ReadonlyArray<{ name: string; text: string }> = [
      ...commands.map((command) => ({ name: command.name, text: command.help })),
      { name: 'project-rules template', text: projectRulesTemplate('the project') },
      { name: 'pointer block', text: pointerBlock([]) },
      { name: 'pointer block with paths', text: pointerBlock(['krudo/AGENTS.md']) }
    ]
    const named: Array<{ name: string; phrase: string }> = []
    for (const { name, text } of texts) {
      // One line at a time: a heading like "## krudo" must not join the
      // prose sentence that follows it into one mention.
      for (const line of text.split('\n')) {
        for (const match of flat(line).matchAll(/krudo ((?:[a-z][a-z-]*)(?: [a-z][a-z-]*){0,2})/g)) {
          const words = match[1]!.split(' ')
          // A group name alone shows the group's help; a word after a group
          // must itself make a command, or `krudo claim answr` would pass.
          const known = namesCommandFrom(words, 1) || (words.length === 1 && groups.has(words[0]!))
          if (!known && !cliProse.has(words[0]!)) named.push({ name, phrase: `krudo ${match[1]}` })
        }
      }
    }
    expect(named).toEqual([])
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
      for (const match of flat(tool.description).matchAll(/(^|[^\w])krudo ([a-z][\w-]*)(?: ([a-z][\w-]*))?/g)) {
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
      const sentences = description.split(/(?<=[.!?]) /)
      // One sentence says one thing; another sentence may speak of another part ("the gates call no model").
      for (const sentence of sentences) {
        const says = modelStatements(sentence).map(callsModel)
        expect(
          new Set(says).size,
          `${tool.name}: "${sentence}" says both that a model is and is not called`
        ).toBeLessThanOrEqual(1)
      }
      const ofDescription = modelStatement(description)
      // A sentence about the tool itself, with no other subject, says what the first line says.
      if (ofDescription !== undefined) {
        for (const sentence of sentences.slice(1)) {
          const first = modelStatements(sentence)[0]
          if (first === undefined || !sentence.startsWith(first)) continue
          expect(callsModel(first), `${tool.name}: "${sentence}" contradicts its first line`).toBe(ofDescription)
        }
      }
      // Whether a command costs a model call is the first thing an agent needs
      // to know, so every tool's help says so — whether or not its description
      // does.
      const ofHelp = modelStatement(flat(commandOf(tool)!.help))
      expect(ofHelp, `${tool.name}: its help says nothing about the model`).toBeDefined()
      if (ofDescription !== undefined) {
        expect(ofHelp, `${tool.name}: description ${ofDescription ? 'calls' : 'does not call'} a model`).toBe(
          ofDescription
        )
      }
    }
  })
})
