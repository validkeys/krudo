import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { type Command, err, UsageError, runEffect } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace, claimFiles, relativeTo } from './workspace.js'
import { readLatest, slotKey } from './evidence.js'
import { readClaimSource } from './source.js'
import { index as indexWorkspace } from './claims.js'
import { good, bad, quiet, head } from './style.js'

// ---------------------------------------------------------------------------
// ClaimBriefResult
// ---------------------------------------------------------------------------

/** One executor's goalpost (the observe block) and its current status. */
export interface ExecutorBrief {
  /** The executor slot this brief describes, e.g. 'Cli#0'. */
  readonly slot: string
  /**
   * The display label of the executor's boundary: the boundary name from
   * evidence, position-qualified as 'Cli[1]' when two or more of the claim's
   * executor slots share the boundary name.
   */
  readonly boundary: string
  /** The TypeScript identifier from the claim source, e.g. 'App', 'Api', 'Web'. */
  readonly tag: string
  /** The observe expression text. This is the goalpost. */
  readonly observe: string
  /** The act expression text as it stands today. */
  readonly act: string
  /** Current status from the latest evidence run, or 'not-run' when absent. */
  readonly status: 'passed' | 'failed' | 'not-run' | 'todo'
  /** The failure message from the latest evidence, when status is 'failed'. */
  readonly failure?: string | undefined
}

/** A fulfilled claim from the same feature at the same boundary — a copy-paste model. */
export interface ModelExample {
  /** The claim name. */
  readonly name: string
  /** The boundary. */
  readonly boundary: string
  /** The claim file path, relative to the krudo root. */
  readonly file: string
  /** The act expression text. */
  readonly act: string
  /** The observe expression text. */
  readonly observe: string
}

/** The structured brief for one claim. */
export interface ClaimBriefResult {
  /** The claim code, e.g. 'CART-R.remove-last-item-empties-cart'. */
  readonly code: string
  /** The claim stable id. */
  readonly id: string
  /** The requirement's plain-text name, word for word. */
  readonly name: string
  /** The parent feature's plain-text name. */
  readonly feature: string
  /** 'fulfilled' | 'constrained' | undefined */
  readonly outcome: string | undefined
  /** The claim file path, relative to the krudo root. */
  readonly file: string
  /** The givens used by this claim. */
  readonly givens: ReadonlyArray<string>
  /** One entry per executor, with its goalpost and current status. */
  readonly executors: ReadonlyArray<ExecutorBrief>
  /** Boundaries that are still failing. */
  readonly failingBoundaries: ReadonlyArray<string>
  /** Whether the claim is fully proven (all boundaries pass). */
  readonly done: boolean
  /** A fulfilled claim at the same boundary as the first failing one — a model to follow. */
  readonly model?: ModelExample | undefined
}

// ---------------------------------------------------------------------------
// makeClaimBrief
// ---------------------------------------------------------------------------

const help = `krudo claim brief: show the goalpost for one claim

Prints the claim's name, failing boundaries, observe blocks (the goalposts),
and a fulfilled example at the same boundary to use as a model.

This is the entry point for implementing a constrained claim. Run this first
to understand what done looks like before writing any code.

Usage:
  krudo claim brief <claim> [--root <path>] [--json]
  krudo claim brief --help

Arguments:
  <claim>   The claim code (e.g. CART-R.remove-last-item-empties-cart)
            or the claim id (e.g. shopping-cart.remove-last-item-empties-cart)

Options:
  --root <path>  The krudo root (resolved relative to the current directory when absent)
  --json         Print JSON instead of text

Exit codes:
  0  Brief printed
  1  Claim not found or no claim files
  2  Usage error

Example:
  krudo claim brief CART-R.remove-last-item-empties-cart
  krudo claim brief CART-R.remove-last-item-empties-cart --json`

/** Normalise a boundary or tag to lowercase for loose matching. */
const norm = (s: string): string => s.toLowerCase()

export const makeClaimBrief = (): {
  cmd: Command
  run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<ClaimBriefResult>>
} => {
  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<ClaimBriefResult>> => {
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

    const claimTarget = parsed.positionals[0]
    if (!claimTarget) {
      throw new UsageError({ message: 'claim brief requires a <claim> argument' })
    }

    // Resolve workspace.
    const workspace = await runEffect(resolveWorkspace({ start: cwd, root: parsed.values.root }))

    // Load all claims.
    const pkg = workspace.packages[0]
    if (!pkg) {
      return {
        exit: 1,
        result: {} as ClaimBriefResult,
        text: '',
        diagnostics: ['krudo: no package found']
      }
    }

    const idx = await runEffect(indexWorkspace(workspace))

    // Find the target claim by code or id.
    const claim = idx.claims.find(
      (c) =>
        c.code === claimTarget || c.id === claimTarget || c.id.endsWith(`.${claimTarget}`) || c.export === claimTarget
    )

    if (!claim) {
      const msg = `krudo: claim "${claimTarget}" not found. Run \`krudo claim list\` to see available claims.`
      return { exit: 1, result: {} as ClaimBriefResult, text: '', diagnostics: [msg] }
    }

    // Read the claim source to get executor details (act, observe, tag).
    const files = await runEffect(claimFiles(pkg.path))
    // Find the file that exports this claim.
    let claimFilePath: string | undefined
    let executorSources: Array<{ tag: string; act: string; observe: string }> = []
    let givens: ReadonlyArray<string> = []

    for (const filePath of files) {
      try {
        const text = readFileSync(filePath, 'utf8')
        const src = readClaimSource(filePath, text)
        if (!('claims' in src)) continue
        const found = src.claims.find((c) => c.export === claim.export || c.name === claim.name)
        if (found) {
          claimFilePath = filePath
          executorSources = found.executors.map((e) => ({ tag: e.tag, act: e.act, observe: e.observe }))
          givens = found.givens.filter((g): g is string => g !== null)
          break
        }
      } catch {
        continue
      }
    }

    // Read evidence to get boundary status.
    const evidenceFile = readLatest(workspace.root)
    const records = (evidenceFile?.records ?? []).filter(
      (r) => r.code === claimTarget || r.id === claim.id || (r.code !== undefined && r.code === claim.code)
    )

    // For each evidence record, determine status (last record per executor slot wins).
    type BoundaryStatus = { slot: string; status: 'passed' | 'failed' | 'todo'; failure: string | undefined }
    const boundaryStatusMap = new Map<string, BoundaryStatus>()
    for (const r of records) {
      if (r.vacuous) continue
      const slot = slotKey(r.boundary, r.executorIndex)
      boundaryStatusMap.set(slot, {
        slot,
        status: r.status === 'passed' ? 'passed' : r.status === 'todo' ? 'todo' : 'failed',
        failure: r.status === 'failed' ? (r.error ?? 'The test failed') : undefined
      })
    }

    // Derive the executor slot order from the statuses: first appearance, deduped by slot.
    const boundaryOrder = [...boundaryStatusMap.values()].map((s) => s.slot)

    // Build executor briefs. We pair executor sources with executor slots by position.
    const slots = executorSources.map((e, i) => boundaryOrder[i] ?? slotKey(norm(e.tag)))
    const executorBriefs: Array<ExecutorBrief> = executorSources.map((e, i) => {
      const slot = slots[i]!
      const evidenceStatus = boundaryStatusMap.get(slot)
      // The display label qualifies the boundary part with the slot's position only
      // when two or more of this claim's slots share the boundary name (as done.ts does).
      const boundaryPart = slot.slice(0, slot.indexOf('#'))
      const repeated = slots.filter((s) => s.slice(0, s.indexOf('#')) === boundaryPart).length > 1
      const boundary = repeated ? `${boundaryPart}[${slot.slice(slot.indexOf('#') + 1)}]` : boundaryPart
      const brief: ExecutorBrief = {
        slot,
        boundary,
        tag: e.tag,
        observe: e.observe,
        act: e.act,
        status: evidenceStatus ? evidenceStatus.status : 'not-run',
        ...(evidenceStatus?.failure !== undefined ? { failure: evidenceStatus.failure } : {})
      })
      executorSlots.push(slot)
    })

    const failingBoundaries = executorBriefs
      .filter((e) => e.status === 'failed' || e.status === 'not-run')
      .map((e) => e.boundary)

    // A claim is done when all non-todo executors pass and none are missing.
    const nonTodo = executorBriefs.filter((e) => e.status !== 'todo')
    const done =
      executorBriefs.length > 0 && nonTodo.every((e) => e.status === 'passed') && failingBoundaries.length === 0

    // Find a model: a fulfilled claim in the same feature at the same executor slot as the first failing one.
    const failingSlot = executorBriefs.find((e) => e.status === 'failed')?.slot
    let model: ModelExample | undefined

    if (failingSlot !== undefined && claimFilePath) {
      // Look for a fulfilled claim in the same feature.
      const fulfilledCandidates = idx.claims.filter(
        (c) => c.id !== claim.id && c.feature === claim.feature && c.meta.outcome === 'fulfilled'
      )

      for (const candidate of fulfilledCandidates) {
        // Find the candidate's file and executor for this slot.
        for (const filePath of files) {
          try {
            const text = readFileSync(filePath, 'utf8')
            const src = readClaimSource(filePath, text)
            if (!('claims' in src)) continue
            const found = src.claims.find((c) => c.export === candidate.export || c.name === candidate.name)
            if (!found) continue
            // Check if this claim has evidence passing at the failing executor's slot.
            // The code clause needs a code on both sides: an absent code must not
            // match the records of unrelated claims.
            const candidateRecords = (evidenceFile?.records ?? []).filter(
              (r) =>
                ((candidate.code !== undefined && r.code === candidate.code) || r.id === candidate.id) &&
                slotKey(r.boundary, r.executorIndex) === failingSlot &&
                !r.vacuous &&
                r.status === 'passed'
            )
            if (candidateRecords.length === 0) continue
            // Find the executor source for this slot by position.
            const candidateBoundaryOrder: Array<string> = []
            const allCandidateRecords = (evidenceFile?.records ?? []).filter(
              (r) =>
                ((candidate.code !== undefined && r.code === candidate.code) || r.id === candidate.id) && !r.vacuous
            )
            for (const r of allCandidateRecords) {
              const slot = slotKey(r.boundary, r.executorIndex)
              if (!candidateBoundaryOrder.includes(slot)) candidateBoundaryOrder.push(slot)
            }
            const slotIdx = candidateBoundaryOrder.indexOf(failingSlot)
            const executorAtSlot = slotIdx !== -1 ? found.executors[slotIdx] : found.executors[0]
            if (!executorAtSlot) continue

            model = {
              name: candidate.name,
              boundary: failingSlot.slice(0, failingSlot.indexOf('#')),
              file: relativeTo(workspace.root, filePath),
              act: executorAtSlot.act,
              observe: executorAtSlot.observe
            }
            break
          } catch {
            continue
          }
        }
        if (model) break
      }
    }

    const relFile = claimFilePath ? relativeTo(workspace.root, claimFilePath) : claim.file

    const result: ClaimBriefResult = {
      code: claim.code ?? claim.id,
      id: claim.id,
      name: claim.name,
      feature: claim.feature,
      outcome: claim.meta.outcome,
      file: relFile,
      givens,
      executors: executorBriefs,
      failingBoundaries,
      done,
      model
    }

    // Format text output.
    const lines: Array<string> = []
    lines.push(head(`${result.code}`))
    lines.push(`${quiet('name')}     ${result.name}`)
    lines.push(`${quiet('feature')}  ${result.feature}`)
    lines.push(`${quiet('outcome')}  ${result.outcome ?? 'unknown'}`)
    lines.push(`${quiet('file')}     ${result.file}`)
    lines.push(`${quiet('givens')}   ${result.givens.length > 0 ? result.givens.join(', ') : '(none)'}`)
    lines.push('')

    if (executorBriefs.length === 0) {
      lines.push(bad('No executors found — this claim has no tests yet.'))
      lines.push('Add at least one executor to make this claim testable.')
    } else {
      lines.push(head('Executors'))
      for (const e of executorBriefs) {
        const statusMark = e.status === 'passed' ? good('✓') : e.status === 'failed' ? bad('✗') : quiet('○')
        const todoLabel = e.status === 'todo' ? quiet(' (todo)') : ''
        lines.push(`  ${statusMark}  ${e.boundary}  (${e.tag})${todoLabel}`)
        if (e.status === 'failed' && e.failure) {
          lines.push(`     ${bad('failure:')} ${e.failure.split('\n')[0] ?? ''}`)
        }
      }
      lines.push('')

      lines.push(head('Goalposts'))
      for (const e of executorBriefs) {
        if (e.status === 'failed' || e.status === 'not-run') {
          lines.push(`  ${bad(e.boundary)} observe:`)
          // Indent each line of the observe block.
          for (const line of e.observe.split('\n')) {
            lines.push(`    ${line}`)
          }
          lines.push('')
        }
      }
    }

    if (model) {
      lines.push(head('Model'))
      lines.push(`  ${quiet('from')}  "${model.name}" at ${model.boundary} (${model.file})`)
      lines.push(`  act:`)
      for (const line of model.act.split('\n')) {
        lines.push(`    ${line}`)
      }
      lines.push(`  observe:`)
      for (const line of model.observe.split('\n')) {
        lines.push(`    ${line}`)
      }
      lines.push('')
    }

    if (done) {
      lines.push(good('This claim is fully proven.'))
    } else {
      lines.push(bad(`Failing at: ${failingBoundaries.join(', ')}`))
      lines.push('')
      lines.push(quiet('Your job: write the executor act for each failing boundary above.'))
      lines.push(quiet('Do not modify observe (the goalpost) or any application code in src/.'))
      lines.push(quiet(`Use the model above as a pattern. Run \`krudo run\` to check your work.`))
      lines.push('')
      lines.push(quiet('If observe fails with a concrete value mismatch (e.g. "expected 3750, got 4500"),'))
      lines.push(quiet('do NOT fix it yourself. Surface the discrepancy to the user and ask whether'))
      lines.push(quiet('the goalpost is wrong. Only the user can agree a change to a goalpost.'))
    }

    return {
      exit: done ? 0 : 1,
      result,
      text: lines.join('\n'),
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
        err(`Run \`krudo claim brief --help\` for usage.`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  return {
    cmd: { name: 'claim brief', summary: 'Show the goalpost for one claim', help, main },
    run
  }
}

// ---------------------------------------------------------------------------
// The real command and verb
// ---------------------------------------------------------------------------

/** The `krudo claim brief` command (singleton). */
export const claimBriefCmd: Command = makeClaimBrief().cmd

/** The `krudo claim brief` verb (for the verb registry and daemon routing). */
export const claimBriefVerb: Verb<ClaimBriefResult> = {
  name: 'claim-brief',
  daemon: 'prefer',
  run: async (args, cwd, _context) => {
    const { run } = makeClaimBrief()
    return run([...args], cwd)
  }
}
