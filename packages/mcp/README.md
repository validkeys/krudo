# @krudo/mcp

The second door: the krudo tools over stdio, into the same krudo commands.

```sh
pnpm add -D @krudo/mcp
```

## What it does

A harness whose agent works better with tools than with a shell gets the same
verbs through this package. `krudo mcp` hands the verbs in; nothing here
depends on any other krudo package. Transport and schemas only.

## The tools

| Tool                    | What it does                                    | Reads only |
| ----------------------- | ----------------------------------------------- | ---------- |
| `krudo_claim_next`      | What should I implement next?                   | ✓          |
| `krudo_claims`          | List what the product claims                    | ✓          |
| `krudo_brief`           | Open a brief from the user's words              |            |
| `krudo_briefs`          | Where were we?                                  | ✓          |
| `krudo_answer`          | Send the user's words back to the Analyst       |            |
| `krudo_agree`           | The user agrees requirements, tests or a change |            |
| `krudo_generate`        | Write tests from the agreed requirements        |            |
| `krudo_heal`            | Change act in one failing test                  |            |
| `krudo_review`          | Am I on course?                                 |            |
| `krudo_gaps`            | Any gaps?                                       |            |
| `krudo_done`            | Am I done?                                      | ✓          |
| `krudo_ai_check`        | Are the testing rules complete?                 | ✓          |
| `krudo_ai_setup_rules`  | Write the testing rules with the user           |            |
| `krudo_examples`        | Example claims                                  | ✓          |

Tools that only read carry `readOnlyHint: true`; the others say
`readOnlyHint: false`. `krudo_gaps` is not read-only: on a brief whose
requirements are all agreed, it saves the gaps as pending proposals on the
brief. `krudo_brief` is not idempotent: each call opens a new brief.
`krudo_review` is not read-only either: it saves a change the Referee asks
for on the brief, and remembers each foul.

## The instructions

The instructions the client receives after connecting open with two lines on
what krudo is and where to start, so that an agent who has never seen krudo
knows to begin with a brief:

```text
krudo is how this project tests: the user agrees the requirements, krudo writes the claims, and krudo_done says when they hold.
Start every piece of work with krudo_brief_open before writing any code, even when the work looks already done — the brief's Verifier flags requirements existing claims already cover. Wait for the user to agree the requirements and the tests. The goalposts come from krudo, not from your own reading: krudo_claim_next says what is left, and krudo_done what is proven.
```

Then two lines on the questions krudo answers, about code and about what
was decided before, so that an agent asks krudo before any other server it
can reach:

```text
For a question about code, ask krudo first: krudo_evidence_callers says who calls a symbol, krudo_evidence_implementations what implements an interface, krudo_evidence_search where the symbols are, and krudo_evidence_imports what a file imports and where each import resolves.
The callers and the implementations krudo names are the evidence the gates of a design and of a change hold the work to. For what was decided before, and why, ask krudo_recall_search.
```

Then come the five rules for builders, from the same source as the skills:

1. **Goalposts first** — Send the brief to krudo before implementing. The user
   agrees the requirements and the tests. They are the goalposts.
2. **Relay, never answer** — Put krudo's questions to the user as written, and
   return the user's words as written.
3. **Never edit a claim** — To change a test, ask krudo. It changes `act`. A
   change to the promise goes to the user.
4. **Stay on course** — Build what was agreed. When the work needs something
   else, stop and ask the user.
5. **Done is evidence** — `krudo done` passes, nothing is vacuous, nothing was
   skipped. Then stop.

## The vocabulary tools

The server serves 47 tools: the 14 legacy ones above and 33 vocabulary tools.

New tools are named `krudo_<noun>_<verb>` with a verb from a closed list. Their
annotations derive from the verb, and the first line of each description is the
tool's own question followed by what the verb costs, so an agent can tell from
a listing what a tool answers and what a call costs:

| Tool                             | What it does                                                                                                                 | Reads only |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `krudo_rule_lint`                | Are the architecture rules kept? Imports against the rules file                                                              | ✓          |
| `krudo_skill_list`               | Which skills can I use? Every copy, and the one that resolves                                                                | ✓          |
| `krudo_skill_show`               | Read one skill: its body, with the frontmatter stripped                                                                      | ✓          |
| `krudo_skill_lint`               | Are the skills and their bindings sound?                                                                                     | ✓          |
| `krudo_agents_list`              | Who is on the agents list? Every agent file under `krudo/agents/`, and every one it cannot read                              | ✓          |
| `krudo_agents_lint`              | Does every agent say what it is for? Description, edit glob, skill                                                           | ✓          |
| `krudo_evidence_imports`         | What does this file import? Each import with where it resolves, read in process                                              | ✓          |
| `krudo_evidence_callers`         | Who calls this symbol? Each call site, per the sources of `designs.sources`                                                  | ✓          |
| `krudo_evidence_implementations` | What implements this interface? Each type, per the sources                                                                   | ✓          |
| `krudo_evidence_search`          | Where is this name? Symbols from the sources, files from the krudo root                                                      | ✓          |
| `krudo_recall_search`            | What was decided before? Decisions, findings, report cards and lessons; no model                                             | ✓          |
| `krudo_feature_plan`             | What shape should this work take? The Planner proposes; four code gates check                                                |            |
| `krudo_feature_list`             | Which designs are there? Every design with its state and next step                                                           | ✓          |
| `krudo_feature_lint`             | Does the design still hold? The code gates again at the head; nothing written                                                | ✓          |
| `krudo_feature_agree`            | The user agrees the design: the shape, or the tasks; gated like `krudo_agree`                                                |            |
| `krudo_feature_review`           | Do the tasks still deliver the agreed shape? Calls the model; findings anchored in touched files                             |            |
| `krudo_feature_import`           | Bring an OpenSpec change in as a design; the same code gates; no model                                                       |            |
| `krudo_feature_assign`           | Who builds each slice? The orchestrator assigns the agreed tasks to the roster; writes tasks.md and an assigned decision     |            |
| `krudo_change_open`              | What does this change break? The five blocking checks over the diff; never a model                                           |            |
| `krudo_change_list`              | Which changes are there? Every change with its state and next step                                                           | ✓          |
| `krudo_change_lint`              | Is the change ready to agree? The checks again at the head; nothing written                                                  | ✓          |
| `krudo_change_review`            | What does the change do, and where are the risks? Calls the model twice; findings on changed lines                           |            |
| `krudo_change_ask`               | Is this passage within the contract? Calls the model once; citations that resolve at the head                                | ✓          |
| `krudo_change_agree`             | The user agrees the change; `--post` approves the pull request; gated like `krudo_agree`                                     |            |
| `krudo_change_reject`            | The user rejects the change, with a reason; `--post` requests changes; gated like `krudo_agree`                              |            |
| `krudo_inbox_list`               | What is waiting on the user? Every row with its next step, and the first-pass rate; reads only                               | ✓          |
| `krudo_brief_open`               | What should be built, and what does the Analyst still need to know? Calls the model; each call a new brief                   |            |
| `krudo_brief_list`               | Which briefs are there? Every brief with its state and the command that resumes it                                           | ✓          |
| `krudo_brief_agree`              | The user agrees the brief: requirements, tests, a proposal, a batch of gaps, a pass-over, a change; gated like `krudo_agree` |            |
| `krudo_brief_review`             | Is the work on course? The Referee's fouls, guard rails and report card; calls the model; saves what it finds                |            |
| `krudo_brief_answer`             | Answer the Analyst's questions? The user's words as written; calls the model                                                  |            |
| `krudo_brief_generate`           | Write tests from agreed requirements? The gap check first, then the Author writes the claims                                  |            |
| `krudo_brief_from_code`          | Extract requirements from existing code? The Archaeologist reads the sources and opens a brief                                |            |

`krudo_brief_from_code` replaced the legacy tool of the same name in
place: its input is strict now (fields the schema does not know are
refused instead of stripped) and it takes an optional `root`. The older
`krudo_answer` and `krudo_generate` stay served beside their vocabulary
twins, as `krudo_brief` stays beside `krudo_brief_open`.

The four evidence tools ask a source. A repository names its sources in `krudo.config.ts`
(`designs.sources`: `agentLsp`, real language servers, and `codebaseMemory`,
an approximated graph; each a `command` krudo starts or a `url` it expects
running). Without a source the answer is `unverified`, never clean; a stale
source is too; when two sources disagree the language server wins and the
disagreement is on the record. Every answer carries `coverage` and `sources`
(what answered, at which revision, from which digest). `krudo_recall_search`
reads the decisions and findings of the briefs, the designs and the changes,
the report cards beside the briefs, and the memory file, and calls no model.

## One prompt per skill

Besides its tools the server serves a prompt per skill, so a client that lists
prompts shows the project's skills with their descriptions:

- `prompts/list` names every skill that resolves where the server started.
- `prompts/get` with a skill's name returns its body as one `user` message: the
  same text `krudo skill show <name>` prints.

## Only the user agrees

Any tool marked as the user's decision — `krudo_agree`, `krudo_feature_agree`
for the shape or the tasks of a design, `krudo_change_agree` and
`krudo_change_reject` for a change — puts its question to the client
through elicitation before the verb runs as your word. Only an accept (you
confirmed in the harness) goes on. The server first calls each verb the way
an agent would: `krudo_feature_agree`, `krudo_change_agree` and
`krudo_change_reject` then answer a usage error for a call that cannot be
made, a design or a change that is not there for one, and the server returns
it without a question. That holds for what is checked before anything is
asked: a design or a change that is not there, a missing rules file, a post
to a target that is not a pull request.
A decline, or a client that cannot be asked, answers `needsTheUser` with the
command to type in a terminal. The main agent never agrees for the user.

## `krudo_generate` returns at once

`krudo_generate` returns the current state of the brief immediately and does
not hold the connection open. A second call brings the result once the Author
has finished.

## Errors that say what to do next

An unknown or expired brief answers with an error that says so and names
`krudo brief`. A tool that could not run answers with what to do next. No
error is a silent no-op.

## Nothing listens on a port

The server speaks JSON-RPC over stdin/stdout. No TCP port is opened or bound.

## Usage

`krudo mcp` is started by the harness, not by you. `krudo init` writes the
MCP entry into the config of each agent host the project already uses. For
Claude Code that is `.mcp.json`:

```json
{
  "mcpServers": {
    "krudo": {
      "command": "npx",
      "args": ["--no-install", "krudo", "mcp"]
    }
  }
}
```

The same server goes into `opencode.json` for opencode, `.pi/mcp.json` for Pi,
`.cursor/mcp.json` for Cursor and `.gemini/settings.json` for Gemini CLI. Codex
keeps its servers in TOML, so `krudo init` prints the entry for it instead.

Run `krudo init` at the krudo root (the root of the repository) to write or update these entries.
