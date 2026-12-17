import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Index } from './claims.js'
import { err } from './command.js'
import { readLatest, type EvidenceFile } from './evidence.js'
import { assess } from './lint.js'

// ---------------------------------------------------------------------------
// The proof: run the tests and read what they showed
// ---------------------------------------------------------------------------

/** What one run of one claim at one boundary showed. */
export interface RunRecord {
  /** The claim's stable dot-path id, e.g. `shopping-cart.i-can-add-a-product`. */
  readonly id?: string | undefined
  /** The claim's code, or its dot-path id when it has no code. */
  readonly code: string
  readonly boundary: string
  /** Whether the real run passed. */
  readonly passed: boolean
  /** True for the run with act replaced by a no-op. */
  readonly vacuous: boolean
}

/** The lint of the claims as lines: what must be fixed, and what is worth a look. */
export interface LintLines {
  readonly errors: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

/**
 * The krudo binary to run: the one beside this file when it is there, which it
 * is both in a checkout and in an installed package; else this process.
 */
const krudoBinary = (): string => {
  const beside = join(fileURLToPath(import.meta.url), '..', '..', 'bin', 'krudo.mjs')
  if (existsSync(beside)) return beside
  const invoked = process.argv[1] ?? ''
  return basename(invoked).startsWith('krudo') ? invoked : beside
}

/** What the evidence of one run showed, record by record. */
export const shownBy = (evidence: EvidenceFile): ReadonlyArray<RunRecord> =>
  evidence.records.map((record) => ({
    id: record.id,
    code: record.code ?? record.id,
    boundary: record.boundary,
    passed: record.status === 'passed',
    vacuous: record.vacuous
  }))

/**
 * Runs the tests through `krudo run` and reads the evidence they recorded.
 *
 * The whole workspace is run, never one claim, because evidence is one file
 * that each run replaces. Nothing is filtered here: a caller sees every
 * record, so it can tell a claim that did not run from one that failed.
 *
 * Returns nothing when the run recorded nothing. The evidence of the run
 * before is never read as if it were this run's.
 */
export const runTests = async (workspaceRoot: string): Promise<ReadonlyArray<RunRecord>> => {
  const before = readLatest(workspaceRoot)?.at
  // Without --json: with it, the runner's own output goes to stderr, which can
  // break evidence collection under spawnSync. KRUDO_DAEMON=off keeps the
  // child from starting or using a daemon.
  const result = spawnSync(process.execPath, [krudoBinary(), 'run'], {
    encoding: 'utf8',
    cwd: workspaceRoot,
    env: { ...process.env, KRUDO_DAEMON: 'off' },
    timeout: 300_000
  })
  if (result.error) err(`krudo: could not start the tests: ${result.error.message}`)
  else if (result.status === null) err(`krudo: the tests timed out or were killed (signal=${result.signal})`)

  const evidence = readLatest(workspaceRoot)
  if (evidence === undefined || evidence.at === before) {
    // The child's own output is the only record of why it recorded nothing (a
    // claim file that could not load, a runner that refused); carry its last
    // lines into the diagnostic so the caller is not left guessing.
    const tail = [result.stdout, result.stderr]
      .filter((s) => s !== null && s.trim().length > 0)
      .join('\n')
      .trimEnd()
      .split('\n')
      .slice(-15)
      .join('\n')
    err(
      tail.length > 0
        ? `krudo: the tests recorded nothing, so nothing is proven by this run\n\nThe runner's last output:\n${tail}`
        : 'krudo: the tests recorded nothing, so nothing is proven by this run'
    )
    return []
  }
  return shownBy(evidence)
}

/**
 * Lints an index as lines. One line per result, in the words of `krudo lint`,
 * and one per claim file that did not load: a file that does not load is not
 * a test, whatever the runner reports for it.
 */
export const lintLines = (indexed: Index): LintLines => {
  const line = (result: { readonly id: string; readonly file: string; readonly message: string }): string =>
    `${result.id} (${result.file}): ${result.message}`
  const results = assess(indexed).results
  return {
    errors: [
      ...indexed.errors.map((error) => `${error.file}: ${error.message}`),
      ...results.filter((r) => r.severity === 'error').map(line)
    ],
    warnings: results.filter((r) => r.severity === 'warn').map(line)
  }
}
