# AGENTS.md

Agent and contributor guidelines for the krudo monorepo.

---

## Communication Style

- Write concisely in plain English. Avoid jargon, filler phrases, and unnecessary explanation.
- After completing work, give a clear bullet point list of what was delivered in terms of business value — not a list of files changed or commands run.
- If there are follow-up items, open decisions, or open questions after completing work, ask the user: "There are some open questions — should I interview you one at a time to work through them?" If the user agrees, use the `interview-me` skill to conduct the interview.

---

## Project Overview

**krudo** is a testing library for the agentic era, written in [Effect](https://effect.website). A **requirement** names a business claim and declares its **givens**, under a **feature**, and optionally a **domain** and a **system**. **Executors** are piped onto it; each says how to drive the requirement through one boundary (`act`) and how to check the result (`observe`).

---

## Monorepo Layout

```text
krudo/
├── packages/
│   ├── core/        # @krudo/core — system, domain, feature, requirement, given, executor, plan
│   ├── ai/          # @krudo/ai — model calls through Effect's AI packages; OS keychain credentials
│   ├── agents/      # @krudo/agents — the rules, the roles and their gates; no krudo dep
│   ├── vitest/      # @krudo/vitest — registers requirements as vitest tests
│   ├── playwright/  # @krudo/playwright — registers requirements as Playwright tests
│   ├── mcp/         # @krudo/mcp — the tools over stdio, and one prompt per skill; transport,
│   │                #              schemas and the verb vocabulary; no krudo dep
│   ├── cli/         # @krudo/cli — the commands: claims, codes, scaffold, config, ai, lint, run,
│   │                #              done, init, guard, up, brief, briefs, answer, agree, generate,
│   │                #              gaps, heal, review, mcp, rule lint, skill list/show/lint, evidence
│   │                #              imports/callers/implementations/search, recall search,
│   │                #              feature plan/list/lint/agree/review/import,
│   │                #              change open/list/lint/review/ask/agree/reject,
│   │                #              inbox list
├── examples/
│   └── cart/        # Shopping cart example (Postgres, cookie sessions, browser)
└── scripts/         # Dev tooling
```

---

## Temporary & Generated Files

**All agent-created reports, summaries, and temporary files must be placed in `.tmp-docs/` at the repo root — never in the repo root itself or any source directory.**

- This includes implementation summaries, fix reports, code review outputs, research notes, and any other ephemeral markdown or script files generated during a session.
- `.tmp-docs/` is gitignored and will not be committed.
- Never create named summary files (e.g. `*-SUMMARY.md`, `*-COMPLETE.md`, `*-FIXES.md`) outside of `.tmp-docs/`.

### Code Review Outputs

**All code review reports and findings must be written to `.tmp-docs/code-reviews/`** — never to the repo root.

- File naming convention: `<date>-<branch-or-issue>-<type>.md` (e.g. `2026-10-21-issue-42-standards.md`).

---

## Package Boundaries

- `packages/core` has no runner dependencies. It reads the filesystem in one place only, `contextFromFile`, to load a node's context file. It is the only source of `system`, `domain`, `feature`, `requirement`, `given`, `executor`, and `plan` types. `packages/core` never calls a model.
- `packages/vitest` and `packages/playwright` depend on `@krudo/core` only. Runner-specific wiring stays in these packages.
- `packages/cli` depends on `@krudo/core`, `@krudo/agents`, `@krudo/ai`, and `@krudo/mcp`. Commands live in `src/`: one file per command. They share `workspace`, `evidence`, `verb` and `command`.
- `packages/agents` depends on no other krudo package. It holds the rules, the roles and their gates, the dictionary shape, and the context builder.
- `packages/ai` calls the models through Effect's own AI packages. It depends on no other krudo package.
- `packages/mcp` holds transport and schemas only. It depends on no krudo package. `krudo mcp` in `packages/cli` hands the verbs in; that keeps the dependency arrow one way.
- The `examples/cart` application must not depend on any krudo package directly — it consumes krudo through the testing layer under `examples/cart/krudo/`.

---

## Key Conventions (Quick Reference)

- **Imports:** Use `@krudo/core` for all kernel types (`system`, `domain`, `feature`, `requirement`, `given`, `executor`, `plan`). Never import from sibling package internals.
- **Relative imports** must end in `.js` (Node ESM requirement).
- **JSDoc** on every export. Inline comments explain _why_, not _what_.
- **Minimal changes:** The smallest change that solves the problem, touching only what the request needs.
- **Commits:** Conventional commits — `feat:`, `fix:`, `test:`, `refactor:`, `chore:`, `docs:`.
- **The krudo root:** krudo treats a repository as one unit. It keeps one folder, `krudo/`, at the root of the repository, and every command works on that directory (`resolveWorkspace` in `packages/cli/src/workspace.ts`): the nearest directory upward that uses krudo, else the only workspace package that uses krudo, else the repository root. Every folder directly under `examples/` is its own krudo root, before or after it has krudo: a command run inside it writes there, never at the top of this repository, and from the top, several examples using krudo are named and refused. `examples/cart` is the example here: a command run at the root works on it, and a command run inside it writes there.
- **Layout (CONTRIBUTING.md):**
  - `packages/core/src` — kernel: `hierarchy.ts`, `given.ts`, `meta.ts`, `context.ts`, `plan.ts`, `slug.ts`, `config.ts`, `symbols.ts`; `index.ts` is the public surface.
  - `packages/ai/src` — AI provider configuration and OS keychain credential management.
  - `packages/agents/src` — the rules, the roles and their gates; `index.ts` is the public surface.
  - `packages/mcp/src` — the tools with names, asks and answer shapes (`legacyTools`, `vocabTools`); `server.ts` serves them, and one prompt per skill, over stdio.
  - `packages/vitest`, `packages/playwright` — one `register` each.
  - `packages/cli/src` — one file per command; they share `workspace`, `evidence`, `verb` and `command`; results to stdout, diagnostics to stderr. The skills primitive (four roots, first match, the bindings) lives in `skillfiles.ts`, and the `skill list`, `skill show` and `skill lint` verbs in `skill.ts`. The imports of a language are extracted in `syntax.ts` and resolved by the tables in `resolvers.ts`; `krudo rule lint` (`rulelint.ts`) and `krudo evidence imports` (`evidenceimports.ts`) read them the same way. krudo is an MCP client to the sources of type-aware evidence (`sources.ts`, the adapters in `sourceadapters.ts`), and one question (`evidencefacts.ts`) answers `krudo evidence callers`, `implementations` and `search` (`evidencesource.ts`). The memory of record is searched by `recall search` (`recall.ts` over the documents of `recallindex.ts`). A design is five files under `krudo/designs/<id>/` (`designstore.ts`); four code gates read the tree, the rules and the sources over it (`designgates.ts`: touched paths, layers, blast radius, interfaces); the seven `design` verbs (assign included), the Planner's and the orchestrator's prompts and the OpenSpec import are in `design.ts`; the roster of agent files under `krudo/agents/` is read and linted in `roster.ts`. A change is `changestore.ts` (the four files under `krudo/changes/<id>/` and the ledger), `changegates.ts` (the target resolver and the blocking gates C1–C5 over the tree at the head, through git) and `change.ts` (the seven verbs and the roles' prompts); the GitHub CLI is a port in `github.ts`. The one screen over it all is `inbox.ts` (`krudo inbox list`, the rows and the first-pass rate; no model).
  - `examples/cart/src` — application code (no krudo dependency).
  - `examples/cart/krudo` — claims (one file per requirement), executors, `env.ts`, `index.ts`, the example's own tests (`*.test.ts`, run before its claims) and `architecture/rules.yaml`.
  - `examples/cart/krudo.config.ts` — binds executors to runners.

---

## Running the Project

```bash
pnpm install
pnpm check          # typecheck + lint + format check + all tests
pnpm test           # run all tests
pnpm typecheck      # tsc --noEmit across all packages
pnpm lint           # oxlint
pnpm format         # prettier --write
```

The example requires a local Postgres instance and Chromium:

```bash
pnpm --filter @krudo/example-cart db:setup
pnpm --filter @krudo/example-cart exec playwright install chromium
```

Postgres is expected on `127.0.0.1:5432`. Set `KRUDO_DATABASE_URL` to override.

The `krudo` CLI can be run against this repo:

```bash
pnpm krudo claim list                # list all claims, read from the claim files
pnpm krudo claim codes examples/cart # assign codes to requirements and features
pnpm krudo setup scaffold examples/cart # generate the krudo folder structure
pnpm krudo setup config ai:register anthropic # register an AI provider credential
pnpm krudo setup ai check              # what the testing-rules page is missing or empty
pnpm krudo setup ai setup-rules        # interview the user and write the rules page
pnpm krudo claim lint examples/cart     # check the claims for completeness
pnpm krudo run examples/cart           # run the example's tests
pnpm krudo done examples/cart          # check which claims are satisfied
pnpm krudo setup init                  # install skills, scaffold project rules, configure hooks
pnpm krudo claim guard examples/cart   # check the agreed state and scan for cheating
pnpm krudo daemon up                   # run the daemon in the foreground
pnpm krudo brief "Let a shopper remove an item" # open a brief and get requirements
pnpm krudo brief list                  # list briefs, most recent first, with the next step for each
pnpm krudo brief from-code <folder>    # extract requirements from existing code into a brief
pnpm krudo brief answer <brief> "<your words>" # answer the Analyst's questions
pnpm krudo brief agree <brief> requirements # agree the requirements list (user only)
pnpm krudo claim agree examples/cart   # write the agreed state for the claims
pnpm krudo brief agree <brief> tests   # freeze the goalposts (user only)
pnpm krudo brief generate <brief>      # run the gap check and write the claims
pnpm krudo add domain "Payments"       # generate one complete domain file in the krudo folder
pnpm krudo add feature "Checkout" --domain "Payments" # generate one complete feature file
pnpm krudo add requirement "I can pay with a credit card" --feature "Checkout" # one complete requirement
pnpm krudo claim gaps                  # situations not claimed yet, for the whole product, a feature or a brief
pnpm krudo claim heal <brief> <claim>  # change act in one failing test
pnpm krudo claim analyse <code>        # classify changed observes; clear the improvements
pnpm krudo claim brief <claim>         # show the goalpost for one claim before implementing
pnpm krudo claim next                  # find the next uncovered claim and show its brief
pnpm krudo brief review <brief>        # answer "am I on course?"
pnpm krudo daemon mcp                  # start the MCP server over stdio (for a harness)
pnpm krudo daemon restart              # stop the daemon and start a fresh one, so source changes take effect
pnpm krudo rule lint                   # imports against krudo/architecture/rules.yaml; only new violations fail
pnpm krudo skill list                  # every skill: the copy that resolves and every other copy
pnpm krudo skill show <name>           # one skill's body, its frontmatter stripped
pnpm krudo skill lint                  # every skill file and every skills.<slot> binding
pnpm krudo evidence imports <path>     # the imports of one file, and where each resolves
pnpm krudo evidence callers <symbol>    # who calls a symbol, per the sources in designs.sources
pnpm krudo evidence implementations <interface>  # what implements an interface
pnpm krudo recall search "<query>"     # what was decided before, and why; no model
pnpm krudo feature plan "<goal>"   # the Planner proposes the shape; the code gates check it; only the user agrees
pnpm krudo feature list                # every design, with its state and its next step
pnpm krudo feature agree <id> shape    # the user agrees the shape, or the tasks (user only)
pnpm krudo feature lint <id>         # the four code gates again at the head; no model
pnpm krudo feature review <id>      # the tasks against the agreed shape at the head
pnpm krudo feature import <folder>   # bring an OpenSpec change in as a design; no model
pnpm krudo feature assign <id>       # the orchestrator assigns the agreed tasks to the roster
pnpm krudo agents list               # every agent file under krudo/agents/, and every one it cannot read
pnpm krudo agents lint               # the one gate of the roster: description, edit glob, skill
pnpm krudo change open <target>   # gather a diff and run the blocking checks; no model
pnpm krudo change list                 # every change, with its state and its next step
pnpm krudo change lint <id>            # the blocking checks again at the head; no model
pnpm krudo change review <id>          # what the change does, and where the risks are
pnpm krudo change ask <id> "<q>" --at path:3-9   # a question about a passage, with citations
pnpm krudo change agree <id>           # the user agrees the change (user only)
pnpm krudo change reject <id> --reason "<why>"   # the user rejects the change (user only)
pnpm krudo inbox list                  # what is waiting on the user, and the first-pass rate
pnpm krudo evidence search "<query>"     # symbols by name from the sources; files by path in process
pnpm krudo setup examples              # list built-in and project-local example claims
pnpm krudo setup examples <query>      # search examples by id, title, tag, or description
pnpm krudo setup examples --get <id>   # print one example in full
```

Node 26 (see `.nvmrc`) and pnpm 9 are required.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for full contributor guidance.
