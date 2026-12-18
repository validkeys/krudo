import { type Command, CliError, err, messageOf, out, splitAt, UsageError } from './command.js'
import { claims, claimsVerb } from './claims.js'
import { codes } from './codes.js'
import { config } from './config.js'
import { done, doneVerb } from './done.js'
import { guard, guardVerb } from './guard.js'
import { agree, agreeVerb } from './agree.js'
import { init } from './init.js'
import { lint, lintVerb } from './lint.js'
import { run } from './run.js'
import { scaffold } from './scaffold.js'
import { up } from './up.js'
import { briefCmd, briefVerb } from './brief.js'
import { answerCmd, answerVerb } from './answer.js'
import { briefsVerb, makeBriefs } from './briefs.js'
import { generateDeps, generateVerb, makeGenerate } from './generate.js'
import { gaps, gapsVerb } from './gaps.js'
import { healDeps, healVerb, makeHeal } from './heal.js'
import { review, reviewVerb } from './review.js'
import { makeAi } from './ai.js'
import { makeMcp } from './mcp.js'
import { examplesCmd, examplesVerb } from './examples.js'
import { emit, inkToString, type Verb, type VerbContext } from './verb.js'
import { call, defaultSocket, ensureDaemon } from './daemon.js'

// The commands and the verbs share one set of deps each, so the command line
// proves a test the same way the daemon and the MCP door do.

const generateCmd: Command = makeGenerate(generateDeps).cmd
const healCmd: Command = makeHeal(healDeps).cmd
const briefsCmd: Command = makeBriefs().cmd
const { cmd: aiCmd, checkVerb: aiCheckVerb, setupRulesVerb: aiSetupRulesVerb } = makeAi()

/**
 * The verbs the daemon and the MCP door call directly. Each verb takes the
 * raw arguments after the command name, parses them itself, and returns a
 * result that every door can format the same way. All three doors answer the
 * same verb, so the output is identical wherever the call came from.
 */
export const verbs: Readonly<Record<string, Verb<unknown>>> = {
  [claimsVerb.name]: claimsVerb,
  [lintVerb.name]: lintVerb,
  [doneVerb.name]: doneVerb,
  [guardVerb.name]: guardVerb,
  [briefVerb.name]: briefVerb,
  [briefsVerb.name]: briefsVerb,
  [answerVerb.name]: answerVerb,
  [agreeVerb.name]: agreeVerb,
  [generateVerb.name]: generateVerb,
  [gapsVerb.name]: gapsVerb,
  [healVerb.name]: healVerb,
  [reviewVerb.name]: reviewVerb,
  [aiCheckVerb.name]: aiCheckVerb as Verb<unknown>,
  [aiSetupRulesVerb.name]: aiSetupRulesVerb as Verb<unknown>,
  [examplesVerb.name]: examplesVerb as Verb<unknown>
}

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
  const verb = verbs[name]
  if (verb === undefined) {
    return {
      exit: 2,
      result: {},
      text: `krudo: unknown verb "${name}"`,
      diagnostics: [`krudo: unknown verb "${name}"`]
    }
  }
  try {
    const r = await verb.run(args, cwd, context)
    // Serialize ReactElement text to plain string before sending over the wire
    // (daemon protocol and MCP door expect a string, not a React element).
    const text = typeof r.text === 'string' ? r.text : inkToString(r.text)
    return { exit: r.exit, result: r.result, text, diagnostics: r.diagnostics }
  } catch (error) {
    const message = error instanceof UsageError ? error.message : error instanceof Error ? error.message : String(error)
    const exit = error instanceof UsageError ? 2 : 1
    return { exit, result: {}, text: `krudo: ${message}`, diagnostics: [`krudo: ${message}`] }
  }
}

/** The real mcp command (with injected routing). */
const mcpCmd = makeMcp(runVerbByName)

/** Every command, in the order the main help lists them. */
export const commands: ReadonlyArray<Command> = [
  claims,
  codes,
  scaffold,
  config,
  aiCmd,
  lint,
  run,
  done,
  init,
  guard,
  up,
  briefCmd,
  briefsCmd,
  answerCmd,
  agree,
  generateCmd,
  gaps,
  healCmd,
  review,
  examplesCmd,
  mcpCmd
]

const mainHelp = `krudo: the claims a codebase makes, and whether they hold

Start here:
  krudo init                      once per repository, so the agent gets the krudo tools
  krudo brief "<what you want>"   before any code; the user agrees the requirements
  krudo generate <brief>          writes the claims; then build until krudo done passes

Usage:
  krudo <command> [options]

Commands:
${commands.map((command) => `  ${command.name.padEnd(9)}${command.summary}`).join('\n')}

Options, for every command:
  --root <dir>   The krudo root: the one directory a command works on.
                 Default: found upward from the current directory (see Scope)
  --json         Print JSON instead of text
  -h, --help     Show what a command does

Scope: the repository is one unit. krudo keeps one folder, krudo/, at its root,
and every command works there. The root is the nearest directory upward that
uses krudo (a krudo.config.ts, or a krudo/ with an AGENTS.md or a .ts file),
else the one package that uses krudo, else the repository root. So a krudo
folder kept deeper down still works: run the command from inside it. Every
folder directly under examples/ at the repository root is its own krudo root,
before or after it has krudo: a command inside it writes there.
Exit codes: 0 when all is well, 1 when something needs attention, 2 for a usage error.`

// ---------------------------------------------------------------------------
// Routing policy helpers
// ---------------------------------------------------------------------------

/**
 * Returns true when daemon routing is disabled in the current environment.
 * Routing is off when any of these is set: KRUDO_DAEMON=off, CI, VITEST,
 * or KRUDO_SESSION. This prevents CI from starting a daemon, prevents a
 * session from routing back into the daemon, and keeps tests isolated.
 */
const daemonOff = (): boolean =>
  process.env['KRUDO_DAEMON'] === 'off' ||
  process.env['CI'] !== undefined ||
  process.env['VITEST'] !== undefined ||
  process.env['KRUDO_SESSION'] !== undefined

/**
 * Routes one verb call. Applies the verb's `daemon` policy, consulting the
 * environment to decide whether to use the daemon, start one, or run in process.
 *
 * Returns the process exit code.
 *
 * Policy:
 * - `off` environment (CI, VITEST, KRUDO_DAEMON=off, KRUDO_SESSION): always in-process.
 * - `prefer`: try the daemon socket; fall back to in-process when it doesn't answer in 300 ms.
 * - `start`: ensure the daemon is running (start it when missing), then use it;
 *   on failure, log a diagnostic to stderr and run in-process.
 * - absent/undefined: in-process only.
 */
export const route = async (name: string, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  const verb = verbs[name]
  if (verb === undefined) {
    // Unknown verb — let the dispatcher handle it.
    return runInProcess(name, args, cwd)
  }

  const policy = verb.daemon ?? 'prefer'
  const socket = defaultSocket()

  if (daemonOff() || policy === undefined) {
    return runInProcess(name, args, cwd)
  }

  if (policy === 'prefer') {
    // Try the daemon; fall back to in-process when it doesn't answer.
    try {
      const response = await call(
        { id: Date.now(), verb: name, args: [...args], cwd },
        { socket, connectTimeoutMs: 300 }
      )
      return emitResponse(response)
    } catch {
      // Daemon not available — run in process.
      return runInProcess(name, args, cwd)
    }
  }

  if (policy === 'start') {
    // Start the daemon if necessary.
    const krudoBin = process.argv[1] ?? 'krudo'
    const ready = await ensureDaemon({ socket, krudoBin })
    if (!ready) {
      err(`krudo: could not start daemon; running ${name} in process`)
    }
    if (ready) {
      try {
        const response = await call({ id: Date.now(), verb: name, args: [...args], cwd }, { socket })
        return emitResponse(response)
      } catch (error) {
        err(`krudo: daemon call failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return runInProcess(name, args, cwd)
  }

  return runInProcess(name, args, cwd)
}

/** Runs a verb in this process and returns the exit code. */
const runInProcess = async (name: string, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  const verb = verbs[name]
  if (verb === undefined) return 2 // Should not happen; dispatcher catches unknown commands.
  try {
    const result = await verb.run(args, cwd)
    // Parse --json from the args to decide how to emit.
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

/** Emits a Response (from the daemon or a session) and returns its exit code. */
const emitResponse = (response: {
  exit: 0 | 1 | 2
  result: unknown
  text: string
  diagnostics: ReadonlyArray<string>
}): number => {
  for (const line of response.diagnostics) err(line)
  // We always have both json and text; check if the original args had --json.
  // Since we're in emitResponse, the caller already chose whether to pass --json.
  // We'll emit as JSON if result is non-trivial, text otherwise.
  // The simplest: emit text (which is what the verb wrote); if empty, emit JSON.
  if (response.text !== '') {
    out(response.text)
  } else {
    out(JSON.stringify(response.result, null, 2))
  }
  return response.exit
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** The CLI's entry: routes to a command and resolves to the process exit code. */
export const main = async (argv: ReadonlyArray<string>, cwd: string = process.cwd()): Promise<number> => {
  const [name, ...rest] = argv
  if (name === undefined || name === '--help' || name === '-h') {
    out(mainHelp)
    return 0
  }
  if (name === 'help') {
    // `krudo help` with no argument: main help.
    if (rest.length === 0) {
      out(mainHelp)
      return 0
    }
    // `krudo help <command>`: show that command's help.
    const target = commands.find((c) => c.name === rest[0])
    if (target === undefined) {
      err(`krudo: unknown command "${rest[0]}"\n\n${mainHelp}`)
      return 2
    }
    out(target.help)
    return 0
  }
  const command = commands.find((c) => c.name === name)
  if (command === undefined) {
    err(`krudo: unknown command "${name}"\n\n${mainHelp}`)
    return 2
  }
  // Help after a "--" belongs to the command being run, not to krudo.
  const [own] = splitAt(rest)
  if (own.includes('--help') || own.includes('-h')) {
    out(command.help)
    return 0
  }
  try {
    return await command.main(rest, cwd)
  } catch (error) {
    if (error instanceof UsageError) {
      err(`krudo: ${error.message}\n\n${command.help}`)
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
