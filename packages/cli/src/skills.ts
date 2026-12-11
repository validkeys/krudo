import { renderRules, builderRules } from '@krudo/agents'

/** A skill in the Agent Skills format, ready to write as a SKILL.md. */
export interface Skill {
  /** Lower-case, hyphen-separated name, e.g. "krudo-done". */
  readonly name: string
  /** Third-person description: tells an agent host when to load this skill. */
  readonly description: string
  /** The full text of the SKILL.md, including frontmatter. */
  readonly text: string
}

/**
 * Builds the text of a SKILL.md.
 *
 * The frontmatter carries name and description. The body always opens by
 * directing the builder to krudo/AGENTS.md, then lists the five rules for
 * builders word for word, then adds the skill-specific body.
 */
export const skill = (name: string, description: string, body: string): string => {
  // The pointer to krudo/AGENTS.md must be the first content line,
  // so the builder always reads the project rules before acting.
  const intro = 'Before acting, read `krudo/AGENTS.md` in this repository.'
  const rulesSection = `## Rules for builders\n\n${renderRules(builderRules)}`
  return (
    `---
name: ${name}
description: ${description}
---

${intro}

${rulesSection}

${body}`.trimEnd() + '\n'
  )
}

/**
 * All skills this krudo ships.
 *
 * A skill names only commands that are registered. Skills that name later
 * commands (krudo-brief, krudo-goalposts, krudo-build) arrive in their own
 * milestones, once those commands exist.
 */
export const skills: ReadonlyArray<Skill> = [
  {
    name: 'krudo-done',
    description: 'Use before stopping any piece of work. Run `krudo done` and stop only when it passes.',
    text: skill(
      'krudo-done',
      'Use before stopping any piece of work. Run `krudo done` and stop only when it passes.',
      `## Before stopping

1. Run \`krudo done\`.
2. When it passes, stop.
3. When it does not pass, read the reasons it prints.
4. Fix the code — never a claim.
5. Ask again.`
    )
  }
]
