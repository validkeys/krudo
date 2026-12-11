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

| Path                                     | What belongs there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src`                      | The kernel. `hierarchy.ts`, `given.ts`, `meta.ts`, `context.ts`, `plan.ts`, `slug.ts` and `config.ts`; `index.ts` re-exports them and is the public surface                                                                                                                                                                                                                                                                                                                                                                   |
| `packages/ai/src`                        | AI provider configuration and OS keychain credential management. `providers.ts`, `config.ts`, `keychain.ts`; `index.ts` is the public surface                                                                                                                                                                                                                                                                                                                                                                                 |
| `packages/agents/src`                    | The rules, the roles and their gates. `rules.ts`; `index.ts` is the public surface                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `packages/vitest`, `packages/playwright` | One `register` each. Runner-specific wiring stays here; what the tests are belongs in core's `plan`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `packages/cli/src`                       | One file per command: `claims`, `codes`, `scaffold`, `config`, `lint`, `run`, `done`, `init`, `guard`, `up`, `agree`. They share `workspace`, `evidence`, `verb` and `command`. The claim source reader lives in `source.ts`, the agreed state in `lock.ts`, the testing-layer scanner in `scan.ts`. The daemon and its sessions live in `daemon-protocol.ts`, `session.ts`, `daemon.ts` and `up.ts`. Repository identity and memory routing live in `repoid.ts` and `memory.ts`. Results go to stdout, diagnostics to stderr |
| `examples/cart/src`                      | The example application. It must not depend on krudo                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `examples/cart/krudo`                    | Claims (one file per requirement), executors, `env.ts`, and `index.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `examples/cart/krudo.config.ts`          | Binds executors to runners                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Conventions

- JSDoc on every export. Inline comments explain why, not what.
- The smallest change that solves the problem, touching only what the request needs.
- Conventional commits: `feat:`, `fix:`, `test:`, `refactor:`, `chore:`, `docs:`.
- Relative imports end in `.js`.
