import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import {
  runRole,
  critic,
  disguisedTestsInScope,
  kindOf,
  renderCriticInput,
  type CriticGap,
  type CriticInput,
  type CriticRequirement,
  type Dictionary,
  type DictionaryFeature
} from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { read as readBrief, save as saveBrief, archivedNote } from './briefstore.js'
import type { Brief } from './briefstore.js'
import { roleContext } from './rolecontext.js'
import { toDictionary } from './dictionary.js'
import { modelPort } from './roleport.js'
import { index as indexWorkspace } from './claims.js'
import { dedupeGaps } from './gapdedupe.js'
import { settleNext } from './generate.js'
import { head, quiet, caution } from './style.js'

// ---------------------------------------------------------------------------
// GapsDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/**
 * The external dependencies makeGaps needs.
 * Tests pass their own; the real command uses the real model port and reads
 * the claim files from disk.
 */
export interface GapsDeps {
  readonly runRole?: typeof runRole | undefined
  /** Loads the claims of the workspace. A test hands in one that serves claims without files. */
  readonly index?: typeof indexWorkspace | undefined
}

// ---------------------------------------------------------------------------
// GapProposal — a gap, stored on the brief when it is saved there
// ---------------------------------------------------------------------------

export interface GapProposal {
  readonly n: number
  readonly sentence: string
  readonly kind: string
  readonly feature: string
  readonly why: string
  readonly status: 'pending' | 'agreed' | 'passed-over'
  /** True when no feature of the product covers this gap: it belongs in a feature the product does not have yet. */
  readonly newFeature?: boolean | undefined
  /** Why the proposal was passed over. Said only on one that was. */
  readonly passedOverReason?: string | undefined
  /** When the proposal was passed over. Present only when status is 'passed-over'. */
  readonly passedOverAt?: string | undefined
}

// ---------------------------------------------------------------------------
// GapsResult
// ---------------------------------------------------------------------------

/** What `krudo gaps` judged: one brief, one feature, or the whole product. */
export type GapsScope = 'brief' | 'feature' | 'product'

export interface GapsResult {
  /** What was judged: one brief, one feature, or the whole product. */
  readonly scope: GapsScope
  /** The brief id for a brief scope; '' otherwise. */
  readonly brief: string
  /** The gaps found: for a saved brief scope, the ones newly added to the brief. */
  readonly proposals: ReadonlyArray<GapProposal>
  readonly notes: ReadonlyArray<string>
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The brief's path for a saved brief scope; '' otherwise. */
  readonly report: string
  /** True when the gaps were saved as proposals on the brief. */
  readonly saved: boolean
  readonly next: string
}

// ---------------------------------------------------------------------------
// makeGaps
// ---------------------------------------------------------------------------

const errResult = (exit: 1 | 2, message: string, scope: GapsScope = 'product', brief = ''): VerbResult<GapsResult> => ({
  exit,
  result: { scope, brief, proposals: [], notes: [], ruleOverrides: [], report: '', saved: false, next: '' },
  text: '',
  diagnostics: [message]
})

/** The features of a dictionary whose name or code is the target, either way without regard to case. */
const featuresNamed = (dictionary: Dictionary, target: string): ReadonlyArray<DictionaryFeature> => {
  const key = target.toLowerCase()
  return dictionary.features.filter((f) => f.name.toLowerCase() === key || f.code?.toLowerCase() === key)
}

/** The requirements of a brief as the Critic reads them, agreed or not. */
const requirementsOfBrief = (brief: Brief): ReadonlyArray<CriticRequirement> =>
  brief.requirements.map((r) => ({
    n: r.n,
    name: r.name,
    placement: {
      feature: r.placement.feature,
      existing: r.placement.existing,
      reason: r.placement.reason
    }
  }))

/** The claims of the given features as the Critic reads them, numbered in order. */
const requirementsOfClaims = (features: ReadonlyArray<DictionaryFeature>): ReadonlyArray<CriticRequirement> => {
  const claims = features.flatMap((f) => f.claims.map((claim) => ({ claim, feature: f.name })))
  return claims.map(({ claim, feature }, i): CriticRequirement => ({
    n: i + 1,
    name: claim.name,
    placement: { feature, existing: true, reason: 'Already a claim of the product' }
  }))
}

/** The lines that list gaps: each numbered, with its kind, its feature and why. */
const gapLines = (gaps: ReadonlyArray<GapProposal>): ReadonlyArray<string> =>
  gaps.flatMap((p) => [
    `  ${p.n}. ${caution(`[${p.kind}]`)} ${p.sentence}`,
    `     ${quiet('Feature:')} ${p.feature}${p.newFeature === true ? caution(' [new feature]') : ''}`,
    `     ${quiet('Why:')} ${quiet(p.why)}`,
    ''
  ])

/** The text of one run: the heading with the count, each gap, the notes, then the closing lines. */
const listing = (
  heading: string,
  gaps: ReadonlyArray<GapProposal>,
  notes: ReadonlyArray<string>,
  closing: ReadonlyArray<string>
): string => {
  const lines: Array<string> = [head(`${heading}: ${gaps.length} gap${gaps.length === 1 ? '' : 's'} found.`), '']
  lines.push(...gapLines(gaps))
  if (notes.length > 0) {
    lines.push(quiet('Notes:'))
    for (const note of notes) lines.push(`  - ${note}`)
    lines.push('')
  }
  lines.push(...closing)
  return lines.join('\n')
}

/** One gap of the Critic's answer, numbered. `newFeature` is kept only when it is true. */
const proposalOf = (gap: CriticGap, n: number): GapProposal => ({
  n,
  sentence: gap.sentence,
  kind: kindOf(gap.kind),
  feature: gap.feature,
  why: gap.why,
  status: 'pending',
  ...(gap.newFeature === true ? { newFeature: true } : {})
})

export const makeGaps = (
  deps: GapsDeps
): { cmd: Command; run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<GapsResult>> } => {
  const help = `krudo claim gaps: find the business situations not claimed yet

The Critic reads what the product claims, the dictionary of the product and its
boundaries, and names the business situations nobody has claimed yet. Each gap
is one sentence a business person would say, with its kind, the feature it
belongs to and why it matters. Calls the model: the Critic, and the Judge
when requirements or proposals are already recorded.

You choose what it judges:
  krudo claim gaps                  the whole product: every claim
  krudo claim gaps "Shopping cart"  one feature, by its name or its code
  krudo claim gaps b_a1b2c3d4e5f6   one brief, in any state: all of its requirements

Gaps are saved only where they can be used. For a brief whose requirements are
all agreed, they are added as pending proposals on the brief, numbered after
the ones it already has, and each is checked against what is already recorded
so nothing is proposed twice. In every other case nothing is saved: the gaps
are listed, and krudo brief "<the gap>" starts a brief to take one up.

When the brief already holds pending proposals, they are listed and the Critic
is not called again: settle them first, agreeing each one or passing it over.
--again asks the Critic to look once more despite the pending ones.

  Usage:
    krudo claim gaps [feature | brief] [--again] [--json]
    krudo claim gaps --help

  Arguments:
    feature | brief   A brief by its id, as krudo brief prints it; else a feature
                       by its name or its code, as krudo claim list lists them, without
                       regard to case. With neither: the whole product.

  Options:
    --root <path>    The krudo root (resolved from the current directory when absent)
    --again          Run the Critic even when the brief holds pending proposals
    --json           Print JSON instead of text

Exit codes:
  0  Gaps listed (or none found), saved or not
  1  The Critic was refused, or no brief or feature has that name
  2  Usage error

Examples:
  $ krudo claim gaps "Shopping cart"
  Feature Shopping cart: 2 gaps found.

    1. [limit-reached] A shopper cannot add more items than the stock allows
       Feature: Shopping cart
       Why: Stock limit is a business rule

    2. [empty-state] A shopper sees what to do with an empty cart
       Feature: Shopping cart
       Why: An empty cart with no way forward loses a sale

  Nothing was saved: there is no brief to save to.
  To take one up: krudo brief "A shopper cannot add more items than the stock allows"

  $ krudo claim gaps b_a1b2c3d4e5f6
  Brief b_a1b2c3d4e5f6: 1 gap found.

    3. [limit-reached] A shopper cannot add more items than the stock allows
       Feature: Shopping cart
       Why: Stock limit is a business rule

  Settle them in one batch with \`krudo brief agree b_a1b2c3d4e5f6 proposals 1,3 --pass 2,5\` (bare \`proposals\` closes all), then run \`krudo brief generate b_a1b2c3d4e5f6\`.

  $ krudo claim gaps
  Product: 1 gap found.

    1. [empty-state] A shopper sees what to do with an empty cart
       Feature: Shopping cart
       Why: An empty cart with no way forward loses a sale

  Nothing was saved: there is no brief to save to.
  To take one up: krudo brief "A shopper sees what to do with an empty cart"
(--root is a path relative to the current directory)`

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<GapsResult>> => {
    let parsed: { values: { root?: string; json?: boolean; again?: boolean }; positionals: string[] }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' },
          again: { type: 'boolean' }
        }
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new UsageError({ message: msg })
    }

    const target = parsed.positionals[0]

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

    // Load the index. Its claims are the dictionary the Critic reads.
    const indexed = await Effect.runPromise(
      (deps.index ?? indexWorkspace)(workspace).pipe(
        Effect.mapError((e) => new Error(e instanceof Error ? e.message : String(e)))
      )
    )

    // Find the scope. A brief comes by its id; anything else names a feature of
    // the dictionary. With no positional, the scope is the whole product.
    const brief = target === undefined ? undefined : readBrief(pkgPath, target)
    // An archived brief is kept for the record, but krudo never acts on it.
    if (brief !== undefined) {
      const archived = archivedNote(brief)
      if (archived !== undefined) {
        return errResult(1, `krudo: ${archived}`, 'brief', brief.id)
      }
    }
    const features =
      brief === undefined && target !== undefined ? featuresNamed(toDictionary(indexed, pkg.dir), target) : []
    if (target !== undefined && brief === undefined && features.length === 0) {
      const msg = `krudo: no brief or feature named "${target}" — a brief is recognised by its id, as krudo brief prints it; a feature by its name or its code, as krudo claim list lists them`
      return errResult(1, msg)
    }
    if (features.length > 1) {
      const codes = features.map((f) => f.code ?? f.id).join(', ')
      const msg = `krudo: "${target}" names ${features.length} features: ${codes} — name one by its code; krudo claim codes gives a code to a feature that has none`
      return errResult(1, msg)
    }
    const feature = features[0]
    const scope: GapsScope = brief !== undefined ? 'brief' : feature !== undefined ? 'feature' : 'product'
    const briefId = brief?.id ?? ''
    const existingProposals = brief !== undefined ? ((brief.proposals ?? []) as ReadonlyArray<GapProposal>) : []

    // A brief whose requirements are all agreed and that already holds
    // pending proposals: list them and stop. Settling what is on the table
    // costs no model call; --again asks the Critic to look once more.
    const agreedBrief =
      brief !== undefined && brief.requirements.length > 0 && brief.requirements.every((r) => r.agreed)
    const pendingProposals = existingProposals.filter((p) => p.status === 'pending')
    if (agreedBrief && pendingProposals.length > 0 && parsed.values.again !== true) {
      const nextCmd = settleNext(briefId, pendingProposals)
      return {
        exit: 0,
        result: {
          scope,
          brief: briefId,
          proposals: pendingProposals,
          notes: [],
          ruleOverrides: [],
          report: `krudo/briefs/${briefId}.json`,
          saved: true,
          next: nextCmd
        },
        text: listing(`Brief ${briefId}`, pendingProposals, [], [nextCmd]),
        diagnostics: []
      }
    }

    // Build role context.
    let ctx: Awaited<ReturnType<typeof roleContext>>
    try {
      ctx = await roleContext(
        {
          index: indexed,
          pkgPath,
          brief,
          tags: feature !== undefined ? [feature.name] : (brief?.requirements.map((r) => r.placement.feature) ?? [])
        },
        critic
      )
    } catch (e) {
      const msg = `krudo: could not build role context: ${e instanceof Error ? e.message : String(e)}`
      return errResult(1, msg, scope, brief?.id ?? '')
    }

    // Build the Critic input. Its gate reads the dictionary the prompt was rendered from.
    const dictionary = ctx.dictionary

    const criticInput: CriticInput = {
      requirements:
        brief !== undefined
          ? requirementsOfBrief(brief)
          : requirementsOfClaims(feature !== undefined ? [feature] : dictionary.features),
      proposals: existingProposals.map((p) => ({ n: p.n, sentence: p.sentence, status: p.status })),
      dictionary,
      boundaries: dictionary.features.flatMap((f) => f.claims.flatMap((c) => c.boundaries))
    }

    // Run the Critic.
    const roleRunner = deps.runRole ?? runRole
    const proposal = await Effect.runPromise(
      roleRunner(critic, criticInput, `${ctx.context}\n\n${renderCriticInput(criticInput)}`, modelPort)
    )

    if (proposal.status === 'refused') {
      const msg = `krudo: the Critic refused: ${proposal.reasons.join('; ')}`
      return errResult(1, msg, scope, brief?.id ?? '')
    }

    const criticOutput = proposal.output!

    // Build notes.
    const notes: Array<string> = []
    // A note that names no requirement in scope says nothing, and is left out.
    for (const unit of disguisedTestsInScope(criticOutput, criticInput)) {
      const req = criticInput.requirements.find((r) => r.n === unit.requirementNumber)
      if (req) {
        notes.push(`Requirement ${unit.requirementNumber} ("${req.name}"): ${unit.why}`)
      } else {
        notes.push(`Requirement ${unit.requirementNumber}: ${unit.why}`)
      }
    }

    // Gaps are saved only on a brief whose requirements are all agreed: they
    // become proposals the user can agree. Everywhere else there is nothing to
    // save them to, so they are listed and no file is touched.
    const saved = brief !== undefined && brief.requirements.length > 0 && brief.requirements.every((r) => r.agreed)
    const ruleOverrides = ctx.ruleOverrides.map((r) => ({ rule: r.rule, reason: r.reason }))
    const heading =
      scope === 'brief' ? `Brief ${briefId}` : feature !== undefined ? `Feature ${feature.name}` : 'Product'

    // -----------------------------------------------------------------------
    // Saved: a brief whose requirements are all agreed
    // -----------------------------------------------------------------------
    if (brief !== undefined && saved) {
      // Dedup: what an agreed requirement or an existing proposal already
      // says is not proposed again, word for word or in other words.
      const recorded = [
        ...brief.requirements.map((r) => ({ kind: 'requirement' as const, n: r.n, sentence: r.name })),
        ...existingProposals.map((p) => ({ kind: 'proposal' as const, n: p.n, sentence: p.sentence }))
      ]
      const { kept, dropped } = await dedupeGaps(criticOutput.missingClaims, recorded, deps)
      notes.push(...dropped)

      // Number the new proposals after the ones the brief already has.
      let n = existingProposals.length > 0 ? Math.max(...existingProposals.map((p) => p.n)) : 0
      const newProposals: Array<GapProposal> = []
      for (const gap of kept) {
        n++
        newProposals.push(proposalOf(gap, n))
      }

      // The brief needs to be in gap-check state to hold proposals; set it if needed.
      const briefState = brief.state === 'agreed' || brief.state === 'gap-check' ? 'gap-check' : brief.state
      saveBrief(pkgPath, {
        ...brief,
        state: briefState as Brief['state'],
        proposals: [...existingProposals, ...newProposals]
      })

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

      const nextCmd =
        newProposals.length > 0
          ? settleNext(brief.id, newProposals)
          : `No gaps found. Run \`krudo brief generate ${brief.id}\` to proceed.`

      return {
        exit: 0,
        result: {
          scope,
          brief: brief.id,
          proposals: newProposals,
          notes,
          ruleOverrides,
          report: `krudo/briefs/${brief.id}.json`,
          saved: true,
          next: nextCmd
        },
        text: listing(heading, newProposals, notes, [nextCmd]),
        diagnostics: []
      }
    }

    // -----------------------------------------------------------------------
    // Not saved: listed only
    // -----------------------------------------------------------------------
    const gaps = criticOutput.missingClaims.map((gap, i) => proposalOf(gap, i + 1))

    // One line that says nothing was saved and why, then how to take a gap up.
    const notSaved =
      scope === 'brief'
        ? `Nothing was saved: the requirements of brief ${briefId} are not agreed yet. Agreeing them is the user's command: krudo brief agree ${briefId} requirements.`
        : 'Nothing was saved: there is no brief to save to.'
    const first = gaps[0]
    const takeUp = `To take one up: krudo brief "${first?.sentence ?? ''}"`
    const nextCmd = first !== undefined ? `${notSaved} ${takeUp}` : 'krudo done'

    return {
      exit: 0,
      result: {
        scope,
        brief: briefId,
        proposals: gaps,
        notes,
        ruleOverrides,
        report: '',
        saved: false,
        next: nextCmd
      },
      text: listing(heading, gaps, notes, first !== undefined ? [notSaved, takeUp] : ['No gaps found.']),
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
