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
 * commands (krudo-goalposts, krudo-build) arrive in their own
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
  },
  {
    name: 'krudo-brief',
    description:
      'Use when the user brings work to do — a new feature, a bug fix or a change. Opens a brief and runs the Analyst, then relays questions and answers until the user agrees the requirements.',
    text: skill(
      'krudo-brief',
      'Use when the user brings work to do — a new feature, a bug fix or a change. Opens a brief and runs the Analyst, then relays questions and answers until the user agrees the requirements.',
      `## When a piece of work arrives

The user typed a brief — a new feature, a bug fix or a change. Hand it to krudo, relay what comes back, and stop where only the user can go on.

**Only the user agrees.** Never run \`krudo agree\` yourself.

### Steps

1. Send the whole brief to krudo with \`krudo brief "<text>"\` (or \`--file=<path>\`).
2. Read the requirements and open questions krudo prints.
3. Put every question to the user **as written**, with its options. A question's options come with krudo's recommendation marked; say which one krudo recommends. The user answers with an option or in their own words.
4. Return the user's words **as written** with \`krudo answer <brief> "<their words>"\`.
5. Repeat steps 2-4 until there are no more open questions.
6. Tell the user the requirements list and ask them to agree it. Only the user runs:
   \`\`\`
   krudo agree <brief> requirements
   \`\`\``
    )
  },
  {
    name: 'krudo-goalposts',
    description:
      'Use when `krudo agree <brief> requirements` has been run. The requirements are agreed; now the builder asks krudo to write the tests and the user approves them.',
    text: skill(
      'krudo-goalposts',
      'Use when `krudo agree <brief> requirements` has been run. The requirements are agreed; now the builder asks krudo to write the tests and the user approves them.',
      `## When the requirements are agreed

The user has run \`krudo agree <brief> requirements\`. The goalposts phase writes the claims. Only the user freezes them.

**Only the user approves the tests.** Never run \`krudo agree <brief> tests\` yourself.

### Steps

1. Run \`krudo generate <brief>\` to start the gap check.
2. Read each gap the Critic proposes. Put each one to the user, one at a time.
3. For each gap the user accepts, run:
   \`\`\`
   krudo agree <brief> proposal <n>
   \`\`\`
4. When all gaps are settled, run \`krudo generate <brief>\` again to have the Author write the claims.
5. When the tests are proposed, tell the user and ask them to review and approve. Only the user runs:
   \`\`\`
   krudo agree <brief> tests
   \`\`\`
6. If the user wants changes, relay their words with \`krudo answer <brief> "<their words>"\`.

**Never edit a claim.** To change a test, use \`krudo answer\`.`
    )
  },
  {
    name: 'krudo-build',
    description:
      'Use from the moment the goalposts are frozen until the work is done. Guides the builder through healing failing tests, reviewing progress and finding gaps.',
    text: skill(
      'krudo-build',
      'Use from the moment the goalposts are frozen until the work is done. Guides the builder through healing failing tests, reviewing progress and finding gaps.',
      `## While building

The goalposts are frozen (\`krudo agree <brief> tests\` has been run). Now build the feature until every claim passes.

**Never edit a claim.** Claims are the goalposts — the builder moves the code to meet them.

### When a test fails

Ask krudo what act must do now:
\`\`\`
krudo heal <brief> <claim> [--executor <key>] [--request "<what changed>"]
\`\`\`

- If krudo accepts the change, the test now passes. Continue.
- If krudo refuses and says the promise must change, tell the user. Only the user approves:
  \`\`\`
  krudo agree <brief> change <n>
  \`\`\`
  This is an amendment: the claims already frozen are not touched. Then run \`krudo generate <brief>\` to write the amended claim, and the user agrees the tests again with \`krudo agree <brief> tests\`.

### To check progress

Ask krudo whether the work is on course:
\`\`\`
krudo review [<brief>]
\`\`\`

Read every foul and every guard rail. Fix fouls before stopping.

### To find gaps

Ask krudo which business situations are not yet claimed, for the whole product, for one feature, or for the brief:
\`\`\`
krudo gaps [<feature | brief>]
\`\`\`

On a frozen brief the gaps are saved and agreeing one is an amendment: krudo writes the claim for it, the gate proves it, and only the user freezes it again. Put each gap to the user. For each one the user accepts, run:
\`\`\`
krudo agree <brief> proposal <n>
\`\`\`
Then run \`krudo generate <brief>\`, and the user agrees the tests again:
\`\`\`
krudo agree <brief> tests
\`\`\`

### Never

- Never edit a claim file by hand.
- Never add a skip, a stub or a sleep to a test.
- Never call \`krudo agree\` for requirements, tests or changes on behalf of the user.`
    )
  }
]
