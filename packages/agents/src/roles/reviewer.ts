import { Schema } from 'effect'
import type { Role } from '../role.js'
import { ReviewFinding } from './planner.js'
import { renderChangeFiles, type ChangeFile } from './summarizer.js'

// ---------------------------------------------------------------------------
// ReviewerInput — what the Reviewer is given
// ---------------------------------------------------------------------------

/** The lines a diff changed in one file at the head: inclusive ranges, in the order of the diff. */
export interface ChangedLines {
  readonly path: string
  readonly ranges: ReadonlyArray<readonly [number, number]>
}

/** What the Reviewer is given: the change's files with their hunks, the contract it is held to, and what the blocking checks found. */
export interface ReviewerInput {
  readonly target: string
  /** A pull request's title, when the target is one. */
  readonly title?: string | undefined
  /** Every file of the diff. */
  readonly files: ReadonlyArray<ChangeFile>
  /** The linked design, when there is one: its goal, its summary, its interfaces and its tasks. */
  readonly design?:
    | {
        readonly goal: string
        readonly summary: string
        readonly interfaces: ReadonlyArray<{
          readonly name: string
          readonly signature: string
          readonly path: string
          readonly new: boolean
        }>
        readonly tasks: ReadonlyArray<{
          readonly id: string
          readonly title: string
          readonly paths: ReadonlyArray<string>
        }>
      }
    | undefined
  /** The linked brief: its text and the requirements the user agreed, when there is one. */
  readonly brief?: { readonly text: string; readonly requirements: ReadonlyArray<string> } | undefined
  /** What the blocking checks found, as the user reads them. */
  readonly items: ReadonlyArray<string>
  /** The `path:line` of every blocking finding that has a line: a review finding may not repeat one. */
  readonly gateAnchors: ReadonlyArray<string>
  /** The lines the diff changed in each file at the head: a finding is anchored on one of them. */
  readonly changedLines: ReadonlyArray<ChangedLines>
}

// ---------------------------------------------------------------------------
// ReviewerOutput — C7
// ---------------------------------------------------------------------------

/** The Reviewer's output (C7): the risks, the missing tests and the drift, each anchored where it applies. */
export const ReviewerOutput = Schema.Struct({
  findings: Schema.Array(ReviewFinding)
})
export type ReviewerOutput = typeof ReviewerOutput.Type

/** Whether a line is among a file's changed lines. */
export const lineChanged = (changed: ChangedLines | undefined, line: number): boolean =>
  changed?.ranges.some(([from, to]) => line >= from && line <= to) ?? false

// ---------------------------------------------------------------------------
// reviewer — the Role
// ---------------------------------------------------------------------------

/**
 * The Reviewer role.
 *
 * Given the files of a change and what each one's hunks do, the contract the
 * change is held to and what the blocking checks already found, it names
 * every risk it can see: what may break, what no test covers, where the
 * change drifts from what was agreed. A judgment. It advises: every finding
 * is anchored on a line the diff changed, and none repeats a blocking check.
 */
export const reviewer: Role<ReviewerInput, ReviewerOutput> = {
  name: 'reviewer',
  kind: 'judgment',

  instructions: `You are the Reviewer for a change to a software project that uses krudo.

You are given the files the change's diff holds, each with its hunks; the design and the brief the change is linked to when it is linked to any; and what krudo's blocking checks found already. Name every risk and every drift you can see: what may break, what no test covers, where the change departs from what was agreed.

Rules:
- Every finding names a file of the diff that exists at the head, a line the diff changed, a severity (error or warning) and a text that says what is wrong and what it would take.
- Do not repeat what the blocking checks found.
- Report only what you can see in the hunks and the contract. Invent nothing.
- When you see nothing, findings is empty.

Respond with valid JSON:
{
  "findings": [
    { "path": "<file>", "line": 12, "severity": "error"|"warning", "text": "<the risk, the missing test or the drift>" }
  ]
}`,

  schema: ReviewerOutput,

  gate: (output: ReviewerOutput, input: ReviewerInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []
    const files = new Map<string, ChangeFile>()
    for (const file of input.files) files.set(file.path, file)
    const anchors = new Set(input.gateAnchors)
    const changedOf = new Map(input.changedLines.map((changed) => [changed.path, changed]))
    for (const finding of output.findings) {
      const file = files.get(finding.path)
      if (file === undefined) {
        reasons.push(`"${finding.path}" is not a file of the diff.`)
        continue
      }
      if (file.status === 'D') {
        reasons.push(`"${finding.path}" is deleted by the diff: there is no line to anchor a finding on.`)
        continue
      }
      const where = `${finding.path}:${finding.line}`
      if (!Number.isInteger(finding.line) || finding.line < 1 || finding.line > (file.lines ?? 0)) {
        reasons.push(`${where} is not a line of the file (1 to ${file.lines ?? 0}).`)
        continue
      }
      if (!lineChanged(changedOf.get(finding.path), finding.line)) {
        reasons.push(`${where} is not a line the diff changed.`)
      }
      if (anchors.has(where)) reasons.push(`${where} repeats a finding of the blocking checks.`)
    }
    return reasons
  }
}

// ---------------------------------------------------------------------------
// renderReviewerInput — the input as the prompt shows it
// ---------------------------------------------------------------------------

/** The lines a diff changed in one file, as a prompt lists them. */
export const renderRanges = (ranges: ReadonlyArray<readonly [number, number]>): string =>
  ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ')

/** The Reviewer's input as text, after the context: what was given, so the answer can be checked against it. */
export const renderReviewerInput = (input: ReviewerInput): string => {
  const lines: Array<string> = ['## The change', '', `Target: ${input.target}`]
  if (input.title !== undefined) lines.push(`Title: ${input.title}`)
  lines.push('', `## The files of the diff (${input.files.length})`, '', ...renderChangeFiles(input.files))
  if (input.design !== undefined) {
    lines.push('## The design it is held to', '', `Goal: ${input.design.goal}`, '', input.design.summary, '')
    for (const iface of input.design.interfaces) {
      lines.push(
        `### Interface ${iface.name} (${iface.path}${iface.new ? ', new' : ''})`,
        '',
        '```ts',
        iface.signature,
        '```',
        ''
      )
    }
    for (const task of input.design.tasks) {
      lines.push(`- ${task.id} ${task.title}: ${task.paths.join(', ')}`)
    }
    lines.push('')
  }
  if (input.brief !== undefined) {
    lines.push('## The brief it is held to', '', input.brief.text, '')
    if (input.brief.requirements.length > 0) {
      lines.push('The requirements the user agreed:', ...input.brief.requirements.map((r) => `- ${r}`), '')
    }
  }
  lines.push('## What the blocking checks found', '')
  lines.push(input.items.length > 0 ? input.items.join('\n') : 'Every blocking check is clean.', '')
  lines.push('## The lines the diff changed', '')
  for (const changed of input.changedLines) lines.push(`- ${changed.path}: ${renderRanges(changed.ranges)}`)
  return lines.join('\n').trimEnd()
}
