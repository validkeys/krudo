/**
 * The six section headings for krudo/AGENTS.md, in the order the spec names them.
 * Each heading is paired with a one-line guidance note (shown in the scaffold)
 * and an extended prompt used by the rulesmith interview and the ai check command.
 */
export interface ProjectRulesSection {
  /** The heading text (without the `## ` prefix). */
  readonly title: string
  /** One-line guidance under the heading — written into the scaffold by `krudo setup init`. */
  readonly guidance: string
  /**
   * What a complete section must cover, as bullet points.
   * Used by the rulesmith to know what to ask about and what to write.
   */
  readonly expects: ReadonlyArray<string>
}

/**
 * The six sections of krudo/AGENTS.md, in the order the spec names them.
 * `guidance` is the scaffold placeholder; `expects` drives the rulesmith interview.
 */
export const PROJECT_RULES_SECTIONS: ReadonlyArray<ProjectRulesSection> = [
  {
    title: 'Boundaries',
    guidance: 'Which executors exist, what each must prove, which claims may be proven at fewer.',
    expects: [
      'Name every executor (e.g. domain, api, browser) and what it proves.',
      'State which claim types may skip which boundary and why (e.g. a business rule needs no browser executor; an auth guard needs no domain executor).',
      'State the executor key string used in the claim files (e.g. "domain", "api", "browser").'
    ]
  },
  {
    title: 'Real and stubbed',
    guidance: 'What is never stubbed. The few things that are, and how.',
    expects: [
      'List every service that is never stubbed (database, HTTP server, browser, external APIs).',
      'If anything is stubbed, name it, explain why, and show how — a stub must be declared and justified, not hidden.',
      'State the rule for when a stub is acceptable (e.g. "nothing is ever stubbed; if a claim seems to need one, it is testing the wrong thing").'
    ]
  },
  {
    title: 'Driving the app',
    guidance:
      'Where the handles and factories are. How to sign in as a user. How to seed data. How to select elements.',
    expects: [
      'Where the executor handles are (e.g. `krudo/executors/`).',
      'Where the data factories are (e.g. `krudo/env.ts`) and what they create.',
      'Where shared givens live and what state they seed.',
      'How to sign in as a user at each boundary (e.g. `web.as(user)`, `api.as(user)`).',
      'How to navigate: which pages exist, what routes serve them, what landmark elements they contain.',
      'The selector strategy: role + accessible name first; `data-testid` only when no semantic role exists.',
      'The `data-testid` naming convention: format, scoping rules (e.g. `{role}-${entity.id}` for entity rows, `{role}` for singletons), and which elements never need a testid.',
      'Where shared browser interaction helpers live (e.g. `krudo/helpers/`) and naming conventions (user-intent names, not mechanics).'
    ]
  },
  {
    title: 'Environment',
    guidance: 'How to start everything, where it runs, and what to check when it is down.',
    expects: [
      'How to start the database and any other backing services.',
      'How to run the tests (`krudo run`).',
      'Default ports or connection strings, and how to override them.',
      'What to check first when a run fails to connect.'
    ]
  },
  {
    title: 'House rules',
    guidance: "This project's additions to the krudo rules, each with a reason.",
    expects: [
      'Any file or directory conventions beyond the krudo defaults (e.g. one requirement per file, naming patterns).',
      'Any project-specific testid or selector conventions not already covered in "Driving the app".',
      'Any shared given or factory rules (e.g. every asserted value must be set explicitly in the given that creates it; never rely on a factory default for an assertion).',
      'Any constraints on what `act` and `observe` may do that are specific to this project.',
      'The approval process: who approves requirements, claims, and `observe` changes.'
    ]
  },
  {
    title: 'Approval',
    guidance: 'Who may approve a requirement, a claim or an `observe`, and where it is recorded.',
    expects: [
      'Who is the product owner — the person who approves requirements and test goalposts.',
      'The commands used to agree requirements (`krudo brief agree <id> requirements`) and freeze tests (`krudo brief agree <id> tests`).',
      'What `krudo claim guard` enforces after tests are frozen.',
      'What `krudo claim heal` is for and when to use it.'
    ]
  }
]

/**
 * Returns the text of krudo/AGENTS.md for the given package name.
 * Written once, never overwritten — the project fills in its own content.
 *
 * The scaffold includes the `expects` bullets under each section as commented
 * prompts, so a human or agent filling it in knows exactly what to cover.
 */
export const projectRulesTemplate = (packageName: string): string => {
  const sections = PROJECT_RULES_SECTIONS.map((s) => {
    const promptLines = s.expects.map((e) => `<!-- ${e} -->`).join('\n')
    return `## ${s.title}\n\n${s.guidance}\n\n${promptLines}\n`
  }).join('\n')
  return `# How ${packageName} tests

This page is how the project tests. Every agent reads it before writing or judging a claim.

${sections}`
}

/** HTML comment that opens the managed pointer block. Invisible in Markdown renderers. */
export const POINTER_BEGIN = '<!-- krudo:pointer:begin -->'

/** HTML comment that closes the managed pointer block. Invisible in Markdown renderers. */
export const POINTER_END = '<!-- krudo:pointer:end -->'

/**
 * Returns the managed block for the root AGENTS.md (and for CLAUDE.md, when
 * the project has one): a short note on what krudo is, where to start, how
 * to check work in progress, and a directive to prefer the MCP tools and
 * follow the `next` field in each response.
 *
 * MCP tool names vary by host so they are not repeated here, but the
 * instruction to prefer MCP over CLI is host-agnostic and prevents agents
 * from falling back to shell commands and reasoning about the claims list.
 *
 * The block is wrapped in HTML comment markers so it is invisible in Markdown
 * renderers while still being machine-replaceable on the next run.
 */
export const pointerBlock = (paths: ReadonlyArray<string>): string => {
  const pathLines = paths.map((p) => `- Read \`${p}\` before writing or judging tests.`).join('\n')
  const projectRules = paths.length > 0 ? `\n\n${pathLines}` : ''
  return `${POINTER_BEGIN}

## krudo

krudo is how this project tests: the user agrees the requirements, krudo writes the claims, and \`krudo done\` says when they hold.

Start every piece of work with \`krudo brief "<text>"\` — even when the feature looks already built: the brief finds the goalposts that already cover the task — and write no code until the user has agreed the requirements and the tests. The \`krudo-brief\` skill has the steps.

To check work in progress, ask krudo: \`krudo brief review\` says whether it is on course, \`krudo done\` whether it is finished. \`krudo claim gaps\` names the situations not claimed yet, for a feature, a brief or the whole product. \`krudo brief review\` answers for an open brief.

**Prefer the krudo MCP tools over the CLI.** The MCP server is already connected — use it for every krudo action. The \`next\` field in every MCP response tells you exactly what to do next; follow it rather than reasoning from the claims list yourself.${projectRules}

${POINTER_END}`
}

/**
 * Inserts or replaces the pointer block in an existing file text.
 * Pure: returns the new text, never touches the filesystem.
 *
 * - When `existing` is undefined, the block is returned alone.
 * - When the markers are present, everything between them (inclusive) is replaced.
 * - When the markers are absent, the block is appended, separated by a blank line.
 * - Every byte outside the markers is left untouched.
 * - A file that ends with the block ends with a newline, so a formatter keeps it.
 */
export const upsertBlock = (existing: string | undefined, block: string): string => {
  if (existing === undefined) return `${block}\n`
  const begin = existing.indexOf(POINTER_BEGIN)
  const end = existing.indexOf(POINTER_END)
  if (begin === -1 || end === -1) {
    // Markers not present: append, ensuring a single blank line before the block.
    return existing.trimEnd() + '\n\n' + block + '\n'
  }
  // Replace everything from the opening marker to the end of the closing marker line.
  const afterEnd = existing.indexOf('\n', end + POINTER_END.length)
  // A file that ends with the block gets its final newline, including one
  // written before krudo added it.
  const tail = afterEnd === -1 ? '\n' : existing.slice(afterEnd)
  return existing.slice(0, begin) + block + tail
}
