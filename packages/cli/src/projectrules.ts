/**
 * The six section headings for krudo/AGENTS.md, in the order the spec names them.
 * Each heading is paired with a one-line guidance note, taken from section 7.
 */
export interface ProjectRulesSection {
  /** The heading text (without the `## ` prefix). */
  readonly title: string
  /** One-line guidance under the heading. */
  readonly guidance: string
}

/**
 * The six sections of krudo/AGENTS.md, in the order the spec names them.
 * Text is taken word for word from section 7: "Project specific".
 */
export const PROJECT_RULES_SECTIONS: ReadonlyArray<ProjectRulesSection> = [
  {
    title: 'Boundaries',
    guidance: 'Which executors exist, what each must prove, which claims may be proven at fewer.'
  },
  {
    title: 'Real and stubbed',
    guidance: 'What is never stubbed. The few things that are, and how.'
  },
  {
    title: 'Driving the app',
    guidance: 'Where the handles and factories are. How to sign in as a user. How to seed data.'
  },
  {
    title: 'Environment',
    guidance: 'How to start everything, where it runs, and what to check when it is down.'
  },
  {
    title: 'House rules',
    guidance: "This project's additions, each with a reason."
  },
  {
    title: 'Approval',
    guidance: 'Who may approve a requirement, a claim or an `observe`, and where it is recorded.'
  }
]

/**
 * Returns the text of krudo/AGENTS.md for the given package name.
 * Written once, never overwritten — the project fills in its own content.
 */
export const projectRulesTemplate = (packageName: string): string => {
  const sections = PROJECT_RULES_SECTIONS.map((s) => `## ${s.title}\n\n${s.guidance}\n`).join('\n')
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
 * the project has one): a short note on what krudo is, where to start, and how
 * to check work in progress, then one line per krudo/AGENTS.md path.
 *
 * The note stays short on purpose. The rules live in the skills and in the
 * MCP server instructions, and MCP tools are named differently by each host,
 * so neither is repeated here.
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

Start every piece of work with \`krudo brief "<text>"\` and write no code until the user has agreed the requirements and the tests. The \`krudo-brief\` skill has the steps.

To check work in progress, ask krudo: \`krudo review\` says whether it is on course, \`krudo done\` whether it is finished. \`krudo gaps\` names the situations not claimed yet, for a feature, a brief or the whole product. \`krudo review\` answers for an open brief.${projectRules}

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
