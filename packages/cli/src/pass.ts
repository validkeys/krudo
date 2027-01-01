import { readFileSync } from 'node:fs'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One item to pass over: which item number, and why. */
export interface PassItem {
  readonly n: number
  readonly reason: string
}

/** The items with their reasons, or why the counts cannot pair. */
export type PassPairing =
  { readonly ok: true; readonly items: ReadonlyArray<PassItem> } | { readonly ok: false; readonly message: string }

/** The trimmed non-empty lines of a reason file, or why it could not be read. */
export type ReasonFile =
  { readonly ok: true; readonly lines: ReadonlyArray<string> } | { readonly ok: false; readonly message: string }

// ---------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------

/**
 * Expands pass token(s) to a deduplicated sorted array of item numbers.
 * Accepts: repeated flags already collected as an array, comma-separated values,
 * and range syntax (e.g. "1-3" → [1, 2, 3]).
 */
export const expandPass = (tokens: ReadonlyArray<string>): number[] => {
  const result = new Set<number>()
  for (const token of tokens) {
    for (const part of token.split(',')) {
      const trimmed = part.trim()
      if (trimmed === '') continue
      const range = /^(\d+)-(\d+)$/.exec(trimmed)
      if (range !== null) {
        const lo = Number(range[1])
        const hi = Number(range[2])
        for (let i = lo; i <= hi; i++) result.add(i)
      } else {
        const n = Number(trimmed)
        if (!Number.isNaN(n)) result.add(n)
      }
    }
  }
  return [...result].sort((a, b) => a - b)
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

/**
 * Pairs the raw --pass tokens with their reasons, one reason per item, or says why they cannot pair.
 * Each token expands through the same comma/range logic, deduplicated and ascending within the token,
 * in the order the tokens were given. The file's lines replace the command line's reasons when given.
 */
export const pairPass = (
  tokens: ReadonlyArray<string>,
  reasons: ReadonlyArray<string>,
  fileLines: ReadonlyArray<string> | undefined
): PassPairing => {
  if (tokens.length === 0) return { ok: true, items: [] }

  // One list for every rule below, so the file and the flag never pair twice.
  const list = fileLines ?? reasons

  const items: PassItem[] = []
  for (const token of tokens) {
    for (const n of expandPass([token])) items.push({ n, reason: '' })
  }

  // One reason spares the user repeating it: every item carries it.
  if (list.length === 1) {
    const reason = list[0]!
    return { ok: true, items: items.map((item) => ({ ...item, reason })) }
  }

  // Token by token: a range inside one token shares that token's reason.
  if (list.length === tokens.length) {
    const paired: PassItem[] = []
    for (let t = 0; t < tokens.length; t++) {
      const reason = list[t]!
      for (const n of expandPass([tokens[t]!])) paired.push({ n, reason })
    }
    return { ok: true, items: paired }
  }

  // One line per item, whatever the token shapes.
  if (list.length === items.length) {
    return { ok: true, items: items.map((item, i) => ({ ...item, reason: list[i]! })) }
  }

  const base =
    `cannot pair ${tokens.length} --pass with ${list.length} --reason for ${items.length} item(s): ` +
    'give one --reason for all items, one --reason per --pass, or --reason-file with one line per item'
  // With no reason at all there is nothing to write into the ledger; say so outright.
  return { ok: false, message: list.length === 0 ? `${base}; a --reason is required` : base }
}

/**
 * A reason that says nothing: one word of assent, or fewer than three words.
 * A pass-over is the user taking responsibility for an open item, so the
 * reason must be a sentence.
 */
export const vacuousReason = (reason: string): boolean =>
  /^(ok|fine|minor|acknowledged|noted|yes|done)\.?$/i.test(reason.trim()) ||
  reason
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '').length < 3

/**
 * Reads a --reason-file: the trimmed non-empty lines of `path`, in order,
 * or why the file could not be read.
 */
export const readReasonFile = (path: string): ReasonFile => {
  try {
    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    return { ok: true, lines }
  } catch (e) {
    return { ok: false, message: `cannot read --reason-file ${path}: ${e instanceof Error ? e.message : String(e)}` }
  }
}
