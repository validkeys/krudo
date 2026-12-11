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
import { type Verb } from './verb.js'

/** Every command, in the order the main help lists them. */
export const commands: ReadonlyArray<Command> = [claims, codes, scaffold, config, lint, run, done, init, guard, agree]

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
  [agreeVerb.name]: agreeVerb
}

const mainHelp = `krudo: the claims a codebase makes, and whether they hold

Usage:
  krudo <command> [options]

Commands:
${commands.map((command) => `  ${command.name.padEnd(9)}${command.summary}`).join('\n')}

Options, for every command:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --json         Print JSON instead of text
  -h, --help     Show what a command does

Scope: from inside a package, that package; anywhere else, every package.
Exit codes: 0 when all is well, 1 when something needs attention, 2 for a usage error.`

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
