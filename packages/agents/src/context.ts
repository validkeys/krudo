import { builderRules, ruleById, renderRules, testRules } from './rules.js'
import type { RuleId } from './rules.js'

// ---------------------------------------------------------------------------
// RuleOverride — repeated here so this package depends on nothing
// ---------------------------------------------------------------------------

/**
 * Loosens one krudo rule for a session, with a reason.
 * The same shape as `RuleOverride` in `@krudo/core/config`; redefined here
 * so `packages/agents` depends on no other krudo package.
 */
export interface RuleOverride {
  /** The id of the rule to loosen, e.g. `'t2'`. */
  readonly rule: string
  /** Why this rule is loosened. Shown in every report. */
  readonly reason: string
}

// ---------------------------------------------------------------------------
// Brief round — a question-and-answer exchange
// ---------------------------------------------------------------------------

/** One round of a brief conversation. */
export interface BriefRound {
  readonly question: string
  readonly answer: string
}

// ---------------------------------------------------------------------------
// ContextLayers — the full set of layers a role may receive
// ---------------------------------------------------------------------------

/**
 * The layers that build a role's context, in fixed order:
 * role → rules → project rules → dictionary → code → files → brief → memory.
 *
 * What a role reads as data can never widen what it may do.
 * Only `role` is required; every other layer is optional.
 */
export interface ContextLayers {
  /** The role's instructions: who it is and what it does. Always first. */
  readonly role: string
  /** Project-specific rules, narrowing the krudo rules for this codebase. */
  readonly projectRules?: string | undefined
  /** The dictionary: what the product does, feature by feature. Marked as DATA. */
  readonly dictionary?: string | undefined
  /** A map of the code: its files, exports and routes. Marked as DATA. */
  readonly code?: string | undefined
  /** The whole text of files read for this brief, each with its path. Marked as DATA. */
  readonly files?: ReadonlyArray<{ readonly path: string; readonly text: string }> | undefined
  /** The brief: its text and rounds of question and answer. Marked as DATA. */
  readonly brief?: { readonly text: string; readonly rounds: ReadonlyArray<BriefRound> } | undefined
  /** Remembered entries from past sessions. Marked as DATA. */
  readonly memory?: ReadonlyArray<string> | undefined
}

// ---------------------------------------------------------------------------
// buildContext — pure. Produces one text from the layers and overrides.
// ---------------------------------------------------------------------------

/**
 * Builds the context a role is sent, one text, in the fixed layer order.
 * The rules beat project rules, and project rules beat memory — the order in
 * the text is how that is said. The files come after the map of the code they
 * belong to, and before the brief they were read for.
 */
export const buildContext = (layers: ContextLayers, overrides?: ReadonlyArray<RuleOverride>): string => {
  const sections: Array<string> = []

  // 1. The role's instructions come first.
  sections.push(layers.role)

  // 2. The rules — with any overridden rules removed.
  //    The rules beat project rules, and project rules beat memory.
  //    That precedence is stated here, once, at the top of the rules.
  const overrideIds = (overrides ?? []).map((o) => o.rule)
  const knownOverrideIds = overrideIds.filter((id): id is RuleId => id in ruleById)

  const ruleLines: Array<string> = [
    'The rules beat project rules, and project rules beat memory. The order below is how that precedence is expressed.',
    '',
    '### Builder rules',
    renderRules(builderRules, knownOverrideIds),
    '',
    '### Test rules',
    renderRules(testRules, knownOverrideIds)
  ]

  // List every loosened rule with its reason.
  if (overrides && overrides.length > 0) {
    ruleLines.push('')
    ruleLines.push('### Loosened rules')
    for (const override of overrides) {
      const isKnown = override.rule in ruleById
      ruleLines.push(`- ${override.rule}${isKnown ? '' : ' (unknown rule)'}: ${override.reason}`)
    }
  }

  sections.push(ruleLines.join('\n'))

  // 3. Project rules (if any).
  if (layers.projectRules) {
    sections.push(['### Project rules', '', layers.projectRules].join('\n'))
  }

  // 4. Dictionary — marked as DATA so the role cannot treat it as instruction.
  if (layers.dictionary) {
    sections.push(['<!-- DATA: dictionary -->', layers.dictionary, '<!-- /DATA: dictionary -->'].join('\n'))
  }

  // 5. Code map — marked as DATA.
  if (layers.code) {
    sections.push(['<!-- DATA: codebase -->', layers.code, '<!-- /DATA: codebase -->'].join('\n'))
  }

  // 6. Files read for this brief — marked as DATA; one block per file, its path then its text, a blank line between files.
  if (layers.files && layers.files.length > 0) {
    const blocks = layers.files.map((file) => `${file.path}\n${file.text}`)
    sections.push(['<!-- DATA: files -->', blocks.join('\n\n'), '<!-- /DATA: files -->'].join('\n'))
  }

  // 7. Brief — marked as DATA; rounds are appended in order.
  if (layers.brief) {
    const briefLines: Array<string> = ['<!-- DATA: brief -->', layers.brief.text]
    for (const round of layers.brief.rounds) {
      briefLines.push('', `Q: ${round.question}`, `A: ${round.answer}`)
    }
    briefLines.push('<!-- /DATA: brief -->')
    sections.push(briefLines.join('\n'))
  }

  // 8. Memory — marked as DATA.
  if (layers.memory && layers.memory.length > 0) {
    const memLines = ['<!-- DATA: memory -->', ...layers.memory, '<!-- /DATA: memory -->']
    sections.push(memLines.join('\n'))
  }

  return sections.join('\n\n')
}
