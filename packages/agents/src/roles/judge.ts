import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// JudgeInput
// ---------------------------------------------------------------------------

/** One new sentence proposed as a gap, to be judged. */
export interface JudgeSentence {
  /** The sentence's number among those to judge, 1-based. */
  readonly n: number
  /** The sentence itself. */
  readonly sentence: string
}

/**
 * One situation already recorded: an agreed requirement, or a gap proposal
 * already kept on the brief.
 */
export interface JudgeRecord {
  /** What kind of record it is. */
  readonly kind: 'requirement' | 'proposal'
  /** The record's number in its own list. */
  readonly n: number
  /** The sentence the record keeps. */
  readonly sentence: string
}

/**
 * What the Judge is given.
 *
 * The Judge reads only sentences and records. It is never given the
 * dictionary, the code, or the implementation: whether two sentences say the
 * same business situation needs no project context.
 */
export interface JudgeInput {
  /** The new sentences to judge. */
  readonly sentences: ReadonlyArray<JudgeSentence>
  /** What is already recorded, to judge against. */
  readonly recorded: ReadonlyArray<JudgeRecord>
}

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/**
 * One verdict on one new sentence.
 */
export const GapVerdict = Schema.Struct({
  /**
   * The 1-based number of the judged sentence. A model sometimes writes the
   * number as a string, which reads the same, so both are accepted.
   */
  n: Schema.Union([Schema.Number, Schema.NumberFromString]),
  /**
   * Whether the sentence says the same business situation as one already
   * recorded: "yes", "no", or "uncertain". An unknown word reads as
   * uncertain, which keeps the sentence.
   */
  duplicate: Schema.String,
  /** What the sentence duplicates, e.g. "requirement 2" or "proposal 4". Said when duplicate is yes. */
  matchedTo: Schema.optional(Schema.String),
  /** Why the verdict is what it is. */
  reason: Schema.optional(Schema.String)
})
export type GapVerdict = typeof GapVerdict.Type

/** The full output the Judge returns. */
export const JudgeOutput = Schema.Struct({
  /** One verdict per sentence to judge. */
  verdicts: Schema.Array(GapVerdict)
})
export type JudgeOutput = typeof JudgeOutput.Type

// ---------------------------------------------------------------------------
// judge — the Role
// ---------------------------------------------------------------------------

/**
 * The Judge role.
 *
 * Given new sentences proposed as gaps and what is already recorded, the
 * Judge says which of them restate a recorded situation, even in different
 * words. It is the dedup pass behind gap discovery: the Critic proposes, the
 * Judge weeds out what is already on the table, the user agrees what is left.
 * It decides; it never writes.
 */
export const judge: Role<JudgeInput, JudgeOutput> = {
  name: 'judge',
  kind: 'judgment',

  instructions: `You are the Judge for a software project.

You are given new sentences proposed as gaps, and what is already recorded: the
requirements agreed for the work, and the gap proposals already kept. For each
new sentence, decide whether it says the same business situation as one already
recorded, even in different words.

Rules:
- Judge each new sentence against what is already recorded, never against the other new sentences.
- Judge the situation, not the words: when a new sentence and a recorded one would be broken by the same business rule, they are the same situation.
- Answer "yes" only when the same situation is clearly already recorded.
- When you answer yes, name what it duplicates in matchedTo, e.g. "requirement 2" or "proposal 4".
- When unsure, answer "uncertain". An uncertain sentence is kept, never dropped.
- Every sentence gets exactly one verdict.

Respond with valid JSON matching the JudgeOutput schema:
{
  "verdicts": [
    {
      "n": 1,
      "duplicate": "yes" | "no" | "uncertain",
      "matchedTo": "<what it duplicates, when yes>",
      "reason": "<why, when yes or uncertain>"
    }
  ]
}`,

  schema: JudgeOutput,

  gate: (output: JudgeOutput, input: JudgeInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []

    // One verdict per sentence, and no verdict for a sentence that does not exist.
    const judged = new Set<number>()
    for (const verdict of output.verdicts) {
      if (typeof verdict.n !== 'number' || Number.isNaN(verdict.n)) continue
      if (!input.sentences.some((s) => s.n === verdict.n)) {
        reasons.push(`A verdict names sentence ${verdict.n}, which is not among the sentences to judge.`)
        continue
      }
      if (judged.has(verdict.n)) reasons.push(`Two verdicts name sentence ${verdict.n}.`)
      judged.add(verdict.n)
    }
    for (const sentence of input.sentences) {
      if (!judged.has(sentence.n)) reasons.push(`No verdict for sentence ${sentence.n}.`)
    }

    return reasons
  }
}

// ---------------------------------------------------------------------------
// Reading the verdicts
// ---------------------------------------------------------------------------

/** A verdict as the caller reads it: a word plus what it matched. */
export interface Verdict {
  /** yes drops the sentence; no and uncertain keep it. */
  readonly duplicate: 'yes' | 'no' | 'uncertain'
  /** What the sentence duplicates, as the Judge named it. */
  readonly matchedTo?: string | undefined
  /** The Judge's reason. */
  readonly reason?: string | undefined
}

/**
 * A duplicate word outside the three reads as uncertain, which keeps the
 * sentence: an invented category must not cost a genuine gap.
 */
const wordOf = (duplicate: string): Verdict['duplicate'] => {
  const word = duplicate.trim().toLowerCase()
  return word === 'yes' ? 'yes' : word === 'no' ? 'no' : 'uncertain'
}

/**
 * The verdict for one sentence. A missing verdict reads as uncertain: the
 * Judge's silence keeps the sentence, never drops it.
 */
export const verdictFor = (output: JudgeOutput, n: number): Verdict => {
  const verdict = output.verdicts.find((v) => v.n === n)
  if (verdict === undefined) return { duplicate: 'uncertain' }
  return { duplicate: wordOf(verdict.duplicate), matchedTo: verdict.matchedTo, reason: verdict.reason }
}

// ---------------------------------------------------------------------------
// renderJudgeInput
// ---------------------------------------------------------------------------

/** The Judge's input as text, for its prompt. */
export const renderJudgeInput = (input: JudgeInput): string => {
  const lines: Array<string> = ['<!-- DATA: what is already recorded -->']
  if (input.recorded.length === 0) lines.push('(none)')
  for (const record of input.recorded) {
    lines.push(`${record.kind} ${record.n}. ${record.sentence}`)
  }
  lines.push('<!-- /DATA -->', '', '<!-- DATA: new sentences to judge -->')
  if (input.sentences.length === 0) lines.push('(none)')
  for (const sentence of input.sentences) {
    lines.push(`${sentence.n}. ${sentence.sentence}`)
  }
  lines.push('<!-- /DATA -->')
  return lines.join('\n')
}
