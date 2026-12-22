import type { Language } from './syntax.js'

// ---------------------------------------------------------------------------
// The envelope of every answer that used code facts (F1, F9, F12)
// ---------------------------------------------------------------------------

/** What could and could not be evaluated, for one language. */
export interface Coverage {
  readonly language: Language
  /** Source files of the language that were in scope. */
  readonly files: number
  /** Imports extracted from them. */
  readonly imports: number
  /** Imports placed under the krudo root or kept as an external module. */
  readonly resolved: number
  /** Imports krudo could not place. */
  readonly unresolved: number
  /** Files krudo could not evaluate. Never clean (F9). */
  readonly unverified: number
  /** Files that did not parse cleanly. */
  readonly parseErrors: number
}

/** One source that answered a gate or an evidence question: what, asked what, for which revision, over which facts (F1). */
export interface Source {
  /** What answered: `tree-sitter` for in-process facts, the source's name otherwise. */
  readonly source: string
  /** What was asked of it. */
  readonly query: string
  /** The revision it answered for; `none` when there is no git. */
  readonly revision: string
  /** A digest of the facts it answered from. */
  readonly digest: string
}

/** A file krudo could not evaluate: why, and what would have verified it (F12). */
export interface UnverifiedFile {
  /** The file, relative to the krudo root. */
  readonly path: string
  readonly language: Language
  readonly reason: string
  readonly verifiedBy: string
}

/** The two reasons an import list may be short: a file with either is unverified as a whole (decision 24). */
export const shortListReasons: ReadonlyArray<string> = ['an import names no module', 'parse error']

/** `1 file` or `3 files`; `1 import` or `3 imports`. */
export const count = (n: number, noun: 'file' | 'import' | 'violation'): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/**
 * The coverage line (A5, F9): one clause per language, saying what was
 * resolved and what was not. A language whose unverified files all share one
 * reason names it, so the line alone says what krudo could not check.
 */
export const coverageLine = (
  coverage: ReadonlyArray<Coverage>,
  unverified: ReadonlyArray<UnverifiedFile> = []
): string => {
  const clause = (c: Coverage): string => {
    const reasons = new Set(unverified.filter((u) => u.language === c.language).map((u) => u.reason))
    const why = c.unverified > 0 && reasons.size === 1 ? ` (${[...reasons][0]})` : ''
    const parts: Array<string> = []
    if (c.resolved > 0) parts.push(`${c.language} ${count(c.resolved, 'import')} resolved`)
    if (c.unresolved > 0) parts.push(`${count(c.unresolved, 'import')} unresolved`)
    if (c.unverified > 0) parts.push(`${count(c.unverified, 'file')} unverified${why}`)
    // A file whose parse error sits after a whole import list is evaluated; this says its grammar could not read all of it.
    // Only an error made the list short here: an import that names no module has no error to count.
    const notWhole = unverified.filter((u) => u.language === c.language && u.reason === 'parse error').length
    if (c.parseErrors > notWhole)
      parts.push(`${count(c.parseErrors - notWhole, 'file')} with a parse error after their imports`)
    if (parts.length === 0) parts.push(`${c.language} ${count(c.files, 'file')} read`)
    // A clause that never named its language would be unreadable beside the others.
    return parts[0]!.startsWith(`${c.language} `) ? parts.join(', ') : `${c.language} ${parts.join(', ')}`
  }
  return coverage.map(clause).join(' · ')
}
