import type { ReactElement } from 'react'
import { renderToString } from 'ink'
import { err, out } from './command.js'

/**
 * How a call came in. The command line leaves every field unset; the MCP door
 * (m10) and the daemon (m4) set them so agents can be identified and their
 * answers attributed correctly.
 */
export interface VerbContext {
  /**
   * The channel through which the call arrived.
   * `terminal` for a human at the command line; `agent` for a call through the
   * daemon or the MCP door.
   */
  readonly channel?: 'terminal' | 'agent' | undefined
  /**
   * When the harness itself put a question to the user and the user answered
   * through it (elicitation), this is `'elicitation'`. It distinguishes the
   * user's word from the main agent's word when both travel through the same
   * door.
   */
  readonly agreedBy?: 'elicitation' | undefined
}

/**
 * What a verb returns. `R` is the JSON-serialisable result that `--json`
 * prints. The daemon and the MCP door return this directly; the CLI
 * serialises it through `emit`.
 */
export interface VerbResult<R> {
  /** The process exit code: 0 for success, 1 for a non-fatal failure, 2 for a usage error. */
  readonly exit: 0 | 1 | 2
  /** The JSON that `--json` prints. */
  readonly result: R
  /**
   * The human-readable text that the command prints without `--json`.
   * Either a plain string (legacy) or an Ink ReactElement.
   */
  readonly text: string | ReactElement
  /**
   * Lines for stderr. They are never part of `result`, so stdout stays
   * machine-parseable. The CLI prints them before the result.
   */
  readonly diagnostics: ReadonlyArray<string>
}

/**
 * One verb. Each command exports one. The daemon and the MCP door call `run`
 * directly; the CLI calls it and passes the result to `emit`.
 *
 * `args` are the arguments after the command name, exactly as they arrived.
 * A verb parses them itself — through `parse` from `command.ts` for the shared
 * options, through `parseArgs` for its own flags. That way a door needs to
 * know nothing about a verb's flags.
 */
export interface Verb<R> {
  /** The command name, matching the `Command.name` it belongs to. */
  readonly name: string
  /**
   * Run the verb. `args` are the raw strings after the command name; `cwd` is
   * the working directory; `context` is supplied by non-CLI callers.
   */
  readonly run: (args: ReadonlyArray<string>, cwd: string, context?: VerbContext) => Promise<VerbResult<R>>
  /**
   * How to route this verb through the daemon.
   * - `'prefer'` (default): use the daemon when its socket is there; fall back
   *   to in-process when it is not answering.
   * - `'start'`: start the daemon when it is not running, then use it.
   * - Absent or `undefined`: run in process only, never through the daemon.
   */
  readonly daemon?: 'prefer' | 'start' | undefined
}

/**
 * Render an Ink element to a plain string via Ink's static renderer.
 * Safe to call in any context — no TTY required, no event loop held open.
 */
export const inkToString = (element: ReactElement): string => renderToString(element)

/**
 * Print a verb result and return the exit code. Diagnostics go to stderr first
 * so stdout stays parseable; the result follows on stdout. When `json` is true
 * the result is printed as two-space-indented JSON; otherwise the text is used.
 *
 * When `text` is a ReactElement it is rendered to a string via Ink's static
 * renderer — ANSI styles are included only when stdout is a TTY. The JSON
 * and daemon/MCP paths are unaffected.
 *
 * A text block of more than one line gets a blank line of its own before it,
 * so it never sits flush against the prompt or the output before it.
 */
export const emit = <A>(answer: VerbResult<A>, json: boolean): number => {
  for (const line of answer.diagnostics) err(line)
  if (json) {
    out(JSON.stringify(answer.result, null, 2))
  } else {
    const text = typeof answer.text === 'string' ? answer.text : inkToString(answer.text)
    if (text !== '') out(text.includes('\n') ? `\n${text}` : text)
  }
  return answer.exit
}
