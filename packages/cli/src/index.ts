import { createRequire } from 'node:module'
import { type Command, CliError, err, messageOf, out, splitAt, UsageError } from './command.js'
import { addDomain, addFeature, addRequirement } from './add.js'
import { claims, claimsVerb } from './claims.js'
import { codes } from './codes.js'
import { config } from './config.js'
import { done, doneVerb } from './done.js'
import { guard, guardVerb } from './guard.js'
import { agree, agreeVerb, briefAgree, daemonContext } from './agree.js'
import { init } from './init.js'
import { lint, lintVerb } from './lint.js'
import { run } from './run.js'
import { scaffold } from './scaffold.js'
import { up } from './up.js'
import { briefCmd, briefVerb } from './brief.js'
import { fromCodeCmd, fromCodeVerb } from './fromcode.js'
import { answerCmd, answerVerb } from './answer.js'
import { briefsVerb, makeBriefs } from './briefs.js'
import { generateDeps, generateVerb, makeGenerate } from './generate.js'
import { gaps, gapsVerb } from './gaps.js'
import { analyseDeps, analyseVerb, makeAnalyse } from './analyse.js'
import { healDeps, healVerb, makeHeal } from './heal.js'
import { claimBriefCmd, claimBriefVerb } from './claimbrief.js'
import { claimNextCmd, claimNextVerb } from './claimnext.js'
import { review, reviewVerb } from './review.js'
import { makeAi } from './ai.js'
import { makeMcp } from './mcp.js'
import { examplesCmd, examplesVerb } from './examples.js'
import { ruleLint, ruleLintVerb } from './rulelint.js'
import { evidenceImports, evidenceImportsVerb } from './evidenceimports.js'
import { recallSearch, recallSearchVerb } from './recall.js'
import {
  designAgree,
  designAssign,
  designImport,
  designList,
  designLint,
  designOpen,
  designReview,
  designVerbs
} from './design.js'
import { rosterList, rosterLint, rosterListVerb, rosterLintVerb } from './roster.js'
import {
  changeAgree,
  changeAsk,
  changeLint,
  changeList,
  changeOpen,
  changeReject,
  changeReview,
  changeVerbs
} from './change.js'
import { inboxList, inboxVerb } from './inbox.js'
import {
  evidenceCallers,
  evidenceCallersVerb,
  evidenceImplementations,
  evidenceImplementationsVerb,
  evidenceSearch,
  evidenceSearchVerb
} from './evidencesource.js'
import { skillList, skillLint, skillListVerb, skillShow, skillShowVerb, skillLintVerb } from './skill.js'
import { emit, type Verb, type VerbContext } from './verb.js'
import { call, defaultSocket, ensureDaemon } from './daemon.js'
import { restart } from './restart.js'

export { type DiscoveryReport, discover } from './discover.js'

// The commands and the verbs share one set of deps each, so the command line
// proves a test the same way the daemon and the MCP door do.

const generateCmd: Command = makeGenerate(generateDeps).cmd
const analyseCmd: Command = makeAnalyse(analyseDeps).cmd
const healCmd: Command = makeHeal(healDeps).cmd
const briefsCmd: Command = makeBriefs().cmd
const { cmd: aiCmd, checkVerb: aiCheckVerb, setupRulesVerb: aiSetupRulesVerb } = makeAi()

/**
 * The verbs the daemon and the MCP door call directly. Each verb takes the
 * raw arguments after the command name, parses them itself, and returns a
 * result that every door can format the same way. All three doors answer the
 * same verb, so the output is identical wherever the call came from.
 *
 * Verb names are stable internal identifiers — they never change regardless
 * of how the CLI surface is reorganised. The MCP tool `krudo_claims` strips
 * the prefix to get `claims`; the daemon protocol uses these names directly.
 */
export const verbs: Readonly<Record<string, Verb<unknown>>> = {
  [claimsVerb.name]: claimsVerb,
  [lintVerb.name]: lintVerb,
  [doneVerb.name]: doneVerb,
  [guardVerb.name]: guardVerb,
  [briefVerb.name]: briefVerb,
  [briefsVerb.name]: briefsVerb,
  [fromCodeVerb.name]: fromCodeVerb,
  [answerVerb.name]: answerVerb,
  [agreeVerb.name]: agreeVerb,
  [generateVerb.name]: generateVerb,
  [gapsVerb.name]: gapsVerb,
  [healVerb.name]: healVerb,
  [analyseVerb.name]: analyseVerb,
  [reviewVerb.name]: reviewVerb,
  [aiCheckVerb.name]: aiCheckVerb as Verb<unknown>,
  [aiSetupRulesVerb.name]: aiSetupRulesVerb as Verb<unknown>,
  [examplesVerb.name]: examplesVerb as Verb<unknown>,
  [claimBriefVerb.name]: claimBriefVerb,
  [claimNextVerb.name]: claimNextVerb,
  [ruleLintVerb.name]: ruleLintVerb,
  [skillListVerb.name]: skillListVerb,
  [skillShowVerb.name]: skillShowVerb,
  [skillLintVerb.name]: skillLintVerb,
  [evidenceImportsVerb.name]: evidenceImportsVerb,
  [evidenceCallersVerb.name]: evidenceCallersVerb,
  [evidenceImplementationsVerb.name]: evidenceImplementationsVerb,
  [evidenceSearchVerb.name]: evidenceSearchVerb,
  [recallSearchVerb.name]: recallSearchVerb,
  [designVerbs.open.name]: designVerbs.open,
  [designVerbs.list.name]: designVerbs.list,
  [designVerbs.lint.name]: designVerbs.lint,
  [designVerbs.agree.name]: designVerbs.agree,
  [designVerbs.review.name]: designVerbs.review,
  [designVerbs.import.name]: designVerbs.import,
  [designVerbs.assign.name]: designVerbs.assign,
  [rosterListVerb.name]: rosterListVerb,
  [rosterLintVerb.name]: rosterLintVerb,
  [changeVerbs.open.name]: changeVerbs.open,
  [changeVerbs.list.name]: changeVerbs.list,
  [changeVerbs.lint.name]: changeVerbs.lint,
  [changeVerbs.review.name]: changeVerbs.review,
  [changeVerbs.ask.name]: changeVerbs.ask,
  [changeVerbs.agree.name]: changeVerbs.agree,
  [changeVerbs.reject.name]: changeVerbs.reject,
  [inboxVerb.name]: inboxVerb
}

/**
 * A name of the tool vocabulary for a verb the registry holds under another
 * name: `krudo brief` opens a brief and `krudo brief list` lists them, and
 * their verbs are `brief` and `briefs`. The brief first hour is in the
 * vocabulary too: brief answer, generate and from-code route to their verbs
 * `answer`, `generate` and `from-code` (issue 158). The older names keep
 * working beside the seven vocabulary names.
 */
const vocabularyNames: Readonly<Record<string, string>> = {
  brief_open: 'brief',
  brief_list: 'briefs',
  brief_agree: 'agree',
  brief_review: 'review',
  brief_answer: 'answer',
  brief_generate: 'generate',
  brief_from_code: 'from-code'
}

/** The name a verb is registered under, for a name of the tool vocabulary or of the registry. */
export const verbNameOf = (name: string): string => vocabularyNames[name] ?? name

/**
 * Runs a verb by name, returning its VerbResult directly (not an exit code).
 * Used by the MCP door and the daemon to route a call to the same verb the
 * CLI runs, with the context the door knows about its caller.
 *
 * Returns a VerbResult with exit 2 when the verb is not found.
 */
export const runVerbByName = async (
  name: string,
  args: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<{ exit: 0 | 1 | 2; result: unknown; text: string; diagnostics: ReadonlyArray<string> }> => {
  const verb = verbs[verbNameOf(name)]
  if (verb === undefined) {
    return {
      exit: 2,
      result: {},
      text: `krudo: unknown verb "${name}"`,
      diagnostics: [`krudo: unknown verb "${name}"`]
    }
  }
  try {
    return await verb.run(args, cwd, context)
  } catch (error) {
    const message = error instanceof UsageError ? error.message : error instanceof Error ? error.message : String(error)
    const exit = error instanceof UsageError ? 2 : 1
    return { exit, result: {}, text: `krudo: ${message}`, diagnostics: [`krudo: ${message}`] }
  }
}

/** The real mcp command (with injected routing). */
const mcpCmd = makeMcp(runVerbByName)

// ---------------------------------------------------------------------------
// Command registry
//
// The Command objects hold help text and the `main()` entry for each
// leaf-level command. Their `name` field is the internal routing key used
// by the docs test; it matches the full CLI path (e.g. "brief generate").
// ---------------------------------------------------------------------------

/** Every leaf command, in the order the main help lists them. */
export const commands: ReadonlyArray<Command> = [
  // flat shortcuts (unchanged)
  { ...run, name: 'run' },
  { ...done, name: 'done' },
  // brief group
  { ...briefCmd, name: 'brief' },
  { ...briefsCmd, name: 'brief list' },
  { ...fromCodeCmd, name: 'brief from-code' },
  { ...answerCmd, name: 'brief answer' },
  { ...briefAgree, name: 'brief agree' },
  { ...generateCmd, name: 'brief generate' },
  { ...review, name: 'brief review' },
  // claim group
  { ...claims, name: 'claim list' },
  { ...lint, name: 'claim lint' },
  { ...guard, name: 'claim guard' },
  { ...gaps, name: 'claim gaps' },
  { ...healCmd, name: 'claim heal' },
  { ...analyseCmd, name: 'claim analyse' },
  { ...claimBriefCmd, name: 'claim brief' },
  { ...claimNextCmd, name: 'claim next' },
  { ...codes, name: 'claim codes' },
  { ...agree, name: 'claim agree' },
  // add group
  { ...addDomain, name: 'add domain' },
  { ...addFeature, name: 'add feature' },
  { ...addRequirement, name: 'add requirement' },
  // setup group
  { ...init, name: 'setup init' },
  { ...scaffold, name: 'setup scaffold' },
  { ...config, name: 'setup config' },
  { ...aiCmd, name: 'setup ai' },
  { ...examplesCmd, name: 'setup examples' },
  // daemon group
  { ...up, name: 'daemon up' },
  { ...mcpCmd, name: 'daemon mcp' },
  { ...restart, name: 'daemon restart' },
  // rule group
  { ...ruleLint, name: 'rule lint' },
  // skill group
  { ...skillList, name: 'skill list' },
  { ...skillShow, name: 'skill show' },
  { ...skillLint, name: 'skill lint' },
  // evidence group
  { ...evidenceImports, name: 'evidence imports' },
  { ...evidenceCallers, name: 'evidence callers' },
  { ...evidenceImplementations, name: 'evidence implementations' },
  { ...evidenceSearch, name: 'evidence search' },
  // recall group
  { ...recallSearch, name: 'recall search' },
  // design group
  designOpen,
  designList,
  designLint,
  designAgree,
  designReview,
  designImport,
  designAssign,
  // roster group
  rosterList,
  rosterLint,
  // change group
  changeOpen,
  changeList,
  changeLint,
  changeReview,
  changeAsk,
  changeAgree,
  changeReject,
  // inbox group
  inboxList
]

// ---------------------------------------------------------------------------
// Dispatch table
//
// Maps (group, subcommand) → verb name (the key into `verbs{}`).
// Flat shortcuts (run, done) are handled before this table is consulted.
// ---------------------------------------------------------------------------

type DispatchEntry = {
  /** The verb name to route to. */
  readonly verb: string
  /** The Command object whose help text to show on --help. */
  readonly cmd: Command
}

/**
 * Builds the dispatch table from the commands list.
 * Key: "group subcommand" or just "name" for flat commands.
 */
const buildDispatch = (): Map<string, DispatchEntry> => {
  const map = new Map<string, DispatchEntry>()

  // Flat shortcuts — route to their underlying verbs directly.
  map.set('run', { verb: 'run', cmd: run })
  map.set('done', { verb: 'done', cmd: done })

  // brief group
  map.set('brief', { verb: 'brief', cmd: briefCmd })
  map.set('brief list', { verb: 'briefs', cmd: briefsCmd })
  map.set('brief from-code', { verb: 'from-code', cmd: fromCodeCmd })
  map.set('brief answer', { verb: 'answer', cmd: answerCmd })
  map.set('brief agree', { verb: 'agree', cmd: briefAgree })
  map.set('brief generate', { verb: 'generate', cmd: generateCmd })
  map.set('brief review', { verb: 'review', cmd: review })

  // claim group
  map.set('claim list', { verb: 'claims', cmd: claims })
  map.set('claim lint', { verb: 'lint', cmd: lint })
  // The main help presents claim run as an alias of run; the dispatch says so too.
  map.set('claim run', { verb: 'run', cmd: run })
  map.set('claim guard', { verb: 'guard', cmd: guard })
  map.set('claim gaps', { verb: 'gaps', cmd: gaps })
  map.set('claim heal', { verb: 'heal', cmd: healCmd })
  map.set('claim analyse', { verb: 'analyse', cmd: analyseCmd })
  map.set('claim brief', { verb: 'claim-brief', cmd: claimBriefCmd })
  map.set('claim next', { verb: 'claim_next', cmd: claimNextCmd })
  map.set('claim codes', { verb: 'codes', cmd: codes })
  map.set('claim agree', { verb: 'agree', cmd: agree })

  // add group — no verbs: these run in process, never through the daemon
  map.set('add domain', { verb: 'add-domain', cmd: addDomain })
  map.set('add feature', { verb: 'add-feature', cmd: addFeature })
  map.set('add requirement', { verb: 'add-requirement', cmd: addRequirement })

  // setup group
  map.set('setup init', { verb: 'init', cmd: init })
  map.set('setup scaffold', { verb: 'scaffold', cmd: scaffold })
  map.set('setup config', { verb: 'config', cmd: config })
  map.set('setup ai', { verb: 'ai', cmd: aiCmd })
  map.set('setup examples', { verb: 'examples', cmd: examplesCmd })

  // daemon group
  map.set('daemon up', { verb: 'up', cmd: up })
  map.set('daemon mcp', { verb: 'mcp', cmd: mcpCmd })
  // 'restart' is deliberately absent from the verbs{} registry: the command
  // manages the daemon itself, so it must run in process, like 'up' and 'mcp'.
  map.set('daemon restart', { verb: 'restart', cmd: restart })

  // rule group
  map.set('rule lint', { verb: 'rule_lint', cmd: ruleLint })

  // skill group
  map.set('skill list', { verb: 'skill_list', cmd: skillList })
  map.set('skill show', { verb: 'skill_show', cmd: skillShow })
  map.set('skill lint', { verb: 'skill_lint', cmd: skillLint })

  // evidence group
  map.set('evidence imports', { verb: 'evidence_imports', cmd: evidenceImports })
  map.set('evidence callers', { verb: 'evidence_callers', cmd: evidenceCallers })
  map.set('evidence implementations', { verb: 'evidence_implementations', cmd: evidenceImplementations })
  map.set('evidence search', { verb: 'evidence_search', cmd: evidenceSearch })

  // recall group
  map.set('recall search', { verb: 'recall_search', cmd: recallSearch })

  // design group
  map.set('feature plan', { verb: 'feature_plan', cmd: designOpen })
  map.set('feature list', { verb: 'feature_list', cmd: designList })
  map.set('feature lint', { verb: 'feature_lint', cmd: designLint })
  map.set('feature agree', { verb: 'feature_agree', cmd: designAgree })
  map.set('feature review', { verb: 'feature_review', cmd: designReview })
  map.set('feature import', { verb: 'feature_import', cmd: designImport })
  map.set('feature assign', { verb: 'feature_assign', cmd: designAssign })

  // roster group
  map.set('agents list', { verb: 'roster_list', cmd: rosterList })
  map.set('agents lint', { verb: 'roster_lint', cmd: rosterLint })

  // change group
  map.set('change open', { verb: 'change_open', cmd: changeOpen })
  map.set('change list', { verb: 'change_list', cmd: changeList })
  map.set('change lint', { verb: 'change_lint', cmd: changeLint })
  map.set('change review', { verb: 'change_review', cmd: changeReview })
  map.set('change ask', { verb: 'change_ask', cmd: changeAsk })
  map.set('change agree', { verb: 'change_agree', cmd: changeAgree })
  map.set('change reject', { verb: 'change_reject', cmd: changeReject })

  // inbox group
  map.set('inbox list', { verb: 'inbox_list', cmd: inboxList })

  return map
}

const dispatch = buildDispatch()

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

/** The version of this package, as `krudo --version` prints it. */
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

const mainHelp = `krudo: the claims a codebase makes, and whether they hold

Start here:
  krudo setup init                    once per repository, so agents get the krudo tools
  krudo brief "<what you want>"       before any code; the user agrees the requirements
  krudo brief generate <brief>        writes the claims; then build until krudo done passes

Usage:
  krudo <group> <subcommand> [options]
  krudo run | krudo done              flat shortcuts for the most frequent commands
  krudo --version | -v                the version of this krudo, as the first argument

krudo brief — work in progress
  krudo brief "<text>"        open a new brief and run the Analyst
  krudo brief from-code       extract requirements from existing code
  krudo brief list            list briefs, most recent first, with the next step for each
  krudo brief answer <id>     answer the Analyst's questions and get updated requirements
  krudo brief agree <id>      agree requirements, proposals, or tests (--amend re-freezes)
  krudo brief generate <id>   run the gap check and generate the claims
  krudo brief review [<id>]   answer "am I on course?"

krudo claim — the goalposts
  krudo claim list            list all claims: each requirement, its feature hierarchy
  krudo claim brief <c>       show the goalpost for one claim — start here before implementing
  krudo claim next            find the next uncovered claim and show its brief
  krudo claim lint            check the claims for completeness
  krudo claim run             alias for krudo run
  krudo claim done            alias for krudo done
  krudo claim guard           check the agreed state; scan for cheating
  krudo claim gaps            list the business situations not claimed yet
  krudo claim heal <b> <c>    change act in one failing test
  krudo claim analyse <code>  classify changed observes and clear the improvements
  krudo claim codes           assign frozen codes to features and requirements
  krudo claim agree           freeze the agreed state for all claims in scope

krudo add — grow the model
  krudo add domain <name>     generate one complete domain file in the krudo folder
  krudo add feature <name>    generate one complete feature file, linked to its domain
  krudo add requirement <s>   generate one complete requirement under its feature

krudo setup — once per project
  krudo setup init            install skills and scaffold project rules for each agent host
  krudo setup scaffold        generate the krudo/ folder structure
  krudo setup config          manage AI provider credentials and model selection
  krudo setup ai              check the testing-rules page, or fill it through an interview
  krudo setup examples        list, search, and read example claims

krudo daemon — infrastructure
  krudo daemon up             run the daemon in the foreground
  krudo daemon mcp            start the MCP server over stdio for a harness
  krudo daemon restart        stop the daemon and start a fresh one

krudo rule — the architecture
  krudo rule lint             evaluate imports against the architecture rules;
                              only violations new since the baseline fail

krudo skill — what an agent can be told
  krudo skill list            list every skill with the copy that resolves and every other copy
  krudo skill show <name>     read one skill: its body, with the frontmatter stripped
  krudo skill lint            check every skill file and every skills.<slot> binding

krudo evidence — facts about the code
  krudo evidence imports <path>         the imports of one file, and where each resolves
  krudo evidence callers <symbol>       who calls a symbol, per the sources; unverified without one
  krudo evidence implementations <interface>
                                        what implements an interface, per the sources
  krudo evidence search "<query>"       symbols and files by name

krudo recall — what was decided before
  krudo recall search "<query>"   decisions, findings, report cards and lessons; no model

krudo feature — how the work should be shaped
  krudo feature plan "<goal>"     the Planner proposes interfaces, phases and tasks; the code gates check
  krudo feature list              every design, with its state and its next step
  krudo feature lint <id>         the code gates again at the head; no model
  krudo feature agree <id> shape|tasks   the user agrees (user only)
  krudo feature review <id>       the tasks against the agreed shape at the head
  krudo feature import <folder>   bring an OpenSpec change in; no model
  krudo feature assign <id>       the orchestrator assigns the agreed tasks to the roster

krudo agents — who is on the roster
  krudo agents list               every agent file under krudo/agents/, and every one it cannot read
  krudo agents lint               does every agent say what it is for? the one gate of the roster

krudo change — what changed, and whether it may be agreed
  krudo change open <target>     gather a diff and run the blocking checks; no model
  krudo change list              every change, with its state and its next step
  krudo change lint <id>         the blocking checks again at the head; no model
  krudo change review <id>       what the change does, and where the risks are
  krudo change ask <id> "<q>"    a question about a passage, answered with citations
  krudo change agree <id>        the user agrees the change (user only)
  krudo change reject <id>       the user rejects the change, with a reason (user only)

krudo inbox — what is waiting on the user
  krudo inbox list               one screen of everything waiting on the user, and the first-pass rate
Flat shortcuts:
  krudo run                   run the tests with evidence on
  krudo done                  answer "am I done?" from the claims and the latest evidence

Options, for every command:
  --root <dir>   The krudo root. Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show what a command does

Scope: the repository is one unit. krudo keeps one folder, krudo/, at its root,
and every command works there. The root is the nearest directory upward that
uses krudo (a krudo.config.ts, or a krudo/ with an AGENTS.md or a .ts file),
else the one package that uses krudo, else the repository root.
Exit codes: 0 when all is well, 1 when something needs attention, 2 for a usage error.`

/** Help text for each top-level group. */
const groupHelp: Readonly<Record<string, string>> = {
  brief: `krudo brief — work in progress

  krudo brief "<text>"        open a new brief and run the Analyst
  krudo brief from-code       extract requirements from existing code
  krudo brief list            list briefs, most recent first
  krudo brief answer <id>     answer the Analyst's questions
  krudo brief agree <id>      agree requirements, proposals, or tests (--amend re-freezes)
  krudo brief generate <id>   run the gap check and generate the claims
  krudo brief review [<id>]   answer "am I on course?"`,

  claim: `krudo claim — the goalposts

  krudo claim list            list all claims
  krudo claim brief <c>       show the goalpost for one claim
  krudo claim next            find the next uncovered claim and show its brief
  krudo claim lint            check claims for completeness
  krudo claim guard           check the agreed state; scan for cheating
  krudo claim gaps            list unclaimed business situations
  krudo claim heal <b> <c>    change act in one failing test
  krudo claim analyse <code>  classify changed observes and clear the improvements
  krudo claim codes           assign frozen codes
  krudo claim agree           freeze the agreed state for all claims`,

  add: `krudo add — grow the model

  krudo add domain <name>     generate one complete domain file in the krudo folder
  krudo add feature <name>    generate one complete feature file, linked to its domain
  krudo add requirement <s>   generate one complete requirement under its feature`,

  setup: `krudo setup — once per project

  krudo setup init            install skills and scaffold project rules
  krudo setup scaffold        generate the krudo/ folder structure
  krudo setup config          manage AI credentials and model selection
  krudo setup ai              check or fill the testing-rules page
  krudo setup examples        list, search, and read example claims`,

  daemon: `krudo daemon — infrastructure

  krudo daemon up             run the daemon in the foreground
  krudo daemon mcp            start the MCP server over stdio for a harness
  krudo daemon restart        stop the daemon and start a fresh one`,

  rule: `krudo rule — the architecture

  krudo rule lint             evaluate imports against the architecture rules;
                              only violations new since the baseline fail`,

  skill: `krudo skill — what an agent can be told

  krudo skill list            list every skill, with the copy that resolves and every other copy
  krudo skill show <name>     read one skill: its body, with the frontmatter stripped
  krudo skill lint            check every skill file and every skills.<slot> binding`,

  recall: `krudo recall — what was decided before

  krudo recall search "<query>"   decisions, findings, report cards and lessons; no model`,

  evidence: `krudo evidence — facts about the code

  krudo evidence imports <path>            the imports of one file, and where each resolves; no model
  krudo evidence callers <symbol>          who calls a symbol, per the sources; unverified without one
  krudo evidence implementations <interface>   what implements an interface, per the sources
  krudo evidence search "<query>"          symbols and files by name`,

  feature: `krudo feature — how the work should be shaped

  krudo feature plan "<goal>" [--for <brief>]   the Planner proposes the interfaces, the phases and the tasks; the code gates check
  krudo feature list                           every design, with its state and its next step; no model
  krudo feature lint <id>                      the code gates again at the head; no model, nothing written
  krudo feature agree <id> shape|tasks         the user agrees the shape, or the tasks; Only the user agrees
  krudo feature review <id>                    the tasks against the agreed shape at the head
  krudo feature import <folder>                bring an OpenSpec change in as a design; no model
  krudo feature assign <id>                    the orchestrator assigns the agreed tasks to the roster; writes tasks.md and the assigned decision`,

  agents: `krudo agents — who is on the roster

  krudo agents list                           every agent file under krudo/agents/, and every one it cannot read; no model
  krudo agents lint                           the one gate of the roster: description, edit glob, skill; no model`,

  change: `krudo change — what changed, and whether it may be agreed

  krudo change open <target>                 gather a diff and run the blocking checks; no model
  krudo change list                          every change, with its state and its next step; no model
  krudo change lint <id>                     the blocking checks again at the head; no model, nothing written
  krudo change review <id>                   what the change does, and where the risks are
  krudo change ask <id> "<question>" --at <path>:<lines>
                                            a question about a passage of the change, answered with citations
  krudo change agree <id>                    the user agrees the change; Only the user agrees
  krudo change reject <id> --reason "<why>"  the user rejects the change, saying why`,

  inbox: `krudo inbox — what is waiting on the user

  krudo inbox list              one screen of everything waiting on the user, each row with its next step;
                                below the rows, the first-pass approval rate per noun`
}

// ---------------------------------------------------------------------------
// Routing policy helpers (unchanged from before)
// ---------------------------------------------------------------------------

const daemonOff = (): boolean =>
  process.env['KRUDO_DAEMON'] === 'off' ||
  process.env['CI'] !== undefined ||
  process.env['VITEST'] !== undefined ||
  process.env['KRUDO_SESSION'] !== undefined

/**
 * Prints the one-line daemon notice to stderr, at most once per process.
 *
 * A stale daemon keeps serving old results after source edits, and nothing
 * tells the user why; the notice makes the door visible (KRUDO_DAEMON=off).
 * Non-TTY sessions — CI, pipes, tests — print nothing.
 */
export const showDaemonNotice = (
  stderr: {
    isTTY?: boolean | undefined
    write: (s: string) => void
  } = process.stderr
): boolean => {
  if (process.env['KRUDO_DAEMON_SHOWN'] !== undefined) return false
  if (!stderr.isTTY) return false
  process.env['KRUDO_DAEMON_SHOWN'] = '1'
  stderr.write('krudo: running via daemon — set KRUDO_DAEMON=off to bypass\n')
  return true
}

export const route = async (name: string, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  const verb = verbs[name]
  if (verb === undefined) {
    return runInProcess(name, args, cwd)
  }

  const policy = verb.daemon ?? 'prefer'
  const socket = defaultSocket()

  if (daemonOff() || policy === undefined) {
    return runInProcess(name, args, cwd)
  }

  if (policy === 'prefer') {
    try {
      const response = await call(
        { id: Date.now(), verb: name, args: [...args], cwd, context: daemonContext() },
        { socket, connectTimeoutMs: 300 }
      )
      const isJson = args.includes('--json')
      const code = emitResponse(response, isJson)
      showDaemonNotice()
      return code
    } catch {
      return runInProcess(name, args, cwd)
    }
  }

  if (policy === 'start') {
    const krudoBin = process.argv[1] ?? 'krudo'
    const ready = await ensureDaemon({ socket, krudoBin })
    if (!ready) {
      err(`krudo: could not start daemon; running ${name} in process`)
    }
    if (ready) {
      try {
        const response = await call(
          { id: Date.now(), verb: name, args: [...args], cwd, context: daemonContext() },
          { socket }
        )
        const isJson = args.includes('--json')
        const code = emitResponse(response, isJson)
        showDaemonNotice()
        return code
      } catch (error) {
        err(`krudo: daemon call failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return runInProcess(name, args, cwd)
  }

  return runInProcess(name, args, cwd)
}

const runInProcess = async (name: string, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  const verb = verbs[name]
  if (verb === undefined) return 2
  try {
    const result = await verb.run(args, cwd)
    const isJson = args.includes('--json')
    return emit(result, isJson)
  } catch (error) {
    if (error instanceof UsageError) {
      err(`krudo: ${error.message}`)
      return 2
    }
    err(`krudo: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

/**
 * Prints a daemon response the way the command line would have printed the
 * verb's own result. Both doors must share one formatter, so this delegates
 * to `emit`; `isJson` is derived from the verb's args at the call site.
 *
 * The error path is fixed behaviour: when `--json` is given and the verb
 * failed non-fatally (exit 1) with no result to serialise — undefined, null,
 * or an object with no keys — the wrapped `{ error: ... }` shape is printed
 * instead of a bare `null` or `{}`. A machine reading the wire must be able
 * to tell a failure from an empty success.
 *
 * A usage error, exit 2, prints its diagnostics and leaves stdout empty on
 * both doors, so a caller parsing stdout on success never reads a phantom
 * result.
 */
export const emitResponse = (
  response: {
    exit: 0 | 1 | 2
    result: unknown
    text: string
    diagnostics: ReadonlyArray<string>
  },
  isJson: boolean
): number => {
  const empty =
    response.result === undefined ||
    response.result === null ||
    (typeof response.result === 'object' &&
      !Array.isArray(response.result) &&
      Object.keys(response.result).length === 0)
  if (isJson && response.exit === 1 && empty) {
    const message = response.text !== '' ? response.text : response.diagnostics.join('\n')
    out(JSON.stringify({ error: message }, null, 2))
    return response.exit
  }
  return emit(response, isJson)
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** The CLI's entry: routes to a command and resolves to the process exit code. */
export const main = async (argv: ReadonlyArray<string>, cwd: string = process.cwd()): Promise<number> => {
  const [first, second, ...rest] = argv

  // No arguments or global help
  if (first === undefined || first === '--help' || first === '-h') {
    out(mainHelp)
    return 0
  }

  // The version of this package
  if (first === '--version' || first === '-v') {
    out(`krudo ${version}`)
    return 0
  }

  // `krudo help` — show main help or a specific group/command's help
  if (first === 'help') {
    if (second === undefined) {
      out(mainHelp)
      return 0
    }
    // `krudo help <group>` — show the group's summary
    const gh = groupHelp[second]
    if (gh !== undefined) {
      out(gh)
      return 0
    }
    // `krudo help <group> <subcommand>` — show the specific command's help
    const thirdAndRest = rest[0]
    const twoWordKey = thirdAndRest !== undefined ? `${second} ${thirdAndRest}` : undefined
    const entry = twoWordKey !== undefined ? dispatch.get(twoWordKey) : undefined
    if (entry !== undefined) {
      out(entry.cmd.help)
      return 0
    }
    // `krudo help <group>` where group is unknown — try as single-word command
    const flatEntry = dispatch.get(second)
    if (flatEntry !== undefined) {
      out(flatEntry.cmd.help)
      return 0
    }
    err(`krudo: unknown command "${second}"\n\n${mainHelp}`)
    return 2
  }

  // Flat shortcuts: `krudo run` and `krudo done`
  if (first === 'run' || first === 'done') {
    const entry = dispatch.get(first)!
    const args = second !== undefined ? [second, ...rest] : []
    const [own] = splitAt(args)
    if (own.includes('--help') || own.includes('-h')) {
      out(entry.cmd.help)
      return 0
    }
    return dispatchEntry(entry, args, cwd)
  }

  // Group commands: `krudo <group> <subcommand> [args]`
  // A group name alone shows the group help
  if (second === undefined || second === '--help' || second === '-h') {
    const gh = groupHelp[first]
    if (gh !== undefined) {
      out(gh)
      return 0
    }
    // Not a known group — could be `krudo brief "<text>"` where first='brief' and second is the text
    // Falls through to two-word dispatch below if first is a valid group token
  }

  // Try two-word dispatch: `krudo <first> <second>`
  const twoWordKey = second !== undefined ? `${first} ${second}` : undefined
  if (twoWordKey !== undefined) {
    const entry = dispatch.get(twoWordKey)
    if (entry !== undefined) {
      const args = [...rest]
      const [own] = splitAt(args)
      if (own.includes('--help') || own.includes('-h')) {
        out(entry.cmd.help)
        return 0
      }
      return dispatchEntry(entry, args, cwd)
    }
  }

  // `krudo brief "<text>"` — first='brief', second is the text to open a brief with.
  // Any `krudo brief <token>` where token is NOT a known subcommand routes to briefCmd.
  if (first === 'brief' && second !== undefined) {
    const args = [second, ...rest]
    const [own] = splitAt(args)
    if (own.includes('--help') || own.includes('-h')) {
      out(briefCmd.help)
      return 0
    }
    return dispatchEntry({ verb: 'brief', cmd: briefCmd }, args, cwd)
  }

  // Show group help if first is a known group
  const gh = groupHelp[first]
  if (gh !== undefined) {
    out(gh)
    return 0
  }

  err(`krudo: unknown command "${first}${second !== undefined ? ' ' + second : ''}"\n\n${mainHelp}`)
  return 2
}

/** Runs a dispatch entry through the routing policy. */
const dispatchEntry = async (entry: DispatchEntry, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  try {
    // If the verb exists in the verb registry, route through the daemon policy.
    // Otherwise fall back to the command's own main() — e.g. `run`, `init`, `scaffold`.
    if (verbs[entry.verb] !== undefined) {
      return await route(entry.verb, args, cwd)
    }
    return await entry.cmd.main(args, cwd)
  } catch (error) {
    if (error instanceof UsageError) {
      err(`krudo: ${error.message}\n\n${entry.cmd.help}`)
      return 2
    }
    if (error instanceof CliError) {
      err(`krudo: ${error.message}`)
      return 1
    }
    err(`krudo: ${messageOf(error)}`)
    return 1
  }
}
