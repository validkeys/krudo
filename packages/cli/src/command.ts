import { parseArgs } from 'node:util'
import { Data, Effect } from 'effect'
import { bad, coloursOn } from './style.js'

/**
 * What a command is. `index.ts` routes to one; each command lives in its own file.
 */
export interface Command {
  readonly name: string
  /** One line, shown in the main help. */
  readonly summary: string
  /** What `krudo <name> --help` prints. */
  readonly help: string
  /** Handles the arguments after the command name and resolves to the process exit code. */
  readonly main: (args: ReadonlyArray<string>, cwd: string) => Promise<number>
}

/** The options every command shares, plus its positional arguments. */
export interface ParsedArgs {
  /** `--root`: the krudo root, when given. */
  readonly root: string | undefined
  /** `--json`: print JSON instead of text. */
  readonly json: boolean
  readonly positionals: ReadonlyArray<string>
}

/** A flag krudo does not know, or one used wrongly. The exit code for it is 2. */
export class UsageError extends Data.TaggedError('UsageError')<{
  readonly message: string
}> {}

/** An effect that failed on the way. The exit code for it is 1. */
export class CliError extends Data.TaggedError('CliError')<{
  readonly message: string
}> {}

const options = {
  root: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }
} as const

/** Parses the shared options. Accepts `-h` and `--help`, which the dispatcher answers itself. */
export const parse = (args: ReadonlyArray<string>): ParsedArgs => {
  try {
    const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options })
    return { root: values.root, json: values.json ?? false, positionals }
  } catch (error) {
    throw new UsageError({ message: error instanceof Error ? error.message : String(error) })
  }
}

/** Writes a result to stdout. Diagnostics go to stderr, so stdout stays parseable. */
export const out = (text: string): void => {
  process.stdout.write(text + '\n')
}

/** Writes a diagnostic to stderr. */
export const err = (text: string): void => {
  // The krudo: prefix in red when the terminal can show it: a diagnostic
  // should be findable in a scroll of output.
  const styled = coloursOn() && text.startsWith('krudo:') ? `${bad('krudo:')}${text.slice('krudo:'.length)}` : text
  process.stderr.write(styled + '\n')
}

/** Runs an effect, turning its error into a rejected `CliError` for the dispatcher to report. */
export const runEffect = <A>(effect: Effect.Effect<A, { readonly message: string }>): Promise<A> =>
  Effect.runPromise(Effect.mapError(effect, (error) => new CliError({ message: error.message })))

/** The first line of an error, with its type when it is not an `Error`. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? (error.message.split('\n')[0] ?? error.message) : String(error)

/** A command's own arguments, and what follows a `--`: for `run`, the test command to run. */
export const splitAt = (args: ReadonlyArray<string>): [ReadonlyArray<string>, ReadonlyArray<string>] => {
  const at = args.indexOf('--')
  return at === -1 ? [args, []] : [args.slice(0, at), args.slice(at + 1)]
}
