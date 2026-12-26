import { parseArgs } from 'node:util'
import { type Command, err, UsageError, runEffect } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { index } from './claims.js'
import { readLatest } from './evidence.js'
import { judge } from './done.js'
import { makeClaimBrief, type ClaimBriefResult } from './claimbrief.js'
import { good, quiet, bad } from './style.js'

// ---------------------------------------------------------------------------
// ClaimNextResult
// ---------------------------------------------------------------------------

/** The result of `krudo claim next`. */
export interface ClaimNextResult {
  /** Whether there is a next claim to work on. */
  readonly found: boolean
  /** The claim code when found. */
  readonly code?: string | undefined
  /** The full brief for the next claim, when found. */
  readonly brief?: ClaimBriefResult | undefined
  /**
   * When true, the evidence is stale (most unproven claims have never been run).
   * Run `krudo run` to refresh before picking the next claim.
   */
  readonly staleEvidence?: boolean | undefined
  /** Number of never-run claims, when staleEvidence is true. */
  readonly neverRunCount?: number | undefined
  /** Total unproven candidates, when staleEvidence is true. */
  readonly totalCandidates?: number | undefined
}

// ---------------------------------------------------------------------------
// claimNextVerb
// ---------------------------------------------------------------------------

const help = `krudo claim next: find and show the next uncovered claim to work on

Reads existing evidence (no test run) and picks the first claim that is not
fully proven. Constrained claims are prioritised over fulfilled ones, and
failing claims over never-run ones. Emits the full claim brief for the chosen
claim so an agent can start work immediately. No model is called.

Usage:
  krudo claim next [--root <path>] [--json]
  krudo claim next --help

Options:
  --root <path>  The krudo root (resolved relative to the current directory when absent)
  --json         Print JSON instead of text

Exit codes:
  0  A next claim was found and its brief is printed
  1  All claims are proven — nothing left to do
  2  Usage error

Example:
  krudo claim next
  krudo claim next --json`

export const makeClaimNext = (): {
  cmd: Command
  run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<ClaimNextResult>>
} => {
  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<ClaimNextResult>> => {
    let parsed: {
      values: { root?: string; json?: boolean }
      positionals: string[]
    }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' }
        }
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new UsageError({ message: msg })
    }

    // Resolve workspace and load claims.
    const workspace = await runEffect(resolveWorkspace({ start: cwd, root: parsed.values.root }))

    const indexed = await runEffect(index(workspace))
    const evidenceFile = readLatest(workspace.root)
    const verdict = judge(indexed.claims, evidenceFile)

    // Find the next claim to work on.
    // Priority: constrained failing > constrained never-run > fulfilled failing > fulfilled never-run.
    // Skip claims where all failing boundaries are todo (intentionally deferred — no act to write).
    const score = (cv: (typeof verdict.claims)[0]): number => {
      const isConstrained = cv.claim.meta.outcome === 'constrained'
      const hasFailed = cv.registrations.some((r) => r.status === 'failed')
      const neverRun = cv.registrations.length === 0
      // A claim is "done" when all non-todo registrations pass.
      const nonTodo = cv.registrations.filter((r) => r.status !== 'todo')
      const allPassed =
        cv.registrations.length > 0 && nonTodo.every((r) => r.status === 'passed') && cv.notRun.length === 0
      if (allPassed) return -1 // skip done or all-todo claims
      if (!hasFailed && !neverRun) return -1 // only todos failing — nothing for an agent to do
      // Higher score = higher priority.
      let s = 0
      if (isConstrained) s += 100
      if (hasFailed) s += 10
      if (neverRun) s += 1
      return s
    }

    const candidates = verdict.claims
      .map((cv) => ({ cv, s: score(cv) }))
      .filter(({ s }) => s > 0)
      .sort((a, b) => b.s - a.s)

    // Detect stale evidence: when most unproven claims are never-run, the
    // evidence file is from a filtered or old run. Picking a never-run claim
    // wastes the agent's turn — it may already pass. Suggest a full run first.
    const neverRunCount = candidates.filter(({ s }) => s === 1 || s === 101).length
    const failedCount = candidates.filter(({ s }) => s === 10 || s === 110).length
    const totalCandidates = candidates.length
    const mostlyNeverRun = totalCandidates > 0 && neverRunCount > failedCount && neverRunCount > totalCandidates / 2
    if (mostlyNeverRun) {
      const msg = [
        bad(`Evidence is stale: ${neverRunCount} of ${totalCandidates} unproven claims have never been run.`),
        quiet(`Run the full test suite first so evidence is fresh:`),
        quiet(`  krudo run`),
        quiet(`Then call \`krudo claim next\` again to get the real next claim.`)
      ].join('\n')
      return {
        exit: 0,
        result: {
          found: true,
          staleEvidence: true,
          neverRunCount,
          totalCandidates,
          code: undefined,
          brief: undefined
        },
        text: msg,
        diagnostics: []
      }
    }

    const next = candidates[0]?.cv

    if (!next) {
      return {
        exit: 1,
        result: { found: false },
        text: good('All claims are proven — nothing left to do.'),
        diagnostics: []
      }
    }

    // Get the full brief for this claim.
    const { run: runBrief } = makeClaimBrief()
    const briefArgs = [next.claim.code ?? next.claim.id]
    if (parsed.values.root) briefArgs.push('--root', parsed.values.root)
    const briefResult = await runBrief(briefArgs, cwd)

    const header = `${quiet('next claim:')} ${next.claim.code ?? next.claim.id}\n\n`

    return {
      exit: 0,
      result: { found: true, code: next.claim.code ?? next.claim.id, brief: briefResult.result },
      text: header + briefResult.text,
      diagnostics: briefResult.diagnostics
    }
  }

  const main = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    try {
      const result = await run(args, cwd)
      return emit(result, args.includes('--json'))
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}`)
        err(`Run \`krudo claim next --help\` for usage.`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  return {
    cmd: { name: 'claim next', summary: 'Find and show the next uncovered claim to work on', help, main },
    run
  }
}

// ---------------------------------------------------------------------------
// The real command and verb
// ---------------------------------------------------------------------------

/** The `krudo claim next` command (singleton). */
export const claimNextCmd: Command = makeClaimNext().cmd

/** The `krudo claim next` verb (for the verb registry and daemon routing). */
export const claimNextVerb: Verb<ClaimNextResult> = {
  name: 'claim_next',
  daemon: 'prefer',
  run: async (args, cwd, _context) => {
    const { run } = makeClaimNext()
    return run([...args], cwd)
  }
}
