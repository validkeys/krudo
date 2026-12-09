# @krudo/cli

The `krudo` command: the claims a codebase makes, and whether they hold.

```sh
pnpm add -D @krudo/cli
pnpm krudo claims
```

It is a devDependency of the repo it serves, because it loads that repo's own feature files. `krudo` then comes from the repo's `node_modules/.bin`.

## Commands

| Command  | What it does                                                                 |
| -------- | ---------------------------------------------------------------------------- |
| `claims` | Lists every claim: the feature, its givens and its file                      |
| `lint`   | Checks the claims for completeness: outcomes, context, executors, duplicates |
| `run`    | Runs the tests with evidence on, into `krudo/evidence/latest.json`           |
| `done`   | Joins the claims with that evidence: is the work finished, per claim         |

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

A claim is a requirement. Its name is a sentence a business person would say, grouped under a feature, optionally under a domain and system, and its givens say the situation. krudo finds the `*.feature.ts` files and imports them. They are data until registered, so listing claims runs nothing.

## What done means

A claim is done when it passes at every executor that ran it, and none of them is vacuous: a vacuous claim still passes with `act` replaced by a no-op. It is not done when no executor ran it, or when an executor that ran before did not run this time. A clean run redefines what each claim is proven at. A failed run cannot shrink that, because its tests may not all have run.

## License

MIT
