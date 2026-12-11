# @krudo/cli

The `krudo` command: the claims a codebase makes, and whether they hold.

```sh
pnpm add -D @krudo/cli
```

It is a devDependency of the repo it serves, because it loads that repo's own feature files. `krudo` then comes from the repo's `node_modules/.bin`.

## Getting started

Run `krudo scaffold` once from inside a fresh package to generate the krudo folder structure:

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

| Command    | What it does                                                                 |
| ---------- | ---------------------------------------------------------------------------- |
| `claims`   | Lists every claim: the feature, its givens and its file                      |
| `codes`    | Assigns frozen codes to requirements and features that have none             |
| `scaffold` | Generates the krudo folder structure for a fresh package                     |
| `config`   | Manages krudo configuration and AI provider credentials (keychain + models)  |
| `lint`     | Checks the claims for completeness: outcomes, context, executors, duplicates |
| `run`      | Runs the tests with evidence on, into `krudo/evidence/latest.json`           |
| `done`     | Joins the claims with that evidence: is the work finished, per claim         |
| `init`     | Installs the skills, scaffolds project rules and writes agent hooks          |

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
- Exit codes: 0 when all is well, 1 when something needs attention, 2 for a usage error.
- Results go to stdout and diagnostics to stderr, so stdout stays parseable.

## Where it runs

`krudo` starts from the current directory and walks up to the workspace root: a `pnpm-workspace.yaml`, or a `package.json` with `workspaces`. From inside a package it works on that package; anywhere else, on every package. `--root <dir>` names the root, and a package name or path narrows the scope: `krudo done examples/cart`.

## What a claim is

A claim is a requirement. Its name is a sentence a business person would say, grouped under a feature,
optionally under a domain and system, and its givens say the situation.

krudo finds claim files by scanning the workspace: every `*.feature.ts` file and every other `.ts` file
that imports a node constructor — `system`, `domain`, `feature`, or `requirement` — from `@krudo/core`.
Listing claims imports those files. They are data until registered, so listing claims loads the executors
those files import but runs nothing.

## krudo run

`krudo run` requires a config in each package it runs. krudo looks for it in this order:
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

Runner shims are written to `.krudo/` inside the package directory and deleted after the run. An
interrupted run (`Ctrl-C`) cleans them up too. A package runs one `krudo run` at a time: a second one
exits with 1 and names the package. The lock is `.krudo/run.lock` in the package. When "another krudo
run is active" appears and no `krudo run` is running, delete the lock file.

Exit codes: 0 when the tests passed and evidence was recorded, 1 when a test failed, no evidence was
recorded, or another `krudo run` is active in the package, 2 for a usage error or a selection nothing
can run.

## What done means

A claim is done when it passes at every executor that ran it, and none of them is vacuous: a vacuous claim still passes with `act` replaced by a no-op. It is not done when no executor ran it, or when an executor that ran before did not run this time. A clean run redefines what each claim is proven at. A failed run cannot shrink that, because its tests may not all have run.

## krudo init

`krudo init` installs the skills and scaffolds the project rules, relative to the current directory. Run it once after `krudo scaffold`:

```sh
pnpm krudo init
````

It writes four kinds of file:

- **Skills** — `.agents/skills/<name>/SKILL.md`: one per skill krudo ships (today: `krudo-done`). Owned by krudo and updated when the text changes.
- **Project rules** — `krudo/AGENTS.md` in each package that has a `krudo/` folder or a `krudo.config.ts`. Written once; the project fills in its own content. Never overwritten.
- **Pointer** — Root `AGENTS.md`, with a managed block that lists every `krudo/AGENTS.md` and says to read it before writing tests.
- **Hooks** (with `--hooks`) — `.claude/settings.json`: the Claude Code stop hook. It runs `krudo done` and blocks Claude from stopping when the work is not done.

Running `krudo init` again is safe. Skills are updated only when their text changes. Project rules are never overwritten. The pointer block is replaced in place.

**Hook shape:** the `.claude/settings.json` stop hook was verified against third-party configurations and search results because the official reference at `code.claude.com/docs/en/hooks` and `docs.anthropic.com/en/docs/claude-code/hooks` returned 403 during development. The shape (`{ hooks: { Stop: [{ hooks: [{ type, command }] }] } }`) matches the documented JSON schema found in multiple third-party references.

## License

MIT

```

```
