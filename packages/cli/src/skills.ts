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
      'Use when the user brings work to do — a new feature, a bug fix, a move-only refactor or a change. Opens a brief and runs the Analyst, then relays questions and answers until the user agrees the requirements.',
    text: skill(
      'krudo-brief',
      'Use when the user brings work to do — a new feature, a bug fix, a move-only refactor or a change. Opens a brief and runs the Analyst, then relays questions and answers until the user agrees the requirements.',
      `## When a piece of work arrives

The user typed a brief — a new feature, a bug fix or a change. Hand it to krudo, relay what comes back, and stop where only the user can go on.

**Only the user agrees.** Never run \`krudo brief agree\` or \`krudo claim agree\` yourself.

**How to relay a question:** when your harness has a built-in question UI with options, put the question through it — krudo's options as given, the recommended one shown first or marked. One question at a time; krudo asks them one per round. Fall back to formatted text only when there is no such UI.

**A brief that already exists and is past requirements** — in gap-check, generating, proposed or frozen — is not this skill: the goalposts phase or the build is under way. Find it with \`krudo brief list\` and follow the krudo-goalposts skill.

**Send the task to krudo before you judge the state of the code.** Whether the goalposts exist, and whether they hold, is krudo's answer to give — not yours to guess from claim files or lock files. Step 1 is unconditional, even when the work looks already built: open the brief, and krudo tells you what is already proven and what the goalposts are. Deciding the work needs no brief is the user's call, not yours. Only when krudo itself names a brief for this task that is past requirements do you follow the krudo-goalposts skill instead.

### Steps

1. Send the whole brief to krudo with \`krudo brief "<text>"\` (or \`--file=<path>\`).

   When the work changes no behaviour — a move-only restructure, a rename, a pure refactor — open it with \`krudo brief "<text>" --kind refactor\`. No Analyst runs and no requirements are proposed; the gate is the existing suite staying green plus typecheck and lint, so step 2 is \`krudo brief generate <brief>\` and there are no questions to relay.

2. Read the requirements and open questions krudo prints.
3. Put every question to the user **as written**, with its options. A question's options come with krudo's recommendation marked; say which one krudo recommends. The user answers with an option or in their own words. When the question cannot reach a user — a non-interactive or autonomous run — stop there: relay the question in your final message and leave the brief pending. Never answer in the user's place, not even with krudo's recommended option.
4. Return the user's words **as written** with \`krudo brief answer <brief> "<their words>"\`.
5. Repeat steps 2-4 until there are no more open questions.
6. Tell the user the requirements list and ask them to agree it. Only the user runs:
   \`\`\`
   krudo brief agree <brief> requirements
   \`\`\``
    )
  },
  {
    name: 'krudo-goalposts',
    description:
      'Use when `krudo brief agree <brief> requirements` has been run. The requirements are agreed; now the builder asks krudo to write the tests and the user approves them.',
    text: skill(
      'krudo-goalposts',
      'Use when `krudo brief agree <brief> requirements` has been run. The requirements are agreed; now the builder asks krudo to write the tests and the user approves them.',
      `## When the requirements are agreed

The user has run \`krudo brief agree <brief> requirements\`. The goalposts phase writes the claims. Only the user freezes them.

**Only the user approves the tests.** Never run \`krudo brief agree <brief> tests\` yourself.

### Steps

1. Run \`krudo brief generate <brief>\` to start the gap check. It prints the gaps the Critic proposes.
2. Walk the user through the gaps. Put each one to the user, one at a time, through your harness's built-in question UI when there is one — with two options: close it, or pass on it — and record the answer. Change nothing yet — no command runs during the walkthrough.
3. When every gap is settled, tell the user the full decision list. Only the user settles it, in one command that closes the named gaps and passes the rest over:
   \`\`\`
   krudo brief agree <brief> proposals 1,3 --pass 2,5
   \`\`\`
   Bare \`proposals\` closes every pending gap; with \`--pass\` and no numbers, it only passes the named gaps over. An optional \`--reason "<why>"\` records why the passed-over gaps were declined.
4. Run \`krudo brief generate <brief>\` again to have the Author write the claims.
5. When the tests are proposed, tell the user and ask them to review and approve. Only the user runs:
   \`\`\`
   krudo brief agree <brief> tests
   \`\`\`
6. If the user wants changes, relay their words with \`krudo brief answer <brief> "<their words>"\`.

**Never edit a claim.** To change a test, use \`krudo brief answer\`.`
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

The goalposts are frozen (\`krudo brief agree <brief> tests\` has been run). Now build the feature until every claim passes.

**Never edit a claim.** Claims are the goalposts — the builder moves the code to meet them.

### When a test fails

Ask krudo what act must do now:
\`\`\`
krudo claim heal <brief> <claim> [--executor <key>] [--request "<what changed>"]
\`\`\`

- If krudo accepts the change, the test now passes. Continue.
- If krudo refuses and says the promise must change, tell the user. Only the user approves:
  \`\`\`
  krudo brief agree <brief> change <n>
  \`\`\`
  This is an amendment: the claims already frozen are not touched. Then run \`krudo brief generate <brief>\` to write the amended claim, and the user agrees the tests again with \`krudo brief agree <brief> tests\`.

### To check progress

Ask krudo whether the work is on course:
\`\`\`
krudo brief review [<brief>]
\`\`\`

Read every foul and every guard rail. Fix fouls before stopping.

### To find gaps

Ask krudo which business situations are not yet claimed, for the whole product, for one feature, or for the brief:
\`\`\`
krudo claim gaps [<feature | brief>]
\`\`\`

On a frozen brief the gaps are saved and closing one is an amendment: krudo writes the claim for it, the gate proves it, and only the user freezes it again. Walk the user through each gap — close it or pass on it — then have the user settle the lot in one command:
\`\`\`
krudo brief agree <brief> proposals 1,3 --pass 2,5
\`\`\`
Then run \`krudo brief generate <brief>\`, and the user agrees the tests again:
\`\`\`
krudo brief agree <brief> tests
\`\`\`

### Never

- Never edit a claim file by hand.
- Never add a skip, a stub or a sleep to a test.
- Never call \`krudo brief agree\` or \`krudo claim agree\` for requirements, tests or changes on behalf of the user.`
    )
  },
  {
    name: 'krudo-rule-lint',
    description:
      'Use before opening a change and after moving code between packages. Runs `krudo rule lint` against the architecture rules, reads its findings and its coverage line, and fixes the code rather than the rules.',
    text: skill(
      'krudo-rule-lint',
      'Use before opening a change and after moving code between packages. Runs `krudo rule lint` against the architecture rules, reads its findings and its coverage line, and fixes the code rather than the rules.',
      `## When to lint

Run \`krudo rule lint\` before you open a change, and again after moving code between packages. It reads \`krudo/architecture/rules.yaml\`, evaluates the imports of every file krudo reads (Go, TypeScript, JavaScript, Python, Java and Kotlin), and fails only on violations that are new since the baseline.

## How to read it

Each finding names the file and line, the rule, what was imported (importer → imported), why the rule exists, and what to do instead. Fix the code as the remediation says.

The coverage line says what krudo could and could not evaluate, per language. A file marked unverified was not checked and is never clean: it counts as a failure until what its reason names is there (a file an import names, a tsconfig alias resolver, a grammar that parses the file). To see what one file imports and where each import resolves, run \`krudo evidence imports <path>\`.

## Never

- Never edit \`krudo/architecture/rules.yaml\` to silence a finding. Only the user changes the rules.
- Never call a violation clean because the lint passed on another machine; read the coverage line.`
    )
  },
  {
    name: 'krudo-evidence',
    description:
      'Use when a question is about the code or the record — who calls a symbol, what implements an interface, what a file imports, where a name is, or what was decided before and why. Runs the krudo evidence questions and krudo recall search; none calls a model.',
    text: skill(
      'krudo-evidence',
      'Use when a question is about the code or the record — who calls a symbol, what implements an interface, what a file imports, where a name is, or what was decided before and why. Runs the krudo evidence questions and krudo recall search; none calls a model.',
      `## When to ask

Ask these before you change what a symbol promises, when you need to know what a passage depends on, and whenever the user asks what was decided before, and why. None of them calls a model.

- Who calls a symbol: \`krudo evidence callers <symbol>\`
- What implements an interface: \`krudo evidence implementations <interface>\`
- What a file imports, and where each import resolves: \`krudo evidence imports <path>\`
- Where a name is, among symbols and files: \`krudo evidence search "<query>"\`
- What was decided before, and why: \`krudo recall search "<query>"\`

## How to read it

The evidence questions ask the sources that \`designs.sources\` in \`krudo.config.ts\` names: language servers, or a graph; \`krudo evidence imports\` reads the file itself, and the files of \`krudo evidence search\` are found without a source. The answer carries coverage per language and a record of who answered, at which revision. A question that could not be asked is unverified and is never clean: it counts as a failure until what its reason names is there. With no source, the answer says how to configure one.

\`krudo recall search\` reads the record krudo keeps: every brief's decisions and findings, every design's decisions and open findings, every change's decisions, open items and review findings, the report cards beside the briefs, and the lessons, findings and report cards of the memory file. Every word of the query must be in a document, as a whole word, the start of one, or a near miss, so search for a few of the words a decision would use. A design's or a change's id is itself a query, and lists that record's decisions and open findings: search for its id, as \`krudo feature list\` and \`krudo change list\` give it. \`--tag\` keeps the search to the briefs of one feature. Each hit names its kind, where it is and when. Nothing is written.

## Never

- Never call an unverified answer a fact. Name it to the user with what would verify it.`
    )
  },
  {
    name: 'krudo-design',
    description:
      'Use before a change that crosses files, packages or layers. Runs `krudo feature plan` to have the Planner propose the shape, reads what the code gates found, and leaves every agreement to the user.',
    text: skill(
      'krudo-design',
      'Use before a change that crosses files, packages or layers. Runs `krudo feature plan` to have the Planner propose the shape, reads what the code gates found, and leaves every agreement to the user.',
      `## When to design

Run \`krudo feature plan "<goal>"\` before a change that crosses files, packages or layers: a feature, an endpoint, a port. It calls the Planner once and writes a design under \`krudo/designs/<id>/\`: a summary, the interfaces, the phases and their tasks with the paths they touch, and the decisions it needs from the user.

## How to read it

Four code gates run before you see the design, and no model is in them: touched-paths (every task lists a path, and each is in the tree or marked new:), layers (the imports of the touched files against the architecture rules, and a cycle through a touched file), blast-radius (who calls each interface, asked of the sources in designs.sources) and interfaces (each names a file, and each annotation a rule of the rules file). Every item is numbered.

A check that could not run is unverified and is never clean: it counts against the design until what its reason names is there, or the user passes it over. To see the gates again at the head, run \`krudo feature list\` for every design and \`krudo feature lint <id>\` for one; once the shape is agreed, \`krudo feature review <id>\` sets the tasks against the head. To bring an OpenSpec change in, run \`krudo feature import <folder>\`.

## Never

- Never call \`krudo feature agree\` on behalf of the user. Only the user agrees the shape, and only the user agrees the tasks.
- Never edit the files under \`krudo/designs/\` to make a gate pass. Fix the design, or the code, and run \`krudo feature lint <id>\` again.
- Never call an unverified check clean. Name it to the user with what would verify it.`
    )
  },
  {
    name: 'krudo-review',
    description:
      'Use when a change is ready to be judged — a branch, a range or a pull request. Opens it with `krudo change open`, reads what the blocking gates found, reviews it, and leaves agreeing and rejecting to the user.',
    text: skill(
      'krudo-review',
      'Use when a change is ready to be judged — a branch, a range or a pull request. Opens it with `krudo change open`, reads what the blocking gates found, reviews it, and leaves agreeing and rejecting to the user.',
      `## When a change is ready

Run \`krudo change open <target>\` on what is to be judged: \`pr:<n>\`, \`branch:<name>\` or \`<a>..<b>\`. Name the design it delivers with \`--design <id>\` and the brief with \`--brief <id>\` when there are any. A change that delivers some of the design's tasks says so with \`--delivers <task ids>\`. No model is called: five blocking gates read the change at its head — rules (the architecture rules), guard (the fouls over the diff's test files, its claims and krudo's own wiring), scope (the tasks of the design), contract (its interfaces at the head) and claims (krudo done for the brief).

## How to read it

Every item is numbered: a finding, or a check that could not run. A check that could not run is unverified and is never clean: it counts against the change until what its reason names is there, or the user passes it over. To see the gates again at the head, run \`krudo change lint <id>\`; for every change, \`krudo change list\`.

Then run \`krudo change review <id>\`: it says what the change does and names every risk it can see. To ask about one passage, run \`krudo change ask <id> "<question>" --at <path>:<line>\`.

## Never

- Never call \`krudo change agree\` or \`krudo change reject\` on behalf of the user. Only the user decides.
- Never post a review to the pull request for the user: \`--post\` is the user's.
- Never edit the files under \`krudo/changes/\` to make a gate pass. Fix the code, and run \`krudo change lint <id>\` again.
- Never call an unverified check clean. Name it to the user with what would verify it.`
    )
  },
  {
    name: 'krudo-inbox',
    description:
      'Use to see what waits on the user before claiming work is done, and whenever work stalls. Runs `krudo inbox list`, reads the rows and the first-pass rate, and does only what an agent may.',
    text: skill(
      'krudo-inbox',
      'Use to see what waits on the user before claiming work is done, and whenever work stalls. Runs `krudo inbox list`, reads the rows and the first-pass rate, and does only what an agent may.',
      `## When to look

Run \`krudo inbox list\` when work stalls and before you say you are done. It reads the briefs, the designs and the changes, and gives one row per thing that waits for a decision or an answer — a brief to agree or to answer, a design to agree, a change to review or to decide — and one row for every finding or unverified check a design or a change still holds. The user's own decisions come first, then what an agent may run; each oldest first. Below the rows it gives the first-pass approval rate per noun.

## How to read it

Each row says what to do next, as a command. A row with \`blocked\` is one only the user may act on: name it to the user, with the command it wants. A row without \`blocked\` you may run yourself — usually \`krudo change review\`.

An item row is one finding or unverified check. A check that could not run is unverified and is never clean: it counts until what its reason names is there, or the user passes it over. Find the design or change the item belongs to and read its own screen: \`krudo feature lint <id>\` or \`krudo change lint <id>\`.

Behind the rows: \`krudo feature list\` and \`krudo change list\` give every design and change its state and its next step, and \`krudo recall search "<query>"\` finds what was decided before, and why — a pass-over with its reason, an agreement, a refusal. For the records of a brief, a design or a change, ask them rather than reading the files under \`krudo/\`: a row names the thing; these tell its story.

## Never

- Never run a command a \`blocked\` row names. Only the user decides.
- Never pass an item over on the user's behalf. Only the user passes.
- Never call \`krudo inbox list\` a clean screen because it printed nothing; it reads, and what it reads is what is on disk.`
    )
  }
]
