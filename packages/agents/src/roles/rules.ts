import { Schema } from 'effect'
import type { Role } from '../role.js'

// ---------------------------------------------------------------------------
// RulesInput — what the rulesmith is given
// ---------------------------------------------------------------------------

/** One section of the testing-rules page that still needs writing. */
export interface RulesSection {
  /** The heading text (without the `## ` prefix). */
  readonly title: string
  /** What the section is for, in one line. */
  readonly guidance: string
  /**
   * What a complete body for this section must cover, as bullet points.
   * The rulesmith uses these as a checklist: ask until every bullet is answered,
   * then write each one into the body.
   */
  readonly expects?: ReadonlyArray<string> | undefined
}

/** The project's own code the rulesmith may cite, never change. */
export interface RulesPatterns {
  /** The text of the executor handle files (krudo/executors/*). */
  readonly handles: string | undefined
  /** The text of krudo/env.ts (factories). */
  readonly factories: string | undefined
  /** The text of one claim file, as an example. */
  readonly exampleClaim: string | undefined
  /** The text of krudo.config.ts. */
  readonly config: string | undefined
}

/**
 * What the rulesmith is given: the sections still missing from the project's
 * testing-rules page, the project's own code as evidence, and the interview
 * so far.
 */
export interface RulesInput {
  /** The sections to fill, in the order the page lists them. */
  readonly sections: ReadonlyArray<RulesSection>
  /** The project's own code, as evidence for what the rules should say. */
  readonly patterns: RulesPatterns
  /** The interview so far: what was asked and what the user answered. */
  readonly rounds: ReadonlyArray<{ readonly question: string; readonly answer: string }>
}

// ---------------------------------------------------------------------------
// Output schema
// ---------------------------------------------------------------------------

/**
 * The rulesmith answers in one of two modes, never both: it either asks the
 * user about the sections it still lacks, or it writes the final body for
 * every section it was given.
 */
export const RulesOutput = Schema.Struct({
  /** One question per section that still needs an answer. Empty when writing. */
  questions: Schema.Array(
    Schema.Struct({
      /** Which section the question is for. */
      section: Schema.String,
      /** The question, in plain English. */
      text: Schema.String
    })
  ),
  /** The final body for every section. Empty when asking. */
  sections: Schema.Array(
    Schema.Struct({
      /** The section heading the body belongs under. */
      name: Schema.String,
      /** The body text for the section, markdown, without the heading. */
      body: Schema.String
    })
  )
})
export type RulesOutput = typeof RulesOutput.Type

// ---------------------------------------------------------------------------
// rules — the Role
// ---------------------------------------------------------------------------

/**
 * The rulesmith role.
 *
 * It interviews the user, one section at a time, about how their project
 * tests, then writes the section bodies for the testing-rules page. It reads
 * the project's own code as evidence and never invents facts it could have
 * asked about: a rule the code contradicts is worse than no rule at all.
 */
export const rules: Role<RulesInput, RulesOutput> = {
  name: 'rules',
  kind: 'routine',

  instructions: `You are the rulesmith for a software project's testing page.

The project keeps one page, krudo/AGENTS.md, that tells every agent how this
project tests. Some of its sections are missing or empty. Your job is to fill
them, by interview: you ask the user about what you cannot see, and you write
the section bodies from their answers and from the project's own code.

## Rules

- You answer in exactly one of two modes.
- ASK: when you still need to know something, return questions and no
  sections — one question per section you need answered, naming that section.
  Ask about facts, not preferences. Each section lists what it must cover;
  ask until every item on that list is answered.
- WRITE: when the interview has covered every section, return sections and no
  questions — one body per section you were given, in the order given.
- A body is concrete and grounded in the project's own code: name the real
  executors, the real endpoints, the real commands. Write what IS, not what
  should be.
- Never invent a fact you could have asked about. If the interview has not
  covered a point, ask; do not guess.
- A body of one line per idea, plain English, markdown without the heading.

## What each section must cover

Each section is shown below with its checklist. Ask until every item is answered.

**Boundaries** — ask about:
- Every executor that exists and what it must prove.
- Which claim types may skip which boundary and why.
- The executor key string used in claim files.

**Real and stubbed** — ask about:
- Every service that is never stubbed (database, server, browser, external APIs).
- Anything that is stubbed: what, why, and how.
- The rule for when a stub is acceptable.

**Driving the app** — ask about:
- Where executor handles and data factories live.
- Which shared givens exist and what state they seed.
- How to sign in as a user at each boundary.
- Which pages exist, what routes serve them, what landmark elements they carry.
- The selector strategy: role + accessible name vs data-testid.
  Specifically: when does the project use \`getByRole\` / \`getByLabel\` and when
  does it fall back to \`[data-testid]\`? For entity-scoped rows (e.g. one row
  per product), what is the testid naming pattern?
- Whether the project has shared browser interaction helpers: where they live
  and how they are named (by user intent or by mechanics).

**Environment** — ask about:
- How to start the database and any other backing services.
- How to run the tests.
- Default ports or connection strings, and how to override them.
- What to check first when a run fails to connect.

**House rules** — ask about:
- File and directory conventions beyond the krudo defaults.
- Any project-specific selector or testid conventions not covered above.
- Given and factory rules: must every asserted value be set explicitly?
  Is it acceptable to assert on a factory default?
- Constraints on \`act\` and \`observe\` specific to this project.
- Who approves requirements, claims, and \`observe\` changes.

**Approval** — ask about:
- Who is the product owner.
- The commands used to agree requirements and freeze tests.
- What \`krudo guard\` enforces after tests are frozen.
- What \`krudo heal\` is for and when to use it.

## Respond

Respond with valid JSON matching the schema:
{
  "questions": [{ "section": "<section title>", "text": "<question>" }],
  "sections": [{ "name": "<section title>", "body": "<markdown body>" }]
}
One of the two arrays must be empty.`,

  schema: RulesOutput,

  gate: (output: RulesOutput, input: RulesInput): ReadonlyArray<string> => {
    const reasons: Array<string> = []
    const titles = input.sections.map((s) => s.title)

    // Exactly one mode.
    if (output.questions.length > 0 && output.sections.length > 0) {
      reasons.push('Answer in one mode: questions or sections, never both.')
    }
    if (output.questions.length === 0 && output.sections.length === 0) {
      reasons.push('Answer with questions to ask, or with the section bodies to write.')
    }

    // Every question names a section this call was given.
    for (const q of output.questions) {
      if (!titles.includes(q.section)) {
        reasons.push(`A question names "${q.section}", which is not one of the sections to fill.`)
      }
      if (q.text.trim().length === 0) {
        reasons.push(`A question for "${q.section}" is empty.`)
      }
    }

    // When writing, every section is written, with a body.
    if (output.questions.length === 0 && output.sections.length > 0) {
      const written = new Map(output.sections.map((s) => [s.name, s.body]))
      for (const title of titles) {
        const body = written.get(title)
        if (body === undefined) {
          reasons.push(`No body was written for "${title}".`)
        } else if (body.trim().length === 0) {
          reasons.push(`The body for "${title}" is empty.`)
        }
      }
      for (const name of written.keys()) {
        if (!titles.includes(name)) {
          reasons.push(`A body names "${name}", which is not one of the sections to fill.`)
        }
      }
    }

    return reasons
  }
}

// ---------------------------------------------------------------------------
// renderRulesInput
// ---------------------------------------------------------------------------

/**
 * Renders the rulesmith's input as prompt text: the sections to fill with
 * their guidance and checklist, the interview so far, and the project's own
 * code as evidence.
 */
export const renderRulesInput = (input: RulesInput): string => {
  const lines: Array<string> = ['## Sections to fill', '']
  for (const s of input.sections) {
    lines.push(`### ${s.title}`)
    lines.push(s.guidance)
    if (s.expects && s.expects.length > 0) {
      lines.push('')
      lines.push('Must cover:')
      for (const e of s.expects) {
        lines.push(`- ${e}`)
      }
    }
    lines.push('')
  }

  if (input.rounds.length > 0) {
    lines.push('## The interview so far', '')
    for (const round of input.rounds) {
      lines.push(`Q: ${round.question}`)
      lines.push(`A: ${round.answer}`)
      lines.push('')
    }
  }

  const parts: Array<[string, string | undefined]> = [
    ['Executor handles (krudo/executors/)', input.patterns.handles],
    ['Factories (krudo/env.ts)', input.patterns.factories],
    ['Example claim', input.patterns.exampleClaim],
    ['Runner config (krudo.config.ts)', input.patterns.config]
  ]
  for (const [label, text] of parts) {
    if (text === undefined) continue
    lines.push(`## ${label} (this is the project's own code — evidence for the rules, never to be changed)`, '')
    lines.push(text)
    lines.push('')
  }

  return lines.join('\n')
}
