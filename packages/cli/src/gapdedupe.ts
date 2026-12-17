import { Effect } from 'effect'
import { judge, renderJudgeInput, runRole, verdictFor, type CriticGap, type JudgeInput } from '@krudo/agents'
import { modelPort } from './roleport.js'

// ---------------------------------------------------------------------------
// RecordedGap
// ---------------------------------------------------------------------------

/** One situation already recorded: an agreed requirement, or a proposal on the brief. */
export interface RecordedGap {
  /** What kind of record it is. */
  readonly kind: 'requirement' | 'proposal'
  /** The record's number in its own list. */
  readonly n: number
  /** The sentence the record keeps. */
  readonly sentence: string
}

/** The external dependencies dedupeGaps needs. Tests pass their own runner. */
export interface DedupeDeps {
  /** Runs a role against the model. Defaults to the real runRole. */
  readonly runRole?: typeof runRole | undefined
}

// ---------------------------------------------------------------------------
// dedupeGaps
// ---------------------------------------------------------------------------

/** Two sentences say the same thing when they match word for word, ignoring case and padding. */
const sameSentence = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Weeds the gaps that restate what is already recorded out of the Critic's
 * proposal, in two passes.
 *
 * First an exact match drops word-for-word restatements of an agreed
 * requirement or an existing proposal, in any status, with no model call.
 * Then the Judge, one batched call, says which of the survivors still say a
 * situation that is already recorded, even in different words. An uncertain
 * or refused verdict keeps the sentence: the Judge's word is never allowed to
 * cost a genuine gap. Every drop comes back with its reason, so the caller
 * can show what was left out and why.
 */
export const dedupeGaps = async (
  gaps: ReadonlyArray<CriticGap>,
  recorded: ReadonlyArray<RecordedGap>,
  deps: DedupeDeps = {}
): Promise<{ kept: ReadonlyArray<CriticGap>; dropped: ReadonlyArray<string> }> => {
  const dropped: Array<string> = []

  // Pass one: the exact-match safety net.
  const afterExact = gaps.filter((gap) => {
    const hit = recorded.find((record) => sameSentence(record.sentence, gap.sentence))
    if (hit !== undefined) {
      dropped.push(`Duplicate dropped: "${gap.sentence}" — it says the same as ${hit.kind} ${hit.n}.`)
      return false
    }
    return true
  })
  if (afterExact.length === 0 || recorded.length === 0) {
    return { kept: afterExact, dropped }
  }

  // Pass two: the Judge, one batched call.
  const judgeInput: JudgeInput = {
    sentences: afterExact.map((gap, i) => ({ n: i + 1, sentence: gap.sentence })),
    recorded
  }
  const roleRunner = deps.runRole ?? runRole
  const answer = await Effect.runPromise(
    roleRunner(judge, judgeInput, `${judge.instructions}\n\n${renderJudgeInput(judgeInput)}`, modelPort)
  )

  if (answer.status === 'refused' || answer.output === undefined) {
    dropped.push(`The judge was refused (${answer.reasons.join('; ')}); every gap is kept.`)
    return { kept: afterExact, dropped }
  }

  const output = answer.output
  const kept: Array<CriticGap> = []
  afterExact.forEach((gap, i) => {
    const verdict = verdictFor(output, i + 1)
    if (verdict.duplicate === 'yes') {
      const target = verdict.matchedTo ?? 'what is already recorded'
      const why = verdict.reason !== undefined && verdict.reason !== '' ? `: ${verdict.reason}` : ''
      dropped.push(`Duplicate dropped: "${gap.sentence}" — the judge matched it to ${target}${why}.`)
      return
    }
    kept.push(gap)
  })
  return { kept, dropped }
}
