# @krudo/cli

The `krudo` command: the claims a codebase makes, and whether they hold.

```sh
pnpm add -D @krudo/cli
```

It is a devDependency of the repo it serves, because it loads that repo's own feature files. `krudo` then comes from the repo's `node_modules/.bin`.

## Getting started

1. Run `krudo init` once from the repository root. It registers the krudo tools with the
   agent host the project uses, installs the `krudo-*` skills, and puts a short note into
   `AGENTS.md`. Then start a new session in that host: it loads tools when a session
   opens, so a session that is already open does not get them.
2. Bring the work to krudo before writing any code:

   ```sh
   pnpm krudo brief "Let a shopper remove an item from the cart"
   ```

   krudo proposes requirements and asks questions. Answer them with
   `krudo answer <brief> "<the user's words>"`. Only the user agrees the requirements and
   the tests. `krudo generate <brief>` then writes the claims. The `krudo-brief` and
   `krudo-goalposts` skills have each step.

   The Author reads `krudo/AGENTS.md` before it writes any claim. `krudo ai check` says
   what that page is missing or empty; `krudo ai setup-rules` interviews you through the
   same brief/answer loop and writes it.

3. Build until `krudo done` passes.

`krudo scaffold` creates the folder structure at the root of a fresh repository:

```sh
pnpm krudo scaffold
```

```text
created  krudo/executors/.gitkeep
created  krudo/env.ts
created  krudo/index.ts
created  krudo.config.ts
```

- `krudo/executors/` — place executor files here, one per boundary (API, browser, etc.)
- `krudo/env.ts` — Layer graphs that wire executors to runners
- `krudo/index.ts` — barrel that re-exports all features and requirements; krudo discovers claims through it
- `krudo.config.ts` — binds executors to runners; edit this before running `krudo run`

Running `krudo scaffold` again is safe — existing files are skipped.

## Commands

| Command                    | What it does                                                                                                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`                      | Runs the tests with evidence on, into `krudo/evidence/latest.json`                                                                                                                                  |
| `done`                     | Joins the claims with that evidence: is the work finished, per claim; false while a foul is open                                                                                                    |
| `brief`                    | Opens a brief and runs the Analyst to propose requirements, questions and placements                                                                                                                |
| `brief list`               | Lists the briefs, most recent first, each with its state and the command that resumes it                                                                                                            |
| `brief from-code`          | Reads existing source files and opens a brief in the requirements state with what the code already does, ready for agree and generate                                                               |
| `brief answer`             | Adds a user answer to a brief and re-runs the Analyst with all rounds so far                                                                                                                        |
| `brief agree`              | Agrees requirements, proposals, or tests for a brief                                                                                                                                                |
| `brief generate`           | Runs the gap check and writes the claims and their executors for a brief                                                                                                                            |
| `brief review`             | Answers "am I on course?" with the fouls, the guard rails and the report card                                                                                                                       |
| `claim list`               | Lists every claim: the feature, its givens and its file                                                                                                                                             |
| `claim lint`               | Checks the claims for completeness: outcomes, context, executors, duplicates                                                                                                                        |
| `claim guard`              | Checks claims against the agreed state and scans for cheating; exits 1 on a foul                                                                                                                    |
| `claim gaps`               | Finds the business situations not claimed yet in a feature, a brief or the whole product                                                                                                            |
| `claim heal`               | Changes act in one failing test, checked against the original observe                                                                                                                               |
| `claim analyse`            | Classifies each changed observe with the model and clears the improvements; a weakened or ambiguous verdict blocks without touching the lock                                                        |
| `claim brief`              | Shows the goalpost for one claim: failing boundaries, observe blocks, and a model example to follow                                                                                                 |
| `claim next`               | Finds the next uncovered claim (from existing evidence, no test run) and shows its full brief                                                                                                       |
| `claim codes`              | Assigns frozen codes to requirements and features that have none                                                                                                                                    |
| `claim agree`              | Writes the agreed state for all claims in scope; `--not-proven` for a known gap                                                                                                                     |
| `add domain`               | Generates one complete domain file in the krudo folder and appends the barrel line                                                                                                                  |
| `add feature`              | Generates one complete feature file, linked to its domain through the claim index                                                                                                                   |
| `add requirement`          | Generates one complete requirement under its feature, with the outcome piped on as meta({ outcome })                                                                                                |
| `setup init`               | Installs the skills, scaffolds project rules and registers the krudo tools with the project's agent host                                                                                            |
| `setup scaffold`           | Generates the krudo folder structure at the repository root                                                                                                                                         |
| `setup config`             | Manages krudo configuration and AI provider credentials (keychain + models)                                                                                                                         |
| `setup ai`                 | Checks the testing-rules page for missing sections, or fills them through a guided interview                                                                                                        |
| `setup examples`           | Lists, searches, and reads built-in and project-local example claims                                                                                                                                |
| `daemon up`                | Runs the daemon in the foreground, or hosts a session for one project with `--session`                                                                                                              |
| `daemon mcp`               | Starts the MCP server over stdio for a harness; the krudo tools and one prompt per skill, with instructions that say what krudo is, where to start, the questions krudo answers, and the five rules |
| `daemon restart`           | Stops the daemon with the shutdown verb and starts a fresh one, so source changes take effect; removes a stale socket file when no daemon is running                                                |
| `rule lint`                | Evaluates imports against `krudo/architecture/rules.yaml`; only violations new since the baseline fail, with a coverage line per language                                                           |
| `skill list`               | Lists every skill with the copy that resolves and every other copy, across the four skill roots                                                                                                     |
| `skill show`               | Reads one skill: its body, with the frontmatter stripped                                                                                                                                            |
| `skill lint`               | Checks every skill file against the Agent Skills format and every `skills.<slot>` binding; a bad file never hides another skill                                                                     |
| `evidence imports`         | Gives the imports of one file and where each resolves, read in process; an import krudo could not place is unverified with what would place it                                                      |
| `evidence callers`         | Who calls a symbol, per the sources `designs.sources` names; unverified, never clean, without one                                                                                                   |
| `evidence implementations` | What implements an interface, per the sources; unverified without one                                                                                                                               |
| `evidence search`          | Symbols by name from the sources and read in process (oxc, tree-sitter), so a search finds symbols without a source; a call site still needs one; files by path, keyword and fuzzy                  |
| `recall search`            | What was decided before, and why: decisions, findings, report cards and lessons; no model                                                                                                           |
| `feature plan`             | The Planner proposes the shape of the work: interfaces, phases and tasks; four code gates check it                                                                                                  |
| `feature list`             | Every design, with its state, its next step, and how many tasks are done                                                                                                                            |
| `feature lint`             | The four code gates again at the head; no model, nothing written                                                                                                                                    |
| `feature agree`            | The user agrees the shape, or the tasks, passing an item over with a reason when one is named (user only)                                                                                           |
| `feature review`           | The tasks against the agreed shape at the head; calls the model once                                                                                                                                |
| `feature import`           | Bring an OpenSpec change in as a design; the same code gates; no model                                                                                                                              |
| `feature assign`           | The orchestrator assigns the agreed tasks to the agents; the R6 gate refuses a redesign; writes tasks.md and an assigned decision                                                                   |
| `agents list`              | Every agent file under `krudo/agents/`, and every one krudo cannot read; no model                                                                                                                   |
| `agents lint`              | The one gate of the agents list: a description, an edit glob the path matches read, a skill that resolves; no model                                                                                 |
| `change open`              | Gathers the diff of a pull request, a branch or a range and runs the five blocking checks; no model                                                                                                 |
| `change list`              | Every change, with its state and its next step                                                                                                                                                      |
| `change lint`              | The blocking checks again at the head the target now has, and the review check; no model, nothing written                                                                                           |
| `change review`            | What the change does, and where the risks are; calls the model twice, findings anchored on lines the diff changed                                                                                   |
| `change ask`               | A question about a passage of the change, answered with citations and its relation to the contract                                                                                                  |
| `change agree`             | The user agrees the change, passing an item over with a reason when one is named; `--post` approves the pull request (user only)                                                                    |
| `change reject`            | The user rejects the change, saying why; `--post` requests changes on the pull request (user only)                                                                                                  |
| `inbox list`               | One screen of everything waiting on the user — briefs, designs, changes and their open items — with the first-pass approval rate per noun; reads, never calls a model                               |

```text
$ pnpm krudo done
evidence from 2026-12-09T02:04:26.509Z

Shopping cart  I can add a product to my shopping cart
    domain ok, api ok, browser ok

Shopping cart  I cannot add an out-of-stock product
    domain ok, api ok, browser ok

Shopping cart  I must be signed in to add a product
    api ok, browser ok

done: every claim passes wherever it is registered, and none is vacuous
```

- Every command takes `--json`, and `-h` for help written to be enough to work from without a skill.
- `krudo --version`, or `krudo -v`, prints the version.
- Exit codes: 0 when all is well, 1 when something needs attention, 2 for a usage error.
- Results go to stdout and diagnostics to stderr, so stdout stays parseable.

## Where it runs

krudo treats the repository as one unit. It keeps one folder, `krudo/`, at the root of the repository, and every command works on that one directory: the krudo root. Briefs, the lock, the runner config, the evidence and the project rules all live there.

The krudo root is found from the current directory:

- The nearest directory upward that uses krudo: it has a `krudo.config.ts` (or `krudo.config.js`, or `dist/krudo.config.js`), or a `krudo/` folder with an `AGENTS.md` or a `.ts` file. A `krudo/` folder holding only evidence does not count. This is what keeps a krudo folder that already sits deeper down working: run the command from inside it.
- Else, when the directory is directly under `examples/` at the repository root, that directory: every folder directly under `examples/` is its own krudo root, before or after it has krudo. `krudo init` inside a new example writes there and never at the top of the repository.
- Else the one package of the workspace that uses krudo, when there is exactly one. With several, the command fails, names them, and asks you to run from inside one.
- Else the root of the repository: the nearest directory upward with a `pnpm-workspace.yaml`, or a `package.json` with `workspaces`, else the nearest package. In a repository where nothing uses krudo yet, `krudo init` and `krudo scaffold` create the folder there. That is the rule.

`--root <dir>` names the krudo root, and nothing else is searched. The directory must mark itself: a workspace file, a `package.json`, or the top of a git repository — so a Go or Python repository that uses krudo works with `--root .` too. A package name or path names it too, when that directory uses krudo, is directly under `examples/`, or is the repository root: `krudo done examples/cart`.

## What a claim is

A claim is a requirement. Its name is a sentence a business person would say, grouped under a feature,
optionally under a domain and system, and its givens say the situation.

krudo finds claim files by scanning the krudo root: every `*.feature.ts` file and every other `.ts` file
that imports a node constructor — `system`, `domain`, `feature`, or `requirement` — from `@krudo/core`.
Listing claims imports those files. They are data until registered, so listing claims loads the executors
those files import but runs nothing.

## krudo run

`krudo run` requires a config at the krudo root. krudo looks for it in this order:
`dist/krudo.config.js`, then `krudo.config.js`, then `krudo.config.ts`. The first found
wins. The config maps executors to runners, and optionally declares services to start:

```ts
export default defineConfig({
  services: [
    {
      tag: Postgres,
      layer: Postgres.Live,
      env: { KRUDO_DATABASE_URL: (pg) => pg.connectionString }
    }
  ],
  runners: [
    { runner: 'vitest', tags: [App, Api], executors: apiEnv },
    { runner: 'playwright', tags: [Web], executors: webEnv }
  ]
})
```

`services` is optional. When present, each service is started once before any runner fires,
its `env` mappings are written to `process.env` so child runner processes inherit them, and
it is stopped cleanly after all runners exit. A service with no `env` entries emits a startup
warning because runners will not receive its output.

````

Filters narrow which claims run:

- A code (`CART-R.add-to-cart`) runs the requirements of that claim or feature.
- `--file=<path>` runs the requirements declared in that file. It is not given together with a code.
- `--runner vitest|playwright` restricts to one runner.

A filter that matches nothing prints `krudo: no claim matches '<filter>'` and exits 2 without touching
`krudo/evidence/`.

A run with a filter, or with `--runner`, replaces the evidence of the last run. Claims that did not run
are reported by `krudo done` as never run. Run without a filter before asking `krudo done`.

A selection nothing can run (for example `--runner playwright` on a package with only a vitest binding)
exits 2 and leaves the evidence alone.

Runner shims are written to `.krudo/` inside the krudo root and deleted after the run. An
interrupted run (`Ctrl-C`) cleans them up too. A krudo root runs one `krudo run` at a time: a second one
exits with 1 and names its package. The lock is `.krudo/run.lock` in the krudo root. When "another krudo
run is active" appears and no `krudo run` is running, delete the lock file.

Exit codes: 0 when the tests passed and evidence was recorded, 1 when a test failed, no evidence was
recorded, or another `krudo run` is active in the krudo root, 2 for a usage error or a selection nothing
can run.

## What done means

A claim is done when it passes at every executor that ran it, and none of them is vacuous: a vacuous claim still passes with `act` replaced by a no-op. It is not done when no executor ran it, or when an executor that ran before did not run this time. A clean run redefines what each claim is proven at. A failed run cannot shrink that, because its tests may not all have run.

## krudo init

`krudo init` installs the skills and scaffolds the project rules at the krudo root (see [Where it runs](#where-it-runs)). Run it once after `krudo scaffold`:

```sh
pnpm krudo init
````

It writes six kinds of file:

- **Skills** — `.agents/skills/<name>/SKILL.md`: one per skill krudo ships (`krudo-done`, `krudo-brief`, `krudo-goalposts`, `krudo-build`, `krudo-rule-lint`, `krudo-evidence`, `krudo-design`, `krudo-review`, `krudo-inbox`), and no other name. Owned by krudo and updated when the text changes; see [krudo skill](#krudo-skill).
- **Project rules** — `krudo/AGENTS.md` at the krudo root, one file. Written once; the project fills in its own content. Never overwritten.
- **Pointer** — `AGENTS.md` at the krudo root, with a managed block that names `krudo/AGENTS.md` and says to read it before writing tests.
- **Hooks** (with `--hooks`) — `.claude/settings.json`: the Claude Code stop hook. It runs `krudo done` and blocks Claude from stopping when the work is not done.
- **MCP entry** — the file of each agent host the project already uses (`.mcp.json` for Claude Code, `opencode.json`, and so on), with a `krudo` server. Other servers in the file are kept.
- **The ignore** — `.gitignore` at the krudo root gains `**/krudo/designs/` and `**/krudo/changes/`: a design and a change are local records of who agreed what, never committed. The other lines of the file are kept as they are; only the lines it lacks are added.

Running `krudo init` again is safe. Skills are updated only when their text changes. Project rules are never overwritten. The pointer block is replaced in place.

**Hook shape:** the `.claude/settings.json` stop hook was verified against third-party configurations and search results because the official reference at `code.claude.com/docs/en/hooks` and `docs.anthropic.com/en/docs/claude-code/hooks` returned 403 during development. The shape (`{ hooks: { Stop: [{ hooks: [{ type, command }] }] } }`) matches the documented JSON schema found in multiple third-party references.

## The agreed state

`krudo/lock.json` holds a fingerprint of each claim: its name, its givens, the registrations (the executor keys in order), and each observe's hash. It also holds the text each observe had when it was agreed, so `krudo guard` can show the exact diff without reading git history.

The lock is committed to version control. A pull request that changes an observe shows the old and new text in the diff, as the promise it records.

## krudo guard

Compares every claim against `krudo/lock.json` and scans the testing layer for patterns that hide a failure. No model is called. Exits 1 when it finds a foul.

**Fouls checked:**

- `observe-changed` — an observe was edited after it was agreed
- `name-changed`, `givens-changed`, `registrations-changed` — the claim structure changed
- `claim-removed` — a claim was deleted while its lock entry remains
- `unagreed-claim` — a claim was added without being agreed
- `observe-asserts-nothing` — an observe that checks nothing
- `skipped-test` — `it.skip`, `test.skip`, `test.fixme`, `xtest`, `xit`, `t.Skip`
- `stub` — `vi.mock`, `vi.fn`, `vi.spyOn`, `jest.*`, `sinon`, `nock`
- `sleep` — `Effect.sleep`, a `sleep` or `waitForTimeout` called on anything, `setTimeout`
- `retry` — `Effect.retry` written or called, `.retry()`, `retries: 3`, `let retries = 2`
- `implementation-check` — SQL words in a string or a template, or an assertion on a mock (`toHaveBeenCalled…`)
- `tautology` — `assert.equal(x, x)` or `expect(true)`
- `stale-evidence` — a testing-layer file changed after the evidence was recorded

Every scan foul is read from the syntax tree, so it holds however it is
written and a commented-out call, a word in a string or a regular expression
is not one. `skipped-test` is read in every language krudo reads; the other
five in TypeScript and JavaScript, where the tests are written on `it`,
`expect`, `vi` and `assert`. A file that does not parse is read by its lines
too, so nothing that was a foul stops being one.

**Declaring a justified stub:** add a `krudo-stub: <reason>` comment on the line above or the same line; a justified sleep takes `krudo-wait: <reason>`, and SQL or an assertion on a mock in a test of the database layer takes `krudo-impl: <reason>`. A stub in a boundary that `krudo/AGENTS.md` marks "never stubbed" is still a foul, whatever the comment says.

**Exit codes:** 0 when clean, 1 when there is a foul, 2 for a usage error.

`krudo done` is false while a foul is open. Run `krudo guard` to see what it found.

## krudo claim agree

Writes or updates `krudo/lock.json` for the claims in scope. The claim form freezes every claim exactly as it stands:

```sh
krudo claim agree
krudo claim agree examples/cart
```

Running it again changes nothing unless a claim changed. It records who agreed (from `git config user.name` and `git config user.email`), when, and how (terminal, agent, or elicitation).

**Not proven at a boundary:** when a boundary is knowingly unproven (for example, a UI layer not yet built), record it rather than leaving a foul open:

```sh
krudo claim agree --not-proven CART-R.add-to-cart Web --reason "browser tests not written yet" --owner alice
```

The boundary is then not a reason `krudo done` is false, and `krudo claim list` says so. `krudo claim guard` lists the agreement with its reason and owner.

A not-proven record narrows the rule for one claim. A project-wide rule override goes in `krudo.config.ts`.

## krudo up

`krudo up` runs the daemon in the foreground. The daemon is a doorman: it keeps one session per project warm (claim files stay imported), routes requests to the right session, and closes idle ones.

**Socket:** `~/.config/krudo/daemon.sock`, or the value of `KRUDO_SOCKET`. Only your user can open it (the socket is mode 0600 and its parent directory is 0700).

**Self-start:** the first krudo command that uses the daemon (agent verbs) starts one automatically in the background when no socket is there. CI never starts one (`CI` is set). Set `KRUDO_DAEMON=off` to disable routing through the daemon entirely.

**Idle exit:** the daemon exits thirty seconds after its last session closed. A project with no active requests idles out its session after fifteen minutes.

**Per-project binary:** when a project has its own `@krudo/cli` in `node_modules`, that binary hosts the session. A project on another krudo version runs its own sessions.

**Concurrency:** each session works two requests at a time. One busy project does not hold up another.

**Environment variables:**

- `KRUDO_SOCKET` — Override the socket path (default: `~/.config/krudo/daemon.sock`)
- `KRUDO_DAEMON=off` — Disable daemon routing; nothing starts or contacts one

**Exit codes:** 0 when the daemon exits cleanly (idle or signal), 1 when another daemon is already listening or the socket cannot be bound.

## krudo rule lint

`krudo rule lint` evaluates the imports of the krudo root against the
architecture rules in `krudo/architecture/rules.yaml`, and fails only on the
violations that are new since a baseline.

**The rules file** is a layers file in plainer-code's `v1alpha1` schema, and a
plainer-code rules file loads unchanged. Each layer selects its files by
path globs (`include.paths`) or by package globs (`include.packages`: a Go
import path; the name of the nearest `package.json` for TypeScript and
JavaScript; the package a Java or Kotlin file declares),
and forbids import targets, each with a `rationale` and a `remediation` and a
`severity` of `error` (the default) or `warning`:

```yaml
version: v1alpha1
layers:
  - name: domain
    include:
      paths: ['internal/domain/**']
    forbid_import:
      - targets: ['internal/storage']
        rationale: The domain depends only on the ports it declares.
        remediation: Declare a port and wire it in internal/app
```

Without the file the exit is 2 and the message names the path to create.

**Freeze semantics:** a violation also present at the baseline is
grandfathered and kept on the record; only new ones fail. The default
baseline is the merge-base with the default branch (`origin/HEAD`, else `main`
or `master`); `--baseline <rev>` names another, used as given. On a tree with
no git every violation is new. The result says how the baseline was chosen:
the `baseline:` line reads `1ed08b0 (merge-base with main)`,
`1ed08b0 (given with --baseline)`, `1ed08b0..9f3c2d1 (given with --diff)` or
`none — every violation is new`, and `baseline` in the JSON carries `how`:
`merge-base`, `given`, `diff` or `none`.

**A range:** `krudo rule lint --diff <a>..<b>` reads only the files that
differ between two revisions, each as the head committed it, and the base of
the range is the baseline. The working tree is not read: the same range gives
the same answer wherever the tree stands, so a branch, a merged pull request or
a past change can be linted without a checkout. The result's `diff` names the
range, its two commits and its files. A range goes with neither a path nor
`--baseline`, and one whose revisions are the same, or that changes nothing, is
a usage error. This is the read `krudo change open` makes for its `rules`
gate ([krudo change](#krudo-change)). Through MCP `krudo_rule_lint` takes `diff`.

**Coverage, always:** the last line before `next` says, per language, what
krudo resolved and what it could not. A file krudo could not evaluate is
`unverified` — with the reason and what would verify it — and is never clean:
the exit is 1 even when no violation is new.

**Every language krudo reads:** Go, TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`),
JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`), Python, Java and Kotlin. Each has one
extractor and one resolver, and one evaluator reads them all, so a finding has
the same shape wherever the import was seen. A resolver places an import of
this repository under the krudo root and keeps everything else as written:

| Language               | An import of this repository resolves to                                                                                                    | Kept as written                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go                     | the package directory, under the module path of `go.mod`                                                                                    | the standard library and other modules                                                                                                                                                                                                                  |
| TypeScript, JavaScript | the file a relative import names, with TypeScript's extension and index lookup (a `.js` may name a `.ts`)                                   | a bare module name: a package — unless the nearest `tsconfig.json` declares a `paths` alias it matches, in which case the file a target names is placed, and a bare import whose target file is not in the tree is `unverified (a tsconfig path alias)` |
| Python                 | the module's file or the package's directory, found by the longest dotted name in the tree; a relative `from` is read against the file      | the standard library and a third-party package                                                                                                                                                                                                          |
| Java, Kotlin           | the class file a type names (a nested type or a static member names its class); `a.b.*` is the package directory, the one the files declare | a library                                                                                                                                                                                                                                               |

**A target names what the resolver places.** A Go import resolves to a
directory and a TypeScript import to a file. One target names both:
`internal/storage/**` matches the directory (`internal/storage`, a Go or
Python package, a Java or Kotlin star import) and every file under it
(`internal/storage/store.ts`, `internal/storage/sub/deep.ts`), because `**`
spans zero or more segments. A sibling (`internal/cache`), the parent
(`internal`) and an unrelated path (`cmd/server/main.go`) do not match. The
one form `dir/**` does not match is the bare directory named inside a full
import path kept as written (`github.com/x/mod/internal/storage`): the bare
target matches that, and still matches only the directory. Keep the bare
target alongside `dir/**` when a rule must cover that form too.

**A rules file using `dir/**` pairs with plainer-code at commit
bb5123b75c9931487560b53d87086fd0e8e227ab (2026-12-15), the commit krudo ports
the matcher from.** A matcher older than that commit can read `dir/**` with
wrong results and no error — a version mismatch fails silently — so upgrade
both tools together.

**A target that names a folder alone** — `internal/storage`, not
`internal/storage/**` — can never match the files under it. In a lint of the
whole tree, each such target comes back as a `hint` naming the form to add,
when an import resolves under it that no other target of its rule matches: a
folder no import points into, and a bare `__init__.py` no ordinary import
resolves to, get none — a note, never a finding.

**A short import list** leaves a file `unverified` as a whole, and the reason
says which: an error that holds or breaks an import is `unverified (parse
error)`, and an import that names no module, as `import(name)` or
`require(name)` does, is `unverified (an import names no module)`. A parse
error after a whole import list leaves the file evaluated, and the coverage
line counts it (`1 file with a parse error after its imports`).

**`designs.languages`** in `krudo.config.ts` narrows the lint to the languages
a repository counts (`designs: { languages: ['go', 'ts'] }`): a file of another
language is out of scope, neither read nor unverified. An unknown name, an
empty list, or a config that cannot be loaded is a usage error.

**Never importers:** the test files a framework collects (`_test.go`,
`a.test.ts`, `a.spec.tsx`, `test_a.py`, `ATest.java`, `ANamesIT.kt`), and
krudo's own wiring (`krudo.config.ts` and everything under `krudo/`). Both
are still read and counted in the coverage.

**A finding** names the rule (`layer/target`), the file and line of the
import, the evidence (`importer → imported`), the severity, the rationale, the
remediation, and the source, revision and digest it rests on.

**One folder:** `krudo rule lint <path>` lints one folder. The path is
relative to the current directory (an absolute path works too) and
must be under the krudo root; `.` is the folder the command ran in. A path
outside the krudo root, or one that is not there, is a usage error (exit 2),
never a clean lint.

```sh
pnpm krudo rule lint            # the text: findings, then the coverage line
pnpm krudo rule lint --json     # the same result the daemon and MCP return
pnpm krudo rule lint internal   # one folder, relative to the current directory
pnpm krudo rule lint --diff main..feat   # only what the branch changed, read at its head
```

**Exit codes:** 0 nothing new and every file evaluated · 1 new violations or
unverified files · 2 usage error, including no rules file.

Through MCP the same verb is `krudo_rule_lint`, read-only. It is the first
tool named by the vocabulary: `krudo_<noun>_<verb>`, where the verb alone says
what a call costs. To ask what one file imports, `krudo evidence imports` reads
the same facts (next section).

## krudo evidence

`krudo evidence imports <path>` gives every import of one file with the line it
is on and where it resolves, read in process by the same extractor and resolver
`krudo rule lint` uses. No model is called. The path is relative to the current
directory.

```sh
pnpm krudo evidence imports src/app/order.ts
pnpm krudo evidence imports --json src/app/order.ts
```

```text
src/app/order.ts (ts): 4 imports, 3 placed, 1 unverified

    1  react                       package
    2  ./storage.js                → src/app/storage.ts
    3  @/config                    unverified: a tsconfig path alias — verified by a tsconfig paths resolver
    4  @/storage                   → src/app/storage.ts

coverage: ts 3 imports resolved, 1 import unresolved, 1 file unverified (a tsconfig path alias)
source: tree-sitter at 1a2b3c4

next: Some imports could not be placed; krudo rule lint names every file of the krudo root that could not be evaluated.
```

The result carries `imports` (each with its `specifier`, its `line` and its
`resolution`), `unverified` (the file itself when it could not be read whole),
`coverage` for its language, and `sources`: what answered, at which revision,
from which digest. An import krudo could not place is `unverified` with what
would place it. `--json` equals the daemon's result and MCP's
`structuredContent`.

**Exit codes:** 0 every import placed · 1 an import unplaced, or the file not
read whole · 2 usage error: no path, a path outside the krudo root, a file
krudo does not read, or a language outside `designs.languages`.

Through MCP the same verb is `krudo_evidence_imports`, read-only.

### Callers, implementations and search: the sources

Who calls a symbol and what implements an interface need a type checker, so
krudo asks a source for them (F10). A source is an MCP server named in
`krudo.config.ts`:

```ts
export default defineConfig({
  runners: [/* ... */],
  designs: {
    sources: {
      agentLsp: { command: 'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] },
      codebaseMemory: { command: 'codebase-memory-mcp' }
    }
  }
})
```

`runners` may be left out in a project that binds none yet: the config then
serves the architecture alone, and `krudo run` says it has nothing to run.

- **agent-lsp** wraps real language servers; **codebase-memory** is an
  approximated graph. Each is a `command` krudo starts in the krudo root and
  stops when it is done, or a `url` of a server krudo expects to be running
  (krudo adds the krudo root to its workspace and never stops it; against
  agent-lsp 0.30.3, observed 2026-12-30, it also starts the server's LSP
  client itself when none runs yet, so a freshly started server answers). A
  source that names both, or neither, is refused. krudo reads JSON: it starts
  agent-lsp with `AGENT_LSP_OUTPUT_FORMAT=json`, and a server you start
  yourself must run with it too, or its answers are refused as unreadable.
  The env is honoured (observed 2026-12-30): every answer arrived as JSON,
  often as several text parts — the payload first, then "Next step" hints;
  krudo reads the first.
- **Precedence (F3).** With both, every source is asked. When they name the
  same callers the list is one and `sources` names both. When they disagree,
  the language server's rows are the answer and `disagreements` records what
  each said beyond the other. A source that could not be reached, found
  nothing, or answered for another revision does not decide; `failed` names it.
- **Freshness (F2).** A source answers for the working tree at the head. A
  `--rev` naming another commit is stale for every source: the answer is
  `unverified`. codebase-memory is also asked whether each file of its answer
  is still as it indexed it; one that is not makes the answer `stale`.
- **Never clean (F12).** With no source configured, with none serving the
  language of the symbol, or with none answering, the answer is `unverified`
  and says what would verify it. Every answer carries `coverage` (per
  language: its files and the sources that serve it) and `sources` (what
  answered, asked what, at which revision, from which digest).

This package pins `@blackwell-systems/agent-lsp` at exactly `0.30.3` in its
`devDependencies` (the npm bare name `agent-lsp` is an unrelated placeholder).
The pin exists so the recorded fixture (`test/fixtures/sources/agentlsp-recorded.json`,
captured from the real server on 2026-12-30) and the integration tests
(`test/agentlsp-live.test.ts`, which run only when `AGENT_LSP_AVAILABLE=1` is
set — CI never sets it, so a normal run skips them) describe one exact server:
the one every observed answer came from.

```sh
pnpm krudo evidence callers total [--rev <sha>]
pnpm krudo evidence implementations Store
pnpm krudo evidence search "order"
```

```text
$ pnpm krudo evidence callers total
callers of total: 3 call sites per agent-lsp

  target                    src/app/cart.ts:3:14

  src/app/checkout.ts:7:11  checkout
  src/app/render.tsx:12:5   render
  src/app/render.tsx:21:5   render

sources: agent-lsp at 1a2b3c4 (callers total)
coverage: ts 6 files (agent-lsp)

next: The callers are the blast radius of total: change what it promises with them in mind.
```

```text
$ pnpm krudo evidence search "order"
search "order": 2 symbols per agent-lsp · 1 file in process

  symbols:
    Order       class       src/app/order.ts:5   (agent-lsp)
    orderTotal  constant    src/app/order.ts:12  (oxc)

  files:
    src/app/order.ts

sources: agent-lsp at 1a2b3c4 (search order)
coverage: ts 6 files (agent-lsp)

next: krudo evidence callers Order gives who calls a symbol.
```

The shape of a `callers` row depends on the source that answers. A language
server gives one row per call site: its `path`, `line` and `column`, the
`name` of the function that makes it, whether a test makes it (`test`), and
its `source`. The graph gives one row per caller symbol: its `path`, the
`line` where that caller is declared, its `name` and `source`, and no column.
Bases observed 2026-12-30, agent-lsp 0.30.3: the tools take 1-BASED positions
(a 0 line is refused: "line must be >= 1, got 0"); `go_to_symbol` and
`find_references` answer 1-based rows, and the LSP ranges (`find_symbol`,
`incoming`, `fromRanges`) are 0-based, mapped +1 by the adapter. A server
with no call hierarchy for the item answers from references instead, and
those rows say `kind: 'reference'`: observed as `find_callers` answering the
plain text "No call hierarchy item found at \<file\>:\<line\>:\<col\>" when the
position is not on a symbol, and krudo falls back to `find_references` there;
the missing-`callHierarchyProvider` branch of that fallback was never
observed live (neither installed server lacks the provider) and is covered by
the stub test. A symbol is a
name, or a dotted path as agent-lsp takes it (`Order.total`). `search` asks
the sources for symbols and reads the krudo root in process for them too —
the declarations oxc and the tree-sitter grammars find — so a search finds
symbols without a source. Every symbol row names where it came from: the
source that answered, or `oxc`/`tree-sitter` for a symbol read in process.
A call site still needs a source. The files whose path matches are read in
process, by keyword and fuzzily. No model is called; the verbs write nothing.

**Exit codes:** 0 a source answered · 1 unverified or stale, or no source
knows the symbol · 2 usage: no symbol, an unknown `--rev`, a
`designs.sources` that does not read, or `designs.languages` that leaves
nothing to ask (no file of the tree in a language it names, or a target in
another language). For `search`, an allowlist that names no language of the
tree is not a usage error: no source is started, the symbols are `unverified`
and the exit is 1, and the files are still read.

The verbs ask through one function (`ask` in `evidencefacts.ts`), which is
the one a gate asks through when it needs who calls a symbol (F13): an
agent's answer and a gate's come from the same code path.

**Through MCP:** `krudo_evidence_callers`, `krudo_evidence_implementations`
and `krudo_evidence_search` are the same verbs, read-only.

## krudo recall

`krudo recall search "<query>"` searches the memory of record and calls
no model (F8). Artifacts are the memory: what a repository decided is in
the files krudo already writes, and a search reads them. Every word of a query
must be in a document, so search for a few; and the id of a design or a change
is itself a query, listing that record's decisions and open findings.

- **decision** — a brief: a gap the user passed over (with the reason), a gap
  agreed, a rule narrowed, an agreement on the record; a design and a change:
  every decision of their ledger, with its reason and what it was about (the
  item, the target or the goal it names).
- **finding** — a brief's last refusal and its change requests; a foul
  `krudo brief review` remembered; a design's open gate findings; a change's
  open items and the findings of its review.
- **report-card** — the card `krudo done` writes beside a brief; the ones the
  memory server holds.
- **lesson** — what `krudo claim heal` and `agree --pass` remembered.

The briefs and cards are every package's `krudo/briefs/`; an archived brief is
left out, as it is everywhere; a design's and a change's records are read under
the krudo root. Lessons live in the repository's memory file
(`~/.config/krudo/memory/<host>/<owner>/<repo>/memory.jsonl`, or
`KRUDO_MEMORY_HOME`), which the search reads **as a file**: no memory server
is started, nothing is written, and with no memory file the briefs still
answer. Every word of the query must be in a document, as a whole word, the
start of one, or a near miss; `--tag <feature>` keeps the search to the briefs
of one feature.

```sh
pnpm krudo recall search "stock limit"
pnpm krudo recall search --json "agreed" --tag "Shopping cart"
```

```text
$ pnpm krudo recall search "stock"
recall "stock": 1 hit

  decision     brief b_a1b2c3d4e5f6: gap 1 passed over
    "A shopper cannot add more than the stock allows" (limit-reached) in feature "Shopping cart" was passed over: Not worth a claim
    examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json

coverage: decision 12 documents · finding 4 documents · report-card 3 documents · lesson 2 documents
sources: artifacts at 1a2b3c4 · memory at none

next: Read what a hit names, or narrow the query: krudo recall search "stock" --tag <feature>.
```

Each hit names its `kind`, `title`, `text`, where it is (`path`), when (`at`)
and the features of its brief (`tags`). The result carries `coverage` (how
many documents of each kind were searched) and `sources` (the artifacts at
the head, and the memory file), each with a digest (F12). Through MCP the
same verb is `krudo_recall_search`, read-only.

**Exit codes:** 0 searched, found or not · 1 the memory file could not be
read (the briefs were still searched) · 2 usage.

## krudo feature

`krudo feature plan "<goal>"` asks the Planner for the **shape** of a piece of
work — how it should be built — and refuses the shape the code cannot back.
The Planner is a role: it proposes, and four code gates decide. Only you
agree.

**What you get.** One call of the model. The Planner reads the goal, the
architecture as `krudo/architecture/rules.yaml` states it, what `krudo rule
lint` finds at the head, the source files of the krudo root, what was decided
before, and the brief when one is named with `--for <brief>`. It proposes a
summary; the **interfaces** the work adds or changes (a name, a signature, the
file, whether it is new, how many callers it has at the head, and the rules it
is held to, each as `layer/target`); **phases** with **tasks**, each task
listing the paths it touches, a path that does not exist yet marked `new:`;
and the **decisions** it needs from you.

**The code gates** run before you see the design, and no model is in them:

- `touched-paths` refuses a task with no path, a path that is neither in the
  tree nor marked `new:`, and a `new:` path that is already there.
- `layers` refuses a touched file importing what its layer forbids (the same
  evaluator as `krudo rule lint`) and a cycle among resolved imports through a
  touched file.
- `blast-radius` refuses an interface that is not new and claims no caller
  count, one whose claimed count differs from what the sources return, or one
  that the sources find in another file.
- `interfaces` refuses an interface naming no file, or a file that is not
  there, and an annotation naming no rule of the rules file.

A check that could not run is **`unverified`**, never clean: an import krudo
could not place, or an interface no source could be asked about (no source in
`designs.sources`). Every item is numbered, and that is the number
`--pass <n>` names — one call may name several: repeated `--pass` flags, a
comma list, or a range.

**The files.** `krudo/designs/<id>/` holds `design.md`, `interfaces.md` and
`tasks.md` (their frontmatter is the record krudo reads back; the markdown
below it is for people), `findings.json` (the last gate run, and the last
review) and `decisions.jsonl`, which is only ever appended to: the time, who,
through which channel, what was decided and why. `krudo setup init` keeps the folder out of git. `krudo recall search` finds a
design's decisions.

**Only the user agrees.** `krudo feature agree <id> shape` accepts the summary,
the interfaces and the phases; `krudo feature agree <id> tasks` accepts the
task list; a design is agreed when both are, in either order. The gates run
first, and the agreement is refused, and recorded as refused, while an item is
open or a check could not run — unless you pass the items over:
`--pass <n> --reason "<why>"`, one `--reason` for all of them, one `--reason`
per `--pass` in order, or `--reason-file` with one line per item. A pass stays
on the design; a later run still sees it. On MCP the door puts the question to
you through elicitation; a client that cannot ask gets `needsTheUser` and the
command to type.

**How krudo tells an agent's call from yours.** Every agree verb is for the
user: `brief agree`, the `claim agree` freeze, `feature agree`, `change agree`
and `change reject`. A call that came through the agent channel, or that runs
in a shell carrying an agent host's marker (`CLAUDECODE`, `OPENCODE`,
`PI_CODING_AGENT`), is refused with `blocked: true` and nothing is written.
For `feature agree`, `change agree` and `change reject` that refusal comes once
the arguments and the record are checked: a call for a design or a change that
is not there gets the usage error instead, and the MCP server returns it
without asking the user.
So the terminal inside Claude Code, opencode or Pi cannot agree, even when a
person types the command there. Agree from your own terminal, outside the
agent host, or answer the question `krudo_agree` puts to you through the
client.

```sh
pnpm krudo feature plan "Let a shopper remove an item from the cart"
pnpm krudo feature list
pnpm krudo feature lint d_1a2b3c4d5e6f
pnpm krudo feature agree d_1a2b3c4d5e6f shape
pnpm krudo feature agree d_1a2b3c4d5e6f shape --pass 1 --reason "No source on this machine"
pnpm krudo feature agree d_1a2b3c4d5e6f shape --pass 1 --reason "No source here" --pass 2 --reason "Never had a source"
pnpm krudo feature review d_1a2b3c4d5e6f
pnpm krudo feature import openspec/changes/add-auth
pnpm krudo agents list
pnpm krudo feature assign d_1a2b3c4d5e6f
```

**The rest.** `krudo feature list` names every design with its state and its
next step, and, beside the goal, how many of its tasks the checklist marks
done (`tasks 1/3`): what the changes agreed under it have delivered so far. `krudo feature lint <id>` runs the gates again at the head and
writes nothing. `krudo feature review <id>`, once the shape is agreed, calls
the model once more: the Planner, as a reviewer, reads the design and what the
head shows of it — which paths of each task are there, whether each interface
is implemented, asked of the sources — and says what the tasks amount to and
every risk it can see, each anchored at a file and line. An interface is
_implemented_ when a source locates its symbol in the file the design names —
the same reading as `krudo change open`'s contract gate; located in another
file it is `elsewhere`, and a source that knows no such symbol says `missing`.
`krudo feature assign
<id>` calls the model once — the Orchestrator — to assign the agreed tasks to
the roster under `krudo/agents/`; the R6 gate in code refuses a task invented,
a task missing or a path changed, and the answer is written to `tasks.md`, with an `assigned`
decision naming the agents appended to `decisions.jsonl`. `krudo agents list`
names every agent file and every one krudo cannot read; `krudo agents lint`
is the one gate of the roster. An agent's `permissions.edit` may be empty —
a legal roster file — but then no task can be assigned to it, because no
path is inside its edit globs. `krudo feature import
<folder>` brings an OpenSpec change in (`proposal.md`, `design.md`, `tasks.md`)
without a model: each fenced block of `design.md` an interface, each checklist
item of `tasks.md` a task with the paths it cites.

**Exit codes:** `feature plan` and `feature import`: 0 proposed and every gate
clean · 1 proposed with a finding or an unverified check (the design is
written), or the Planner refused (nothing is written) · 2 usage, including no
rules file. `feature lint`: 0 clean · 1 a finding or an unverified check · 2
usage. `feature agree`: 0 agreed · 1 refused · 2 usage. `feature review`: 0 on
course · 1 off course, a finding, or a check that could not run · 2 usage,
including a shape not yet agreed.

Through MCP the same verbs are `krudo_feature_plan`, `krudo_feature_list`,
`krudo_feature_lint`, `krudo_feature_agree`, `krudo_feature_review` and
`krudo_feature_import`; `krudo_feature_agree` is gated like `krudo_agree`.

## krudo change

`krudo change open <target>` gathers a diff and runs the **blocking checks**
that decide whether it may be agreed — and no model is in any of it. A target
is `pr:<n>` (a pull request, read through the `gh` command), `branch:<name>`
(measured from its merge-base with the default branch) or `<a>..<b>`. It
resolves to two commits and the files that differ, again on every verb: a
branch and a pull request move, and a review counts only at the head it ran
against.

**The gates read the tree at the change's head**, as its head committed it,
through git — the same range gives the same answer wherever the working tree
stands — and through the same functions `krudo rule lint`, `krudo claim
guard` and the `krudo evidence` verbs use:

- `rules` (C1): the changed files against `krudo/architecture/rules.yaml`,
  measured from the base; a violation also at the base is grandfathered.
- `guard` (C2): the fouls of `krudo claim guard` over the diff's tests —
  krudo's own wiring, the files a framework collects as tests and the diff's
  claims — a skipped test, a stub, a sleep, an unagreed claim, an observe that
  checks nothing, in every language krudo reads. An application file is not
  read: a timer, a retry setting or a query string there is the code itself.
- `scope` (C3): with a linked design (`--design <id>`), every changed path is
  one its agreed tasks touch; anything else is drift. krudo's own records
  (`krudo/briefs`, `designs`, `changes`, `evidence`, `proposals`) are never
  drift: no task lists them. With `--delivers`, scope reads the delivered
  tasks alone: work another task will do is not this change's drift.
- `contract` (C4): with a linked design, every interface is implemented at
  the head, asked of the sources of `designs.sources`: the symbol is located
  in the file the design names. With `--delivers`, only the interfaces of the
  delivered tasks are asked of.
- `claims` (C5): with a linked brief (`--brief <id>`), `krudo done` passes
  over the working tree; `claimsBeforeCode` is reported beside it.

With `--delivers <ids>` the change names the tasks of the linked design it
delivers (`--delivers T1,T3`, comma separated). The list is recorded on the
change beside the design and brief links, and what a change delivers shows
wherever its links show: `krudo change list`, `krudo change lint`,
`krudo change review` and the MCP answers. It is
refused — before anything is written and before any gate runs — when it
names a task the linked design does not have, when no design is linked, when
the list is empty, or when it names an id twice. With `--delivers`, scope
and contract read the delivered tasks alone. An interface belongs to a
delivered task when its file is among that task's paths. A change delivering
`T1` of nine answers for `T1`'s contract, and the work of the other eight
tasks is not its drift.

A gate whose design or brief is absent is `not-linked`: not a check that ran.
A check that could not run is **`unverified`**, never clean — no source
configured, a head the repository does not hold, a working tree at another
commit than the change's head (the sources answer for the working tree). The
items are numbered, and that is the number `--pass <n>` names — one call may
name several: repeated `--pass` flags, a comma list, or a range.

**The files.** `krudo/changes/<id>/` holds `target.json` (the target and its
files), `findings.json` (the last gate run, the pass-overs and the last
review), `decisions.jsonl` (append-only: the time, who, through which
channel, what was decided and why) and, once reviewed, `summary.md`.
`krudo change list` names the lint as the next step while the last run
holds an open item, the review while none is at the head, and the agreement
after that. A
target's record is written by the verbs that write; `krudo change lint`
writes nothing. `krudo setup init` keeps the folder out of git, and `krudo
recall search` finds a change's decisions.

**The review** (`krudo change review <id>`) calls the model twice, after the
gates: the **Summarizer** says what the change does, one digest per file of
the diff (its gate: exactly the files of the diff, no path outside it cited),
and the **Reviewer** names every risk, missing test and drift, each anchored
at a line the diff changed and none where a blocking check already found one.
A review records what each role took: attempts, and seconds. A review that
does not finish replaces nothing. When the Reviewer gives no judged answer,
the last review stays, and the answer still carries the summary. Where the
change has no review, that summary is written to `summary.md`, marked as no
review. When no answer came from the model, the answer says so, and `next`
names the review to run again and `krudo setup config ai:show`.
**A question** (`krudo change ask <id> "<question>" --at <path>:<line>[-<line>]`)
quotes a passage and gets an answer with citations that resolve at the head,
and whether the passage matches the contract, conflicts with it or is outside
it.

**Only the user decides.** `krudo change agree <id>` is refused, and recorded
as refused, while a blocking finding is open, a check is `unverified` or no
review exists at the head — unless you pass the items over with
`--pass <n> --reason "<why>"`: one `--reason` for all of them, one `--reason`
per `--pass` in order, or `--reason-file` with one line per item.
`krudo change reject <id> --reason "<why>"`
always says why. With `--post` the decision reaches the pull request
(`gh pr review --approve`, or `--request-changes`); it is recorded first,
and when `gh` fails the answer says so. On MCP the door puts the question to you
through elicitation, as it does for `krudo_agree`. A change agreed with
`--delivers` ticks its tasks in the design's checklist: `tasks.md` shows
`- [x]` for each delivered task, and only for those — a refused agreement
ticks nothing, and when the tick cannot be written the agreement stands and
the answer names the file to fix by hand.

```sh
pnpm krudo change open branch:feat/save --design d_1a2b3c4d5e6f --brief b_1a2b3c4d5e6f
pnpm krudo change list
pnpm krudo change lint c_1a2b3c4d5e6f
pnpm krudo change review c_1a2b3c4d5e6f
pnpm krudo change ask c_1a2b3c4d5e6f "Does Save reject an empty key?" --at internal/domain/order.go:3-5
pnpm krudo change agree c_1a2b3c4d5e6f --pass 1 --reason "No source on this machine"
pnpm krudo change agree c_1a2b3c4d5e6f --pass 1 --reason "No source here" --pass 2 --reason "Review is stale"
pnpm krudo change agree c_1a2b3c4d5e6f --post
pnpm krudo change reject c_1a2b3c4d5e6f --reason "Save returns nil." --post
```

**Exit codes:** `change open`: 0 every gate clean · 1 a finding or an
unverified check (the change is written) · 2 usage, including a target that
does not resolve. `change lint`: 0 · 1 · 2. `change review`: 0 nothing to
report · 1 an advisory finding, an open item, a check that could not run, the
review refused, or no answer from the model · 2 usage. `change ask`: 0 answered · 1 refused · 2 usage.
`change agree`: 0 agreed · 1 refused, or agreed and not posted · 2 usage.
`change reject`: 0 rejected · 1 rejected and not posted · 2 usage.

Through MCP the same verbs are `krudo_change_open`, `krudo_change_list`,
`krudo_change_lint`, `krudo_change_review`, `krudo_change_ask`,
`krudo_change_agree` and `krudo_change_reject`; `krudo_change_open` never
calls a model, and the two decisions are gated like `krudo_agree`.

## krudo inbox

One screen of everything waiting on the user. `krudo inbox list` reads the
briefs of the workspace and the designs and changes of the krudo root, and
gives one row per thing that waits for a decision or an answer: a brief to
agree or to answer, a design to agree, a change to review or to decide — and
one row for every finding or unverified check a design or a change still
holds. A finding waits on the user, who fixes it or passes it over with a
reason; an unverified check names the step that verifies it, which an agent
may run. The user's own decisions come first, then what an agent may run;
each oldest first. A row carries `blocked` when only the user may act on it.
A change opened with `--delivers` shows only what its run holds: the work of
the tasks it does not deliver is no one's decision here. Below the rows it
gives the first-pass approval rate per noun: how many of
the agreed designs and changes were agreed with no pass-over and no refusal
or rejection on the ledger. It reads and resolves nothing — no git, no gh —
and never calls a model.

```sh
pnpm krudo inbox list
```

**Exit codes:** 0 · 2 usage.

Through MCP the same verb is `krudo_inbox_list`; it reads only.

## krudo skill

A skill is a folder with a `SKILL.md`: frontmatter with a `name` and a `description`, then the text an agent reads (the Agent Skills format; `scripts/` and `references/` may sit beside it). krudo finds skills, tells an agent which ones exist, reads one on request, and appends one to a role's instructions. Adding a skill changes no code.

**Four roots, first match wins.** A name in several roots resolves to the first, and `krudo skill list` names every copy:

| Precedence | Root                                 | Owner                                                                                                                                                    |
| ---------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1          | `krudo/skills/<name>/SKILL.md`       | The repository, for krudo. Overrides a shipped skill by name                                                                                             |
| 2          | `.agents/skills/`, `.claude/skills/` | The host repository. Read only                                                                                                                           |
| 3          | Built-ins in the binary (`built-in`) | krudo: `krudo-done`, `krudo-brief`, `krudo-goalposts`, `krudo-build`, `krudo-rule-lint`, `krudo-evidence`, `krudo-design`, `krudo-review`, `krudo-inbox` |
| 4          | `~/.config/krudo/skills/`            | You. `KRUDO_SKILLS_HOME` names another folder for it: the one that holds the skill folders                                                               |

krudo writes only `krudo-*` skills under `.agents/skills/`, which is what `krudo setup init` does. It never writes `.claude/skills/` or a skill of another name.

`KRUDO_SKILLS_HOME` replaces the last root with the folder it names, and that folder is the one that holds the skill folders. When it names the folder above them, `krudo skill lint` reports it as a finding and `krudo skill list` says so on stderr, so the skills do not simply vanish.

**Three verbs, read only:**

```sh
pnpm krudo skill list # every skill: the copy that resolves, its description, the copies it shadows
pnpm krudo skill show <name> # the body, frontmatter stripped: pipe it into a prompt
pnpm krudo skill lint # every skill file and every binding; exit 1 on a finding
```

```text
$ pnpm krudo skill list
3 skills:

  code-review           agents      .agents/skills/code-review/SKILL.md
    Review the changes since a fixed point along two axes.
  krudo-done            built-in
    Use before stopping any piece of work. Run `krudo done` and stop only when it passes.
  ship-it               repo        krudo/skills/ship-it/SKILL.md
    Use before a release.

1 file is not a skill krudo can read; krudo skill lint says why.

next: krudo skill show <name> reads one in full.
```

**A file that is not a skill** is reported with its path and its reason, and never hides another skill: it resolves to nothing, so the next copy of its name is the one that resolves. `krudo skill lint` checks the format (the file opens with a frontmatter block, the block is valid YAML, the `name` is lower-case letters, digits and hyphens and equals its folder, and there is a `description`) and the bindings.

**Bind a skill to a role slot** in `krudo.config.ts`:

```ts
export default defineConfig({
  runners: [/* ... */],
  skills: { review: 'ship-it' }
})
```

The skill's body is appended to the instructions of the role that answers the slot: `### Skill: ship-it`, then the text. The slots are `review`, `design`, `planner`, `summarize` and `explain`. Today one role answers a slot: the Referee, on `krudo brief review`, answers `review`. The other slots take effect as their roles land; a binding to them is accepted and checked. A role routed through a headless agent (see [Where an agent's answer comes from](#where-an-agents-answer-comes-from)) receives the skill in its prompt file like any other.

**Through MCP:** `krudo_skill_list`, `krudo_skill_show` and `krudo_skill_lint` are the same verbs, read-only, and the server serves one prompt per skill: `prompts/list` names each with its description, and `prompts/get` returns its body. A session lists the skills that resolved where it started, so start a new one after adding a skill.

**Exit codes:** `skill list` 0. `skill show` 0, or 2 when no skill has that name. `skill lint` 0 when every file reads and every binding resolves, 1 on findings, 2 for a usage error.

## Memory

Krudo bundles the reference MCP memory server (`@modelcontextprotocol/server-memory`) and starts it itself — nothing needs configuring. Memory is keyed by the git remote, so all worktrees of one repository share one memory and two separate repositories never see each other's.

**Where the file is:** `~/.config/krudo/memory/<host>/<owner>/<repo>/memory.jsonl` (or the value of `KRUDO_MEMORY_HOME` when it is set). Each repository gets its own file and its own server process. `krudo recall search` reads the file without the server (see [krudo recall](#krudo-recall)).

**Nothing is ever deleted.** The client has no way to remove an entry. What stops being used sinks in rank: recall returns the most-used entries first, then the most recently used, then the newest. A rank sidecar (`memory.jsonl.rank.json`) tracks use counts without touching the memory file itself.

**One file per repository, one process per session.** The spec describes one memory per machine; this is the deliberate difference (decision p10). Two worktrees of one repository share one file through the tool's own write-lock; each session starts its own server process pointed at that file.

The session starts and stops the memory tool with the first role that uses it, in m7.

## The hooks

`krudo init --hooks` writes three events to `.claude/settings.json` for Claude Code:

| Event       | Trigger            | Command                                                          |
| ----------- | ------------------ | ---------------------------------------------------------------- |
| Stop        | Claude stops       | `krudo done` — blocks if not done                                |
| PostToolUse | Edit or Write tool | `krudo guard --hook save` — scans the krudo root that file is in |
| PreToolUse  | Bash tool          | `krudo guard --hook commit` — only fires for `git commit`        |

The save hook reads the saved file path from the JSON Claude Code sends on stdin; if it is not a claim file it exits 0 silently. The commit hook reads the command from stdin and runs only when it includes `git commit`. Both redirect stdout to stderr, so the host shows the report to the model.

**Shape note:** the hook shape was verified against third-party Claude Code configurations because the official reference (`code.claude.com/docs/en/hooks`) returned 403 during development.

## How a piece of work goes

A brief is what you bring to krudo when you have a piece of work to do. The harness sends the whole brief to krudo at once; krudo never prompts for it. Only the user agrees.

**1. Open a brief.**

```sh
krudo brief "Let a shopper remove an item from the cart"
# → Brief b_a1b2c3d4e5f6 opened.
# → Requirements:
# →   1. A shopper can remove an item from the cart
# → Open questions:
# →   q1: Should signed-out shoppers be able to remove items?
# → Next steps:
# →   krudo answer b_a1b2c3d4e5f6 "<your words>"
# →   krudo agree b_a1b2c3d4e5f6 requirements
```

The brief is saved to `krudo/briefs/<id>.json` and never committed to git.

**2. Answer round by round.**

The builder relays each question to the user as written, and returns the user's words as written:

```sh
krudo answer b_a1b2c3d4e5f6 "No, only signed-in shoppers"
# → Brief b_a1b2c3d4e5f6 updated.
# → Requirements:
# →   1. A signed-in shopper can remove an item from the cart
```

Repeat until there are no more open questions.

**3. Agree the list (user only).**

The user runs:

```sh
krudo agree b_a1b2c3d4e5f6 requirements
# → Brief b_a1b2c3d4e5f6 requirements agreed.
# → Next: krudo generate b_a1b2c3d4e5f6
```

The agreement records who agreed, how, and how long after the last question. The next step is `krudo generate`, which writes the claims.

### The decision step

Before the Analyst writes a requirement, krudo asks the decision model one question: is there enough information to write requirements for this brief? The model sees what krudo knows: the claims, the code map, the brief and the conversation so far.

- **Enough**: the Analyst runs as above.
- **Read**: the code would supply what is missing. krudo reads the files the model named, whole, and asks again, once.
- **Ask**: only the user can supply what is missing. krudo writes no requirement; it asks for what it needs, and `krudo answer` carries on from there.

Files krudo reads for a brief are sent whole to the model provider, within limits: at most five files, 8,000 characters of one file and 24,000 in all. Only files in the code map are read, and only from inside the krudo root.

## krudo generate

The goalposts are the claims, written before the code. `krudo generate` takes a brief from agreed requirements to frozen tests.

### One gap check first

Before anything is written, the Critic reviews the agreed requirements and proposes the business situations not yet claimed. Each gap names a feature, a kind (empty-state, limit-reached, not-allowed, etc.) and why it matters. The command returns at once with the gaps. Nothing is written.

The user agrees each gap they want with:

```sh
krudo agree b_a1b2c3d4e5f6 proposal 1
krudo agree b_a1b2c3d4e5f6 proposal 2
# ...
```

Gaps that are never agreed are passed over. `krudo generate b_a1b2c3d4e5f6` runs again when the user has settled all the gaps they care about.

### Then the Author writes

With no pending gaps, the Author reads the agreed requirements, the project's own executor handles, factories and example claims, and writes one claim file per requirement. Each claim has an executor for every boundary the project has. A new test must fail before the feature exists; a test of existing behaviour must pass.

### The gate

No test is shown to the user until the gate accepts it:

1. **Parse** — every file parses cleanly.
2. **Lint** — `krudo lint` finds no errors (warnings are kept as notes).
3. **Run** — for new behaviour, the real run fails and the vacuity run passes; for existing behaviour, the real run passes. A boundary with no record is refused.

A refusal leaves the workspace exactly as it was before `krudo generate` ran.

### Approve or decline

When the gate accepts the tests, they are proposed:

```sh
krudo agree b_a1b2c3d4e5f6 tests
# → Brief b_a1b2c3d4e5f6: tests frozen.
# → Next: krudo done
```

To decline and start over:

```sh
krudo answer b_a1b2c3d4e5f6 "The second claim is wrong"
# → Brief b_a1b2c3d4e5f6: tests declined.
```

The decline takes back exactly what krudo placed and returns the brief to the agreed state.

### Issue #3

What issue #3 asked for — adding a domain, feature or requirement from the command line — lives here, as the step that places a declaration in the right file. The user agrees first. The code writes second.

### Through the daemon

`krudo generate` runs through the daemon. Inside a session it returns at once with the state `generating` and continues in the background. The next call brings the result.

## While building

Once the goalposts are frozen (`krudo agree <brief> tests`), the builder works until every claim passes. These three commands help.

### krudo claim next

`krudo claim next` reads existing evidence (no test run) and picks the first claim that is not fully proven, constrained claims first. It emits the full `krudo claim brief` output for that claim so an agent can start work immediately without first running `krudo done` and scanning the output.

```
krudo claim next
```

### krudo claim brief

`krudo claim brief <claim>` shows the goalpost for one claim — the entry point before writing any code.

- Prints the failing boundaries, the `observe` block for each (the goalpost), and a fulfilled claim at the same boundary as a copy-paste model.
- Tells the agent exactly what to do: write the executor `act` for each failing boundary. Do not modify `observe`. Do not touch `src/`.
- Run `krudo claim brief CART-R.my-claim` before opening the claim file; the output scopes the work to one claim at one boundary.

### krudo heal

`krudo heal <brief> <claim> [--boundary <name>]` changes `act` in one failing test, checked against the original observe.

- Use `--boundary api` (or `domain`, `browser`) to target a specific executor by its evidence boundary name. This is more reliable than `--executor` which requires the TypeScript identifier.

- It asks the Healer: what must act do now?
- If the Healer proposes a change, the new act is written, the claim is re-run, and the change is kept only when the original observe still passes unchanged and is not vacuous.
- If the Healer says the promise must change, it creates a change request on the brief. Only the user approves it:
  ```
  krudo agree <brief> change <n>
  ```
  After approval, `krudo generate <brief>` rewrites that one claim through the Author, the gate, and a new freeze.
- A refused change leaves the file exactly as it was.

### krudo review

`krudo review [<brief>]` answers "am I on course?" with the fouls, the guard rails, and the report card.

- Fouls need no model: they come from the kernel's own diff.
- Guard rails need a model: when something has changed, the Referee explains each drift fact in business terms.
  When no model is set, the rails are empty and stderr names `krudo config`.
- The report card shows how the builder worked: claims before code, questions, fouls, approvals, and whether done was reached.

### krudo gaps

`krudo gaps [feature | brief]` asks the Critic which business situations are not claimed yet. It can be called at any time.

- **A feature**, by its name or its code: its claims are judged.
- **A brief**, in any state, by its id: all of its requirements are judged, agreed or not.
- **No argument**: every claim of the product is judged.

Gaps are saved only where they can be used. On a brief whose requirements are all agreed, they become pending proposals, to agree with `krudo agree <brief> proposal <n>`. Everywhere else nothing is saved: the gaps are listed, and `krudo brief "<a gap>"` takes one up. `--built` is accepted and changes nothing yet.

### What krudo reads from the code

Krudo does not take the owner's word for what the product has. Before a role answers, krudo reads the code itself and hands the role a **code map**: every source file in the krudo root, whatever folder it is in and whatever language it is in, with what each file exports, the routes, pages and commands a file declares outright, and the first line of the doc comment above each export. The last line of the map says how many files it leaves out. The Author is not sent it.

That first line of each doc comment is source text, and it is sent to the model provider with the rest of the map.

The map is on by default, up to 30,000 characters. `codeMap: false` in `krudo.config.ts` turns it off; `codeMap: { maxChars: 12000 }` sizes it:

```ts
export default defineConfig({
  runners: [...],
  codeMap: { maxChars: 12000 }
})
```

### Triggers from krudo.config.ts

A project can run agents automatically. Add an `agents` section to `krudo.config.ts`:

```ts
export default defineConfig({
  runners: [...],
  agents: {
    referee: { on: ['commit', 'stop'] },
    critic:  { on: ['schedule'], every: 30 },
  },
})
```

- **save / commit**: the agent runs alongside the free guard checks when a claim file is saved or a commit is made.
- **stop**: the agent runs when `krudo done` is called.
- **schedule**: the daemon runs the agent every N minutes while a brief is open.

Unset: no paid agent runs anywhere. A trigger's advice never changes an exit code; a foul always does.

### Where an agent's answer comes from

By default every agent is answered by the model provider krudo calls directly. A
project can route one agent through a coding agent on this machine instead:

```ts
export default defineConfig({
  runners: [...],
  agents: {
    analyst: {
      runner: 'headless-agent',
      // The command runs through the shell; {promptFile} is the file holding
      // the question. Unset: opencode run "$(cat {promptFile})".
      command: 'claude -p "$(cat {promptFile})"',
    },
  },
})
```

The agent's reply is read back as JSON and treated the same way a model's
answer is: a proposal, checked against the agent's schema and its gate, retried
or refused like any other answer. The kernel still decides.

**Where the model choice lives:** `~/.config/krudo/config.json`, written by
`krudo setup config ai:model` (credentials stay in the OS keychain). Beside
`KRUDO_SKILLS_HOME` and `KRUDO_MEMORY_HOME`, `KRUDO_CONFIG_HOME` names another
folder for it; tests set it to an empty folder so a suite never reads a real
model choice or spends tokens.

### krudo briefs

`krudo briefs` lists the briefs of the project, most recent first, so a restarted session — or a new day — finds the brief that was in flight without digging through `krudo/briefs/`. Each brief shows its id, its state, its opening text, how many of its requirements are agreed, how many gaps are still pending, and the command that resumes it:

- **A brief in `requirements`** with an open question points at `krudo answer`; without one, at `krudo agree <brief> requirements`.
- **A brief in `gap-check`** with pending gaps points at the batch settle command; without pending gaps, at `krudo generate`.
- **A brief in `proposed`** points at `krudo agree <brief> tests`; **frozen**, at `krudo done`.

With `--json`, the same list comes back structured, so an agent can take the `next` of the first brief and go.

### krudo mcp

`krudo mcp` starts the MCP server over stdio for a harness (such as Claude Code)
to call the same verbs the CLI runs.

- **How a harness starts it**: `krudo init` writes a `krudo` entry into the
  config of each agent host the project already uses: `.mcp.json` for Claude
  Code, `opencode.json` for opencode, `.pi/mcp.json` for Pi, `.cursor/mcp.json`
  for Cursor and `.gemini/settings.json` for Gemini CLI. Each host reads its own
  file and starts the server when it opens the project. `npx --no-install krudo
mcp` finds the project's own krudo without a global install.
- **What krudo init wrote**: the entry runs `npx --no-install krudo mcp` and passes
  the project path as the working directory.
- **Only the user agrees**: `krudo_agree` puts the question to the client through
  elicitation (the harness asks the user). A decline or a client that cannot be asked
  answers with the command to type in a terminal. The main agent never agrees for the
  user.
- **generate returns at once**: `krudo_generate` returns the current state immediately.
  A second call brings the result once the Author has finished.
- **Nothing listens on a port**: the server speaks JSON-RPC over stdin/stdout only.
- **The architecture rules**: `krudo_rule_lint` is the first tool named by the
  vocabulary (`krudo_<noun>_<verb>`): `lint` reads only and never calls a model,
  and its annotations and description are derived from the verb, so an agent can
  tell what a call costs from its name.
- **The skills**: `krudo_skill_list`, `krudo_skill_show` and `krudo_skill_lint`
  are the [skill](#krudo-skill) verbs on this door, and the server serves one
  prompt per skill: `prompts/get` with a skill's name returns its body.
- **The briefs**: the whole first hour is in the vocabulary — `krudo_brief_open`,
  `krudo_brief_list`, `krudo_brief_agree`, `krudo_brief_review`,
  `krudo_brief_answer`, `krudo_brief_generate` and `krudo_brief_from_code` —
  beside the older `krudo_brief`, `krudo_briefs`, `krudo_answer` and
  `krudo_generate`, which keep working. `krudo_brief_from_code` carries the
  name the older from-code tool had: the tool is the same, its input is strict
  now and takes an optional `root`.

The server's instructions open with two lines on what krudo is and where to
start (begin with a brief, and wait for the user to agree), then two on the
questions krudo answers, about code and about what was decided before, then the
five rules for builders (Goalposts first; Relay,
never answer; Never edit a claim; Stay on course; Done is evidence) from the same
source as the skills. The [MCP README](../mcp/README.md) quotes the four lines.

```sh
# How a harness starts it (Claude Code reads .mcp.json)
npx --no-install krudo mcp
```

## License

MIT
