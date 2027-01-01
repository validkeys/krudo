import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Evidence } from '@krudo/core'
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
  /**
   * The executor slot the record came from: its position among the claim's
   * registrations. Absent in records from deps written before slots existed;
   * readers fall back to 0.
   */
  readonly executorIndex?: number | undefined
  /** Whether the real run passed. */
  readonly passed: boolean
  /** True for the run with act replaced by a no-op. */
  readonly vacuous: boolean
  /**
   * The runner's own verdict for the record, as the evidence wrote it:
   * `todo` and `skipped` are intentional non-runs the project agreed to, not
   * failures. Kept so the refactor green gate can follow `krudo done` and not
   * block on them. A record is never `vacuous`: that rides the boolean.
   */
  readonly status: Evidence['status']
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
    executorIndex: record.executorIndex,
    passed: record.status === 'passed',
    vacuous: record.vacuous,
    status: record.status
  }))

/**
 * Runs the tests through `krudo run` and reads the evidence they recorded.
 *
 * When `codes` is provided only the claims with those codes are run; this is
 * used by `krudo generate` so the gate checks only the newly placed tests
 * rather than the full suite.
 *
 * The whole workspace is otherwise run, never one claim, because evidence is
 * one file that each run replaces. Nothing is filtered here: a caller sees
 * every record, so it can tell a claim that did not run from one that failed.
 *
 * The child's stdout and stderr are streamed live to process.stderr so the
 * user sees test progress as it happens. Evidence is read after the child
 * exits.
 *
 * Returns nothing when the run recorded nothing. The evidence of the run
 * before is never read as if it were this run's.
 */
export const runTests = (workspaceRoot: string, codes?: ReadonlyArray<string>): Promise<ReadonlyArray<RunRecord>> => {
  return new Promise((resolve) => {
    const before = readLatest(workspaceRoot)?.at
    const env: NodeJS.ProcessEnv = { ...process.env, KRUDO_DAEMON: 'off' }
    if (codes && codes.length > 0) env.KRUDO_CODES = codes.join(',')
    // Stream child output to process.stderr so the user sees progress live.
    // KRUDO_DAEMON=off keeps the child from starting or using a daemon.
    const child = spawn(process.execPath, [krudoBinary(), 'run'], {
      cwd: workspaceRoot,
      env,
      timeout: 300_000
    })

    child.stdout.on('data', (chunk: Buffer) => process.stderr.write(chunk))
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))

    child.on('error', (error) => {
      err(`krudo: could not start the tests: ${error.message}`)
      resolve([])
    })

    child.on('close', (code, signal) => {
      if (code === null && signal !== null) {
        err(`krudo: the tests timed out or were killed (signal=${signal})`)
      }

      const evidence = readLatest(workspaceRoot)
      if (evidence === undefined || evidence.at === before) {
        // The child's output was already streamed live; just say nothing was recorded.
        err('krudo: the tests recorded nothing, so nothing is proven by this run')
        resolve([])
        return
      }
      resolve(shownBy(evidence))
    })
  })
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
