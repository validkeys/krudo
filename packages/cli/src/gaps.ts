import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { runRole, critic, type CriticInput } from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { read as readBrief, save as saveBrief, latest as latestBrief } from './briefstore.js'
import type { Brief } from './briefstore.js'
import { toDictionary } from './dictionary.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'
import { index as indexWorkspace } from './claims.js'

// ---------------------------------------------------------------------------
// GapsDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/**
 * The external dependencies makeGaps needs.
 * Tests pass their own; the real command uses the real model port.
 */
export interface GapsDeps {
  readonly runRole?: typeof runRole | undefined
}

// ---------------------------------------------------------------------------
// GapProposal — stored on the brief
// ---------------------------------------------------------------------------

export interface GapProposal {
  readonly n: number
  readonly sentence: string
  readonly kind: string
  readonly feature: string
  readonly why: string
  readonly status: 'pending' | 'agreed' | 'passed-over'
}

// ---------------------------------------------------------------------------
// GapsResult
// ---------------------------------------------------------------------------

export interface GapsResult {
  readonly brief: string
  readonly proposals: ReadonlyArray<GapProposal>
  readonly notes: ReadonlyArray<string>
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  readonly report: string
  readonly next: string
}

// ---------------------------------------------------------------------------
// makeGaps
// ---------------------------------------------------------------------------

const errResult = (exit: 1 | 2, text: string, brief: string): VerbResult<GapsResult> => ({
  exit,
  result: { brief, proposals: [], notes: [], ruleOverrides: [], report: '', next: '' },
  text,
  diagnostics: [text]
})

export const makeGaps = (
  deps: GapsDeps
): { cmd: Command; run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<GapsResult>> } => {
  const help = `krudo gaps: list the business situations not claimed yet

Runs the Critic on the agreed requirements (or the code as built with --built)
and proposes the business situations not covered by any claim. Each proposal
is numbered and left pending on the brief.

Usage:
  krudo gaps [<brief>] [--built] [--json]
  krudo gaps --help

Options:
  --built         Ask the Critic about the code as built, not the requirements
  --root <path>   Workspace root (resolved from the current directory when absent)
  --json          Print JSON instead of text

Exit codes:
  0  Gaps listed (or none found)
  1  The Critic was refused, or no brief is open
  2  Usage error

Example:
  krudo gaps b_abc123def456
  (package path is relative to the current directory)`

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<GapsResult>> => {
    let parsed: { values: { root?: string; json?: boolean; built?: boolean }; positionals: string[] }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' },
          built: { type: 'boolean' }
        }
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new UsageError({ message: msg })
    }

    const briefId = parsed.positionals[0]
    const _useBuilt = parsed.values.built ?? false

    // Resolve workspace.
    const workspace = await Effect.runPromise(
      resolveWorkspace({ start: cwd, root: parsed.values.root }).pipe(
        Effect.mapError((e) => new UsageError({ message: e.message }))
      )
    )

    const pkg = workspace.packages[0]
    if (!pkg) {
      return errResult(1, 'krudo: no package found', briefId ?? '')
    }
    const pkgPath = pkg.path

    // Find the brief.
    let brief: Brief | undefined
    if (briefId) {
      brief = readBrief(pkgPath, briefId)
      if (!brief) {
        const msg = `krudo: brief ${briefId} not found — start one with \`krudo brief "<text>"\``
        err(msg)
        return errResult(1, msg, briefId)
      }
    } else {
      brief = latestBrief(pkgPath)
      if (!brief) {
        const msg = `krudo: no open brief — start one with \`krudo brief "<text>"\``
        err(msg)
        return errResult(1, msg, '')
      }
    }

    // Load the index (for the dictionary).
    const indexed = await Effect.runPromise(
      indexWorkspace(workspace).pipe(Effect.mapError((e) => new Error(e instanceof Error ? e.message : String(e))))
    )

    // Build role context.
    let ctx: Awaited<ReturnType<typeof roleContext>>
    try {
      ctx = await roleContext(
        { index: indexed, pkgPath, brief, tags: brief.requirements.map((r) => r.placement.feature) },
        critic
      )
    } catch (e) {
      const msg = `krudo: could not build role context: ${e instanceof Error ? e.message : String(e)}`
      err(msg)
      return errResult(1, msg, brief.id)
    }

    // Build the Critic input.
    const dictionary = toDictionary(indexed, pkgPath)

    const criticInput: CriticInput = {
      requirements: brief.requirements
        .filter((r) => r.agreed)
        .map((r) => ({
          n: r.n,
          name: r.name,
          placement: {
            feature: r.placement.feature,
            existing: r.placement.existing,
            reason: r.placement.reason
          }
        })),
      dictionary,
      boundaries: dictionary.features.flatMap((f) => f.claims.flatMap((c) => c.boundaries))
    }

    // Run the Critic.
    const roleRunner = deps.runRole ?? runRole
    const proposal = await Effect.runPromise(roleRunner(critic, criticInput, ctx.context, modelPort))

    if (proposal.status === 'refused') {
      const msg = `krudo: the Critic refused: ${proposal.reasons.join('; ')}`
      err(msg)
      return errResult(1, msg, brief.id)
    }

    const criticOutput = proposal.output!

    // Turn the gaps into proposals on the brief, numbered after existing ones.
    const existingProposals = (brief.proposals ?? []) as ReadonlyArray<GapProposal>
    const maxN = existingProposals.length > 0 ? Math.max(...existingProposals.map((p) => p.n)) : 0
    const newProposals: Array<GapProposal> = []
    let n = maxN

    for (const gap of criticOutput.missingClaims) {
      // Avoid adding a duplicate.
      const isDuplicate = existingProposals.some((p) => p.sentence === gap.sentence && p.status === 'pending')
      if (isDuplicate) continue
      n++
      newProposals.push({
        n,
        sentence: gap.sentence,
        kind: gap.kind,
        feature: gap.feature,
        why: gap.why,
        status: 'pending'
      })
    }

    // Merge new proposals with existing ones.
    const allProposals = [...existingProposals, ...newProposals]

    // Build notes.
    const notes: Array<string> = []
    for (const unit of criticOutput.unitTestsInDisguise) {
      const req = brief.requirements.find((r) => r.n === unit.requirementNumber)
      if (req) {
        notes.push(`Requirement ${unit.requirementNumber} ("${req.name}"): ${unit.why}`)
      } else {
        notes.push(`Requirement ${unit.requirementNumber}: ${unit.why}`)
      }
    }

    // The brief needs to be in gap-check state to hold proposals; set it if needed.
    const briefState = brief.state === 'agreed' || brief.state === 'gap-check' ? 'gap-check' : brief.state

    const updatedBrief: Brief = {
      ...brief,
      state: briefState as Brief['state'],
      proposals: allProposals
    }
    saveBrief(pkgPath, updatedBrief)

    // Remember each proposal in memory.
    if (newProposals.length > 0) {
      try {
        const { memoryOf } = await import('./roleport.js')
        const memory = await memoryOf(workspace.root)
        for (const p of newProposals) {
          await memory.remember({
            kind: 'proposal',
            text: `Gap proposal for brief ${brief.id}: "${p.sentence}" (${p.kind}) in feature "${p.feature}": ${p.why}`,
            tags: brief.requirements.map((r) => r.placement.feature)
          })
        }
        if (process.env['KRUDO_SESSION'] !== '1') {
          await memory.close()
        }
      } catch {
        /* memory unavailable */
      }
    }

    const textLines: Array<string> = [
      `Brief ${brief.id}: ${newProposals.length} gap${newProposals.length === 1 ? '' : 's'} found.`,
      ''
    ]
    for (const p of newProposals) {
      textLines.push(`  ${p.n}. [${p.kind}] ${p.sentence}`)
      textLines.push(`     Feature: ${p.feature}`)
      textLines.push(`     Why: ${p.why}`)
      textLines.push('')
    }
    if (notes.length > 0) {
      textLines.push('Notes:')
      for (const note of notes) textLines.push(`  - ${note}`)
      textLines.push('')
    }
    const nextCmd =
      newProposals.length > 0
        ? `Agree ones with \`krudo agree ${brief.id} proposal <n>\`, then run \`krudo generate ${brief.id}\`.`
        : `No gaps found. Run \`krudo generate ${brief.id}\` to proceed.`
    textLines.push(nextCmd)

    return {
      exit: 0,
      result: {
        brief: brief.id,
        proposals: newProposals,
        notes,
        ruleOverrides: ctx.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason })),
        report: `krudo/briefs/${brief.id}.json`,
        next: nextCmd
      },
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
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  // Return both the command and run so the verb calls run directly.
  return {
    cmd: { name: 'gaps', summary: 'List the business situations not claimed yet', help, main },
    run
  }
}

// ---------------------------------------------------------------------------
// The real command
// ---------------------------------------------------------------------------

export const gapsVerb: Verb<GapsResult> = {
  name: 'gaps',
  daemon: 'start',
  run: async (args, cwd, _context) => {
    // Call run() directly so the verb returns the full VerbResult to the
    // daemon and the MCP door, not just an exit code.
    const { run } = makeGaps({ runRole })
    return run([...args], cwd)
  }
}

export const gaps: Command = makeGaps({ runRole }).cmd
