import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import {
  observeClassifier,
  renderObserveClassifierInput,
  runRole,
  type ModelPort,
  type ObserveClassifierInput
} from '@krudo/agents'
import { type Command, err, runEffect, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { claimFiles, relativeTo, resolveWorkspace } from './workspace.js'
import { diffFingerprint, fingerprint, readLock, recordObserveApproved, writeLock, type Change } from './lock.js'
import { fouls, type FoulsInput } from './guard.js'
import { readClaimSource, type ClaimSource } from './source.js'
import { modelPort } from './roleport.js'

// ---------------------------------------------------------------------------
// AnalyseDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/**
 * The external dependencies makeAnalyse needs.
 * Tests pass a scripted model port; the real deps call the model.
 */
export interface AnalyseDeps {
  /** The port the observeClassifier is asked through. */
  readonly modelPort: ModelPort
}

// ---------------------------------------------------------------------------
// AnalyseResult
// ---------------------------------------------------------------------------

/** The JSON result of krudo claim analyse. */
export interface AnalyseResult {
  /** The claim code or id that was analysed, as the caller wrote it. */
  readonly claim: string
  /** One record per changed boundary, in foul order. */
  readonly analysed: ReadonlyArray<{
    readonly boundary: string
    /** The classifier verdict, `already-approved` for a skipped boundary, or `refused`. */
    readonly verdict: string
    readonly reason: string
    readonly cleared: boolean
  }>
  /** How many boundaries were cleared automatically. */
  readonly cleared: number
  /** How many boundaries wait for the user. */
  readonly blocked: number
  /** How many boundaries were already approved and left alone. */
  readonly skipped: number
  /** The command to run next, when a blocked boundary waits for the user. */
  readonly next?: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Finds a claim source in the package's claim files by export name or plain
 * name. Returns the file path and the source, or undefined when not found.
 */
const findClaimSource = async (
  pkgPath: string,
  codeOrId: string
): Promise<{ filePath: string; claimSrc: ClaimSource } | undefined> => {
  let files: ReadonlyArray<string>
  try {
    files = await runEffect(claimFiles(pkgPath))
  } catch {
    return undefined
  }
  for (const filePath of files) {
    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    const src = readClaimSource(filePath, text)
    if (!('claims' in src)) continue
    for (const c of src.claims) {
      if (c.export === codeOrId || c.name === codeOrId) {
        return { filePath, claimSrc: c }
      }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// makeAnalyse
// ---------------------------------------------------------------------------

/**
 * Builds the `krudo claim analyse` command with injected deps.
 * Tests pass a scripted port; the real command calls the model.
 */
export const makeAnalyse = (
  deps: AnalyseDeps
): { cmd: Command; run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<AnalyseResult>> } => {
  const help = `krudo claim analyse: classify each changed observe and clear the improvements

Finds the observe-changed fouls of one claim, asks the observeClassifier about
each changed boundary, and clears the fouls that turn out to be improvements:
a strengthened verdict is written to the lock as a per-boundary approval
(auto: true, by: krudo (classifier)) and the foul is gone on the next guard.

A weakened or ambiguous verdict never mutates the lock — the analysis is
printed and the decision is yours:
  krudo claim agree <code> observe

Usage:
  krudo claim analyse <code> [--root <dir>] [--json]
  krudo claim analyse --help

Options:
  <code>             The claim's code or id (the positional argument)
  --root <dir>       The krudo root: a path relative to the current directory
                     (default: found upward from the current directory)
  --json             Print JSON instead of text

Exit codes:
  0  Every changed observe was cleared, skipped, or there was nothing to analyse
  1  A weakened or ambiguous change blocks, the claim is unknown, or nothing is agreed here
  2  Usage error

Example:
  krudo claim analyse CART-R.add-to-cart
  krudo claim analyse CART-R.add-to-cart --json`

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<AnalyseResult>> => {
    // Parse args.
    let parsed: { values: { root?: string; json?: boolean }; positionals: string[] }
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
      throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
    }

    const code = parsed.positionals[0]
    if (!code) {
      throw new UsageError({ message: 'analyse requires <code>' })
    }

    const errResult = (exit: 1, message: string): VerbResult<AnalyseResult> => ({
      exit,
      result: { claim: code, analysed: [], cleared: 0, blocked: 0, skipped: 0 },
      text: '',
      diagnostics: [message]
    })

    // Resolve workspace.
    const workspace = await Effect.runPromise(
      resolveWorkspace({ start: cwd, root: parsed.values.root }).pipe(
        Effect.mapError((e) => new UsageError({ message: e.message }))
      )
    )
    const pkg = workspace.packages[0]
    if (!pkg) {
      return errResult(1, 'krudo: no package found')
    }
    const pkgPath = pkg.path

    // Nothing to classify without an agreed state.
    let lock = readLock(pkgPath)
    if (lock === undefined) {
      return errResult(1, `krudo: nothing agreed here — run "krudo claim agree" before analysing "${code}"`)
    }

    // Find the claim source first: it carries the context the classifier needs.
    const scanned = await findClaimSource(pkgPath, code)
    if (scanned === undefined) {
      return errResult(1, `krudo: no claim "${code}" found in ${relativeTo(workspace.root, pkgPath)}/krudo/`)
    }

    // Resolve the claim key: the lock stores claims keyed by code ?? id.
    // An exact key wins; otherwise the claim source's export is its id.
    const key =
      lock.claims[code] !== undefined
        ? code
        : lock.claims[scanned.claimSrc.export] !== undefined
          ? scanned.claimSrc.export
          : undefined
    if (key === undefined) {
      return errResult(1, `krudo: no agreed claim "${code}" in the lock — run "krudo claim agree" first`)
    }
    const entry = lock.claims[key]!

    // Build a FoulsInput restricted to this claim, the way the guard does.
    const claimFile = scanned.filePath
    const text = readFileSync(claimFile, 'utf8')
    const mtimeMs = (() => {
      try {
        return statSync(claimFile).mtimeMs
      } catch {
        return Date.now()
      }
    })()
    let agentsText: string | undefined
    try {
      agentsText = readFileSync(join(pkgPath, 'krudo', 'AGENTS.md'), 'utf8')
    } catch {
      /* absent is fine */
    }
    let evidenceAt: number | undefined
    try {
      const ev = JSON.parse(readFileSync(join(pkgPath, 'krudo', 'evidence', 'latest.json'), 'utf8')) as { at?: string }
      if (ev.at) evidenceAt = new Date(ev.at).getTime()
    } catch {
      /* no evidence */
    }

    const input: FoulsInput = {
      claims: [
        {
          id: scanned.claimSrc.export,
          code: undefined,
          name: scanned.claimSrc.name,
          givens: scanned.claimSrc.givens,
          executors: scanned.claimSrc.executors.map((e) => e.tag),
          file: relativeTo(workspace.root, claimFile)
        }
      ],
      sources: new Map([[claimFile, { claims: [scanned.claimSrc] }]]),
      lock,
      texts: new Map([[claimFile, { text, mtimeMs }]]),
      agentsText,
      evidenceAt
    }

    // Only the observe changes of this claim are the analyse's business.
    // A boundary already approved in writing comes back listed, not fouled —
    // those are the skips, and they never reach the model.
    const foulsResult = fouls(input)
    const observeFouls = foulsResult.fouls.filter((f) => f.rule === 'observe-changed' && f.id === key)
    const approvedHere = foulsResult.approvedObserveChanges.filter((a) => a.key === key)
    if (observeFouls.length === 0 && approvedHere.length === 0) {
      return {
        exit: 0,
        result: { claim: code, analysed: [], cleared: 0, blocked: 0, skipped: 0 },
        text: `nothing to analyse for ${code} — the observe matches the agreed lock`,
        diagnostics: []
      }
    }

    // A foul record names the boundary only inside its message, so the changed
    // boundaries come from the same pure diff the guard just ran — same input,
    // same order. The index is confirmed against the diff's before text.
    const changed = (() => {
      try {
        const fp = fingerprint(
          {
            id: scanned.claimSrc.export,
            name: scanned.claimSrc.name,
            givens: scanned.claimSrc.givens,
            executors: scanned.claimSrc.executors.map((e) => e.tag)
          },
          scanned.claimSrc
        )
        return diffFingerprint(key, entry, fp).filter(
          (c): c is Extract<Change, { kind: 'observe-changed' }> => c.kind === 'observe-changed'
        )
      } catch {
        // The same fingerprint succeeded inside fouls(), so this cannot fail;
        // the empty list degrades to message-less boundaries, never a crash.
        return []
      }
    })()
    const boundaryOf = (i: number): string => {
      const foul = observeFouls[i]!
      const at = changed[i]
      if (at !== undefined && at.before === foul.diff?.before) return at.boundary
      const byText = changed.find((c) => c.before === foul.diff?.before)
      return byText?.boundary ?? ''
    }

    // Classify each changed boundary, in foul order; approved boundaries are
    // recorded as skips first.
    const analysed: Array<AnalyseResult['analysed'][number]> = []
    const textLines: Array<string> = []
    let cleared = 0
    let blocked = 0
    let skipped = 0
    let mutated = false

    for (const approved of approvedHere) {
      skipped++
      analysed.push({
        boundary: approved.boundary,
        verdict: 'already-approved',
        reason: approved.reason,
        cleared: false
      })
      textLines.push(`skipped  ${approved.boundary} — already approved: ${approved.reason}`)
    }

    for (let i = 0; i < observeFouls.length; i++) {
      const foul = observeFouls[i]!
      const boundary = boundaryOf(i)
      // Idempotent: a boundary approved in writing is left alone, with no model call.
      const existing = entry.observeApproved?.[boundary]
      if (existing !== undefined) {
        skipped++
        analysed.push({ boundary, verdict: 'already-approved', reason: existing.reason, cleared: false })
        textLines.push(`skipped  ${boundary} — already approved: ${existing.reason}`)
        continue
      }

      // The full executor context travels with the diff so the model can judge reliably.
      const executorSrc = scanned.claimSrc.executors.find((e) => e.tag === boundary)
      const classifierInput: ObserveClassifierInput = {
        before: foul.diff?.before ?? '',
        after: foul.diff?.after ?? '',
        claimName: scanned.claimSrc.name,
        givenNames: scanned.claimSrc.givens.filter((g): g is string => g !== null),
        executorHandle: executorSrc?.tag ?? boundary,
        boundary
      }

      // runRole sends only the base prompt to the model, so the input is rendered into it.
      const basePrompt = `${observeClassifier.instructions}\n\n${renderObserveClassifierInput(classifierInput)}`
      const proposal = await Effect.runPromise(runRole(observeClassifier, classifierInput, basePrompt, deps.modelPort))

      if (proposal.status === 'proposed' && proposal.output?.verdict === 'strengthened') {
        lock = recordObserveApproved(lock, key, boundary, {
          by: 'krudo (classifier)',
          at: new Date().toISOString(),
          auto: true,
          reason: `strengthened: ${proposal.output.reason}`
        })
        mutated = true
        cleared++
        analysed.push({ boundary, verdict: 'strengthened', reason: proposal.output.reason, cleared: true })
        textLines.push(`cleared  ${boundary} — strengthened: ${proposal.output.reason}`)
      } else {
        // Weakened, ambiguous, or a refusal: print the analysis, touch nothing.
        blocked++
        const verdict = proposal.status === 'proposed' ? proposal.output!.verdict : 'refused'
        const reason = proposal.status === 'proposed' ? proposal.output!.reason : proposal.reasons.join('; ')
        analysed.push({ boundary, verdict, reason, cleared: false })
        textLines.push(`blocked  ${boundary} — ${verdict}: ${reason}`)
      }
    }

    // One write, after the loop, only when a boundary was actually cleared.
    if (mutated) writeLock(pkgPath, lock)

    const next = blocked > 0 ? `approve after review: krudo claim agree ${code} observe` : undefined
    if (next !== undefined) textLines.push(next)

    return {
      exit: blocked > 0 ? 1 : 0,
      result: { claim: code, analysed, cleared, blocked, skipped, ...(next === undefined ? {} : { next }) },
      text: textLines.join('\n'),
      diagnostics: []
    }
  }

  const main = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    try {
      const result = await run(args, cwd)
      return emit(result, args.includes('--json'))
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}`)
        err(`Run \`krudo claim analyse --help\` for usage.`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  // Return both the command and run so the verb calls run directly.
  return {
    cmd: { name: 'analyse', summary: 'Classify changed observes and clear the improvements', help, main },
    run
  }
}

// ---------------------------------------------------------------------------
// The real command
// ---------------------------------------------------------------------------

/**
 * The real deps: the model is asked through the configured port. The command
 * line, the daemon and the MCP door all use these.
 */
export const analyseDeps: AnalyseDeps = { modelPort }

/** The `krudo claim analyse` verb (for the verb registry). */
export const analyseVerb: Verb<AnalyseResult> = {
  name: 'analyse',
  daemon: 'start',
  run: async (args, cwd, _context) => {
    // Call run() directly so the verb returns the full VerbResult to the
    // daemon and the MCP door, not just an exit code.
    const { run } = makeAnalyse(analyseDeps)
    return run([...args], cwd)
  }
}

/** `krudo claim analyse`: exported as a Command for the dispatcher. */
export const analyse: Command = makeAnalyse(analyseDeps).cmd
