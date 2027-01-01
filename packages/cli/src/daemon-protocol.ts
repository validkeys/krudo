import type { VerbContext } from './verb.js'

/**
 * A call from a client to the daemon or session. The verb and args travel as
 * they arrived from the command line; the verb parses them itself, as every
 * verb does, so the daemon and session need no knowledge of their flags.
 */
export interface Request {
  /** A number the caller chooses; echoed back in the Response so it can pair responses with requests. */
  readonly id: number
  /** The verb's name in the verb registry. */
  readonly verb: string
  /** The arguments after the command name, as strings. The verb parses them. */
  readonly args: ReadonlyArray<string>
  /** The working directory of the caller. */
  readonly cwd: string
  /**
   * The caller's context, as far as the door knows it. Undefined is taken for
   * an agent's call: the session cannot verify that an undeclared caller is
   * human, so a terminal caller must send `{ channel: 'terminal' }`
   * explicitly (the honest CLI does, via daemonContext).
   *
   * The session never puts a question to the user, so it does not take a
   * context that carries `agreedBy` on its word: such a call runs as an
   * agent's, whatever it claims, and the verb's own gate refuses it.
   */
  readonly context?: VerbContext | undefined
}

/**
 * A reply from the daemon or session to a client. Mirrors VerbResult but adds
 * routing metadata the caller needs.
 */
export interface Response {
  /** Echoes the Request's id. */
  readonly id: number
  /** Process exit code: 0 for success, 1 for a non-fatal failure, 2 for a usage error. */
  readonly exit: 0 | 1 | 2
  /** The JSON-serialisable result that --json would print. */
  readonly result: unknown
  /** The human-readable text that the command prints without --json. */
  readonly text: string
  /** Diagnostic lines for stderr. */
  readonly diagnostics: ReadonlyArray<string>
  /**
   * True when the session answered from claims it already held — no file
   * changed between this request and the previous one.
   */
  readonly cached: boolean
}

/**
 * Encodes a message to a single line of JSON followed by exactly one newline.
 * A message never holds a newline of its own, so one line is one message.
 */
export const encode = (message: Request | Response): string => JSON.stringify(message) + '\n'

/**
 * Decodes one line from the wire. Returns the Request or Response it carries,
 * or undefined when the line is empty, is not JSON, or has no id.
 */
export const decode = (line: string): Request | Response | undefined => {
  if (line.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  if (typeof (parsed as Record<string, unknown>)['id'] !== 'number') return undefined
  return parsed as Request | Response
}

/**
 * Returns true when the message is a Request.
 * A Request has a `verb` field; a Response has an `exit` field.
 */
export const isRequest = (message: Request | Response): message is Request =>
  'verb' in message && typeof (message as Request).verb === 'string'
