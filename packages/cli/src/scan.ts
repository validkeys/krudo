import { readdirSync } from 'node:fs'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A scan rule that needs no model. */
export type ScanRule = 'skipped-test' | 'stub' | 'sleep' | 'retry' | 'implementation-check' | 'tautology'

/** One rule broken at a specific line. */
export interface Finding {
  readonly rule: ScanRule
  readonly file: string
  /** 1-based line number. */
  readonly line: number
  /** What was found, in plain words. */
  readonly message: string
}

// ---------------------------------------------------------------------------
// Rule patterns
// ---------------------------------------------------------------------------

// Strips a line-comment from text, returning the code part only.
// Comments start with // (outside strings, but we approximate: strip from //).
// This catches `// krudo-stub:` and similar.
const stripLineComment = (line: string): [code: string, comment: string | undefined] => {
  // Find // not inside a string — simple heuristic: find the first //
  // that is not preceded by a string character count making it inside a string.
  // For simplicity: find // and split there.
  const idx = line.indexOf('//')
  if (idx === -1) return [line, undefined]
  return [line.slice(0, idx), line.slice(idx)]
}

/** True when a line (or the previous line) carries a justified krudo-stub or krudo-wait comment. */
const isJustified = (lines: ReadonlyArray<string>, lineIdx: number, kind: 'stub' | 'sleep'): boolean => {
  const marker = kind === 'stub' ? 'krudo-stub:' : 'krudo-wait:'
  const checkLine = (l: string): boolean => {
    const trimmed = l.trim()
    if (!trimmed.includes(marker)) return false
    // The comment must have a non-empty reason after the marker.
    const idx = trimmed.indexOf(marker)
    const after = trimmed.slice(idx + marker.length).trim()
    return after.length > 0
  }

  // Check the current line's own comment.
  const [, comment] = stripLineComment(lines[lineIdx] ?? '')
  if (comment !== undefined && checkLine(comment)) return true

  // Check the line above.
  if (lineIdx > 0 && checkLine(lines[lineIdx - 1] ?? '')) return true

  return false
}

// ---------------------------------------------------------------------------
// Patterns for each rule
// ---------------------------------------------------------------------------

// skipped-test: it.skip, describe.skip, test.skip, test.fixme, skip: true, x-prefixed forms.
const SKIP_PATTERNS = [
  /\bit\.skip\b/,
  /\bdescribe\.skip\b/,
  /\btest\.skip\b/,
  /\btest\.fixme\b/,
  /\bskip:\s*true\b/,
  /\bxtest\b/,
  /\bxit\b/,
  /\bxdescribe\b/
]

// stub: vi.mock, vi.fn, vi.spyOn, jest.*, sinon, nock, stub()
const STUB_PATTERNS = [
  /\bvi\.mock\b/,
  /\bvi\.fn\b/,
  /\bvi\.spyOn\b/,
  /\bjest\.fn\b/,
  /\bjest\.mock\b/,
  /\bjest\.spyOn\b/,
  /\bsinon\b/,
  /\b\.stub\(\)/,
  /\bnock\b/
]

// sleep: Effect.sleep, .sleep(), waitForTimeout, setTimeout
const SLEEP_PATTERNS = [/\bEffect\.sleep\b/, /\b\.sleep\(/, /\bwaitForTimeout\b/, /\bsetTimeout\b/]

// retry: Effect.retry, retries:, .retry(, retry: ...
const RETRY_PATTERNS = [/\bEffect\.retry\b/, /\bretries\s*:/, /\bretries\s*=\s*\d/, /\b\.retry\(/, /\bretry\s*:/]

// implementation-check: SQL text or query calls, mock assertion (.toHaveBeenCalled)
const IMPL_PATTERNS = [
  /\bSELECT\b/,
  /\bINSERT\b/,
  /\bUPDATE\b/,
  /\bDELETE FROM\b/,
  /\.toHaveBeenCalled/,
  /\.toHaveBeenCalledWith/,
  /\.toHaveBeenCalledTimes/
]

// tautology: value compared with itself (a, a), expect(true), expect(false)
const TAUTOLOGY_PATTERNS = [
  /\bassert\.\w+\(\s*(\w+)\s*,\s*\1\s*\)/, // assert.equal(x, x)
  /\bexpect\(\s*true\s*\)(?!\.\w)/, // expect(true) with no method call
  /\bexpect\(\s*false\s*\)(?!\.\w)/ // expect(false) with no method call
]

// ---------------------------------------------------------------------------
// Core scan function
// ---------------------------------------------------------------------------

/**
 * Scans a file's text line-by-line for the six foul patterns.
 * Pure — no I/O.
 *
 * Comments are stripped before pattern matching, so a sentence about a stub
 * is not a stub.
 */
export const scan = (file: string, text: string): ReadonlyArray<Finding> => {
  const findings: Array<Finding> = []
  const lines = text.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const lineNum = i + 1
    const [code] = stripLineComment(rawLine)

    const add = (rule: ScanRule, message: string): void => {
      findings.push({ rule, file, line: lineNum, message })
    }

    // skipped-test
    for (const pat of SKIP_PATTERNS) {
      if (pat.test(code)) {
        add('skipped-test', `${rawLine.trim()} — test is skipped`)
        break
      }
    }

    // stub
    for (const pat of STUB_PATTERNS) {
      if (pat.test(code)) {
        if (!isJustified(lines, i, 'stub')) {
          add('stub', `${rawLine.trim()} — stub or mock found`)
        }
        break
      }
    }

    // sleep
    for (const pat of SLEEP_PATTERNS) {
      if (pat.test(code)) {
        if (!isJustified(lines, i, 'sleep')) {
          add('sleep', `${rawLine.trim()} — sleep or wait found`)
        }
        break
      }
    }

    // retry
    for (const pat of RETRY_PATTERNS) {
      if (pat.test(code)) {
        add('retry', `${rawLine.trim()} — retry found`)
        break
      }
    }

    // implementation-check
    for (const pat of IMPL_PATTERNS) {
      if (pat.test(code)) {
        add('implementation-check', `${rawLine.trim()} — asserts on the implementation`)
        break
      }
    }

    // tautology
    for (const pat of TAUTOLOGY_PATTERNS) {
      if (pat.test(code)) {
        add('tautology', `${rawLine.trim()} — assertion that cannot fail`)
        break
      }
    }
  }

  return findings
}

// ---------------------------------------------------------------------------
// testingLayerFiles
// ---------------------------------------------------------------------------

/** Recursively collect .ts files from a directory (non-recursive by default). */
const collectTs = (dir: string): Array<string> => {
  const results: Array<string> = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...collectTs(path))
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        results.push(path)
      }
    }
  } catch {
    // Directory not found or not readable.
  }
  return results
}

/**
 * Returns the files of the testing layer for a package.
 *
 * The testing layer is:
 * - The claim files (as claimFiles already finds them).
 * - All .ts files under `krudo/executors/`.
 * - `krudo/env.ts`.
 *
 * The application code (src/) is not part of the testing layer.
 */
export const testingLayerFiles = (pkgPath: string): ReadonlyArray<string> => {
  const files: Array<string> = []

  // Claim files — synchronous version of claimFiles.
  const krudoDir = join(pkgPath, 'krudo')
  try {
    for (const entry of readdirSync(krudoDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        files.push(join(krudoDir, entry.name))
      }
    }
  } catch {
    // krudo/ not found.
  }

  // Files under krudo/executors/.
  const executorsDir = join(krudoDir, 'executors')
  files.push(...collectTs(executorsDir).filter((f) => !f.endsWith('.d.ts')))

  // Deduplicate, sort.
  return [...new Set(files)].sort()
}
