import { Schema } from 'effect'
import type { Role } from '../role.js'
import { renderChangeFiles, type ChangeFile } from './summarizer.js'

// ---------------------------------------------------------------------------
// ExplainerInput — what the Explainer is given
// ---------------------------------------------------------------------------

/** A passage the user quoted: where it is, and its lines at the head. */
export interface Quote {
  readonly path: string
  /** The first quoted line, 1-based. */
  readonly from: number
  /** The last quoted line, 1-based. */
  readonly to: number
  readonly text: string
}

/** What the Explainer is given: a question about a quoted passage, the change around it, and the contract. */
export interface ExplainerInput {
  readonly target: string
  readonly question: string
  readonly quote: Quote
  /** Every file of the diff. */
  readonly files: ReadonlyArray<ChangeFile>
  /** The contract the change is held to: the linked design and the linked brief, either when there is one. */
  readonly contract: {
    readonly design?:
      | {
          readonly goal: string
          readonly summary: string
          readonly interfaces: ReadonlyArray<{
            readonly name: string
            readonly signature: string
            readonly path: string
          }>
        }
      | undefined
    readonly brief?: { readonly text: string; readonly requirements: ReadonlyArray<string> } | undefined
  }
}

// ---------------------------------------------------------------------------
// ExplainerOutput — C8
// ---------------------------------------------------------------------------

/** One place an answer rests on: a file of the diff and a line of it at the head. */
export const Citation = Schema.Struct({
  path: Schema.NonEmptyString,
  /** 1-based. */
  line: Schema.Number
})

/** How the quoted passage stands to the contract. */
export const Relation = Schema.Union([
  Schema.Literal('matches'),
  Schema.Literal('conflicts'),
  Schema.Literal('outside')
])

/** The Explainer's output (C8): how the passage stands to the contract, the answer, and where it rests. */
export const ExplainerOutput = Schema.Struct({
  relation: Relation,
  answer: Schema.NonEmptyString,
  citations: Schema.Array(Citation)
})
export type ExplainerOutput = typeof ExplainerOutput.Type

// ---------------------------------------------------------------------------
// explainer — the Role
// ---------------------------------------------------------------------------

/**
 * The Explainer role.
 *
 * Given a passage of a change the user quoted, the change around it and the
 * contract the change is held to, it answers the user's question and says
 * how the passage stands to that contract: it matches it, it conflicts with
 * it, or the contract says nothing about it. A judgment. Every claim rests
 * on a citation: a file of the diff and a line that exists at the head.
 */
export const explainer: Role<ExplainerInput, ExplainerOutput> = {
  name: 'explainer',
  kind: 'judgment',

  instructions: `You are the Explainer for a change to a software project that uses krudo.

The user quoted a passage of the change and asked a question about it. You are given the passage with where it is, the files of the change with their hunks, and the contract the change is held to: the interfaces of its design and the requirements of its brief. Answer the question from what you are given, and say how the passage stands to the contract.

Rules:
- relation is "matches" when the passage does what the contract says, "conflicts" when it does something else, and "outside" when the contract says nothing about it.
- Answer in the user's terms, and say plainly what you cannot tell.
- Every citation names a file of the change and a line of it at the head. Cite only what you were given.
- Invent nothing: no file, no line and no requirement that is not in what you were given.

Respond with valid JSON:
{
  "relation": "matches"|"conflicts"|"outside",
  "answer": "<the answer to the question>",
  "citations": [
    { "path": "<file>", "line": 12 }
  ]
}`,

  schema: ExplainerOutput,

  gate: (output: ExplainerOutput, input: ExplainerInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []
    const files = new Map<string, ChangeFile>()
    for (const file of input.files) files.set(file.path, file)
    for (const citation of output.citations) {
      const file = files.get(citation.path)
      if (file === undefined) {
        reasons.push(`"${citation.path}" is not a file of the diff.`)
        continue
      }
      if (!Number.isInteger(citation.line) || citation.line < 1 || citation.line > (file.lines ?? 0)) {
        reasons.push(`${citation.path}:${citation.line} is not a line of the file (1 to ${file.lines ?? 0}).`)
      }
    }
    return reasons
  }
}

// ---------------------------------------------------------------------------
// renderExplainerInput — the input as the prompt shows it
// ---------------------------------------------------------------------------

/** The Explainer's input as text, after the context: what was given, so the answer can be checked against it. */
export const renderExplainerInput = (input: ExplainerInput): string => {
  const { design, brief } = input.contract
  const lines: Array<string> = [
    '## The question',
    '',
    input.question,
    '',
    `## The quoted passage: ${input.quote.path}:${input.quote.from}-${input.quote.to}`,
    '',
    '```',
    input.quote.text,
    '```',
    '',
    `## The change (${input.target})`,
    '',
    `### The files of the diff (${input.files.length})`,
    '',
    ...renderChangeFiles(input.files)
  ]
  lines.push('## The contract', '')
  if (design !== undefined) {
    lines.push(`Goal: ${design.goal}`, '', design.summary, '')
    for (const iface of design.interfaces) {
      lines.push(`### Interface ${iface.name} (${iface.path})`, '', '```ts', iface.signature, '```', '')
    }
  }
  if (brief !== undefined) {
    lines.push(brief.text, '')
    if (brief.requirements.length > 0) {
      lines.push('The requirements the user agreed:', ...brief.requirements.map((r) => `- ${r}`), '')
    }
  }
  if (design === undefined && brief === undefined) lines.push('The change is linked to no design and to no brief.', '')
  return lines.join('\n').trimEnd()
}
