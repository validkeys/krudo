# Contributing

## Setup

```sh
pnpm install
pnpm check
```

`pnpm check` typechecks, lints, checks formatting and runs every test. Node 26
(see `.nvmrc`) and pnpm 9 are expected. The example needs Postgres and Chromium;
see [its setup](examples/cart/README.md#setup).

## Layout

| Path                                     | What belongs there                                                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src`                      | The kernel. `hierarchy.ts`, `given.ts`, `meta.ts`, `context.ts`, `plan.ts` and `slug.ts`; `index.ts` re-exports them and is the public surface       |
| `packages/vitest`, `packages/playwright` | One `register` each. Runner-specific wiring stays here; what the tests are belongs in core's `plan`                                                  |
| `packages/cli/src`                       | One file per command: `claims`, `lint`, `run`, `done`. They share `workspace`, `evidence` and `command`. Results go to stdout, diagnostics to stderr |
| `examples/cart/src`                      | The example application. It must not depend on krudo                                                                                                 |
| `examples/cart/testing`                  | Executors, factories and layer graphs                                                                                                                |
| `examples/cart/features`                 | Claims and their registrations                                                                                                                       |

## Conventions

- JSDoc on every export. Inline comments explain why, not what.
- The smallest change that solves the problem, touching only what the request needs.
- Conventional commits: `feat:`, `fix:`, `test:`, `refactor:`, `chore:`, `docs:`.
- Relative imports end in `.js`.
