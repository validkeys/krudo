import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// ChangeFile — one file of a diff, as every change role reads it
// ---------------------------------------------------------------------------

/**
 * One file a change's diff holds: its path under the krudo root, how it
 * differs, its hunks as git prints them, and how many lines it has at the
 * head. A deleted file has no lines and only removals in its hunks.
 */
export interface ChangeFile {
  readonly path: string
  /** `A` added, `M` modified, `D` deleted, `T` type changed. */
  readonly status: string
  /** The lines of the file at the head; undefined for a deleted file. */
  readonly lines?: number | undefined
  /** The file's hunks, with the head line numbers in their `@@` heads; undefined when the diff could not be read. */
  readonly diff?: string | undefined
}

// ---------------------------------------------------------------------------
// SummarizerInput — what the Summarizer is given
// ---------------------------------------------------------------------------

/** What the Summarizer is given: the change's files with their hunks, and the design and brief it is linked to. */
export interface SummarizerInput {
  /** The change's target as it was given: `pr:12`, `branch:feat/x`, `a..b`. */
  readonly target: string
  /** A pull request's title, when the target is one. */
  readonly title?: string | undefined
  /** Every file of the diff. */
  readonly files: ReadonlyArray<ChangeFile>
  /** The linked design, when there is one. */
  readonly design?: { readonly goal: string; readonly summary: string } | undefined
  /** The linked brief: its text and the requirements the user agreed, when there is one. */
  readonly brief?: { readonly text: string; readonly requirements: ReadonlyArray<string> } | undefined
}

// ---------------------------------------------------------------------------
// SummarizerOutput — C6
// ---------------------------------------------------------------------------

/** One file of the diff and what the change does to it. */
export const FileDigest = Schema.Struct({
  path: Schema.NonEmptyString,
  digest: Schema.NonEmptyString
})

/** The Summarizer's output (C6): what the change does, and one digest per file of the diff. */
export const SummarizerOutput = Schema.Struct({
  summary: Schema.NonEmptyString,
  files: Schema.Array(FileDigest)
})
export type SummarizerOutput = typeof SummarizerOutput.Type

/**
 * Whether a word in backticks cites a file. It has no space in it, it is not
 * a package name (`@scope/name`) and not a url, and krudo can see it is a
 * path: it holds a path separator, or `exists` finds a file of that name. A
 * bare word krudo cannot find — `cart.total`, `Effect.gen` — is a name in
 * code, and cites nothing.
 */
export const isCitedPath = (word: string, exists?: (word: string) => boolean): boolean =>
  !/\s/.test(word) && !word.startsWith('@') && !word.includes('://') && (word.includes('/') || exists?.(word) === true)

/** Every path a text cites in backticks. `exists` is what tells a bare file name from a name in code. */
export const citedPaths = (text: string, exists?: (word: string) => boolean): ReadonlyArray<string> =>
  [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!).filter((word) => isCitedPath(word, exists))

// ---------------------------------------------------------------------------
// summarizer — the Role
// ---------------------------------------------------------------------------

/**
 * The Summarizer role.
 *
 * Given the files of a change and what each one's hunks do, it says what the
 * change does and gives one digest per file. A routine call: it describes
 * what is there and judges nothing. Its gate is code: the digests cover
 * exactly the files of the diff, and nothing outside the diff is cited.
 */
export const summarizer: Role<SummarizerInput, SummarizerOutput> = {
  name: 'summarizer',
  kind: 'routine',

  instructions: `You are the Summarizer for a change to a software project that uses krudo.

You are given the files the change's diff holds, each with its hunks, and the design and brief the change is linked to when it is linked to any. Say what the change does, in business terms, and give one digest per file of the diff: what the change does to that file. A deleted file gets a digest too.

Rules:
- The summary says what will be different because of this change. Write it for the user, who has not read the diff.
- Name every file of the diff exactly once, under the path the diff gives it, and name no other file.
- Cite a file in backticks only when it is one of the diff's files.
- Describe what the diff does. Do not review it, do not judge it, and do not propose anything.

Respond with valid JSON:
{
  "summary": "<what the change does>",
  "files": [
    { "path": "<file>", "digest": "<what the change does to this file>" }
  ]
}`,

  schema: SummarizerOutput,

  gate: (output: SummarizerOutput, input: SummarizerInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []
    const diff = new Set(input.files.map((file) => file.path))
    const digested = new Set<string>()
    for (const file of output.files) {
      if (!diff.has(file.path)) reasons.push(`"${file.path}" is not a file of the diff.`)
      if (digested.has(file.path)) reasons.push(`"${file.path}" is digested twice.`)
      digested.add(file.path)
      for (const cited of citedPaths(file.digest)) {
        if (!diff.has(cited)) reasons.push(`"${cited}" is cited, and is not a file of the diff.`)
      }
    }
    for (const path of diff) if (!digested.has(path)) reasons.push(`"${path}" is in the diff and has no digest.`)
    for (const cited of citedPaths(output.summary)) {
      if (!diff.has(cited)) reasons.push(`"${cited}" is cited, and is not a file of the diff.`)
    }
    return reasons
  }
}

// ---------------------------------------------------------------------------
// renderSummarizerInput — the input as the prompt shows it
// ---------------------------------------------------------------------------

/** The files of a diff as every change role lists them: the path, how it differs, and its hunks. */
export const renderChangeFiles = (files: ReadonlyArray<ChangeFile>): ReadonlyArray<string> =>
  files.flatMap((file) => [
    `### ${file.path} (${file.status}${file.lines === undefined ? '' : `, ${file.lines} lines`})`,
    '',
    ...(file.diff === undefined ? ['(no hunks could be read)'] : file.diff.split('\n')),
    ''
  ])

/** The Summarizer's input as text, after the context: what was given, so the answer can be checked against it. */
export const renderSummarizerInput = (input: SummarizerInput): string => {
  const lines: Array<string> = ['## The change', '', `Target: ${input.target}`]
  if (input.title !== undefined) lines.push(`Title: ${input.title}`)
  lines.push('', `## The files of the diff (${input.files.length})`, '', ...renderChangeFiles(input.files))
  if (input.design !== undefined) {
    lines.push('## The design it is linked to', '', `Goal: ${input.design.goal}`, '', input.design.summary, '')
  }
  if (input.brief !== undefined) {
    lines.push('## The brief it is linked to', '', input.brief.text, '')
    if (input.brief.requirements.length > 0) {
      lines.push('The requirements the user agreed:', ...input.brief.requirements.map((r) => `- ${r}`), '')
    }
  }
  return lines.join('\n').trimEnd()
}
