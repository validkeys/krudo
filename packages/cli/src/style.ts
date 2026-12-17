/**
 * Terminal styling for krudo's console output: colour, used sparingly, to
 * help the eye tell headings, commands, explanations and outcomes apart.
 *
 * Colour is applied only when the output can show it: a terminal for stdout.
 * When the output is piped, captured, or returned through the daemon and the
 * MCP door, the helpers return the text untouched — byte for byte what they
 * returned before, so parsers and tests see plain text. `NO_COLOR` turns
 * colour off everywhere; `FORCE_COLOR` turns it on even without a terminal.
 */

/** True when colour may be applied to stdout right now. */
export const coloursOn = (): boolean => {
  if (process.env['NO_COLOR'] !== undefined) return false
  if (process.env['FORCE_COLOR'] !== undefined) return true
  return process.stdout?.isTTY === true
}

const wrap = (open: string, close: string, text: string): string => (coloursOn() ? `${open}${text}${close}` : text)

/** A heading line: the few words that name what just happened. */
export const head = (text: string): string => wrap('\x1b[1m', '\x1b[22m', text)

/** Quiet text: labels, bookkeeping, detail the eye can skip. */
export const quiet = (text: string): string => wrap('\x1b[2m', '\x1b[22m', text)

/** A command to run: the thing the user copies. */
export const cmd = (text: string): string => wrap('\x1b[36m', '\x1b[39m', text)

/** A good outcome. */
export const good = (text: string): string => wrap('\x1b[32m', '\x1b[39m', text)

/** A caution: a note worth noticing, a gap, a state waiting on the user. */
export const caution = (text: string): string => wrap('\x1b[33m', '\x1b[39m', text)

/** A failure: refusal reasons, errors. */
export const bad = (text: string): string => wrap('\x1b[31m', '\x1b[39m', text)
