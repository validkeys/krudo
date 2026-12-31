# Acceptance pass — issue 17, milestone m2

- Date: 2026-12-30
- Branch: `issue-17` at `69321b6`; merge-base with `main` is `96fe93b`
- Range reviewed: `git diff main...HEAD` (14 files, +303/−48)

## 1. Full local gate: `pnpm check` — GREEN (orchestrator-run)

The authoritative gate ran green in the orchestrator's own `pnpm check` over
/Users/kydavis/Sites/krudo-worktrees/issue-17: typecheck, lint, format check and every
package test pass, including `examples/cart` (50 passed, 1 skipped; local Postgres on
127.0.0.1:5432 and Chromium fine). A worker-run `pnpm check` in the same worktree
agreed earlier, with the per-suite counts below.

| Suite | Result |
| --- | --- |
| packages/core | 6 files, 51 passed |
| packages/agents | 18 files, 222 passed |
| packages/ai | 5 files, 56 passed, 1 skipped (keychain/env-gated by design) |
| packages/mcp | 5 files, 173 passed, 0 failed |
| packages/vitest | 1 file, 6 passed |
| packages/cli | 85 files, 1619 passed, 2 todo |
| examples/cart (app tests) | 2 files, 4 passed |
| examples/cart (krudo vitest) | 1 file, 82 passed |
| examples/cart (krudo playwright) | 50 passed, 1 skipped (auth proven at the API boundary, by design) |

No environmental failures. No pre-existing failures in this run. The one pre-existing
failure set on main (10 mcp tests broken by the f9d3fb5 roster→agents / design→feature
renames at `96fe93b`) was repaired by `69321b6` on this branch before the gate; that
breakage is unrelated to issue 17 and is documented in
`.tmp-docs/drift-incidents/orchestrator-main-repair.md`.

## 2. Acceptance criteria, one by one

| # | Criterion | File / test that satisfies it | Verified how |
| --- | --- | --- | --- |
| 1 | `REVISION_PATTERN` and `throwIfNotRevision` exported from `packages/cli/src/gitrev.ts` only | `packages/cli/src/gitrev.ts:32` (`REVISION_PATTERN`), `:35` (`throwIfNotRevision`) | `git grep` for the export sites returns gitrev.ts only; every consumer imports from `./gitrev.js` (`rulelint.ts:27-29`, `evidencesource.ts:14`, `changegates.ts:19`, `test/git.test.ts:9`); the old name `REVISION` is gone everywhere (`git grep -n '\bREVISION\b' -- packages` → no matches) |
| 2 | Pattern exactly `/^[A-Za-z0-9][-A-Za-z0-9._/^~@{}]*$/`, `-` first in the tail class | `gitrev.ts:32`; identical literal in `drift.ts:9` and `tools.ts:718` | Read the line; the sweep (§3) shows the same literal in all three constants; unit tests in `packages/cli/test/git.test.ts` (`REVISION_PATTERN accepts what git names a revision by`: `HEAD~1`, `HEAD^`, `HEAD@{1}`, `origin/main`, `v1.0.0`…; refuses: `''`, `~1`, `-main`, `main extra`, `main; rm -rf /`) |
| 3 | `throwIfNotRevision` throws `UsageError`, message exactly `not a revision: "<value>"` | `gitrev.ts:35-38`; test `packages/cli/test/git.test.ts` "a revision the pattern refuses throws the one shared UsageError" | Test asserts `instanceof UsageError` and `message === 'not a revision: "main; rm -rf /"'`; green in the CLI suite |
| 4 | `rulelint.ts` and `evidencesource.ts` name `throwIfNotRevision`, no inline revision pattern | `rulelint.ts:890` (`if (parsed.baseline !== undefined) throwIfNotRevision(parsed.baseline)`), `evidencesource.ts:463` (`if (parsed.rev !== undefined) throwIfNotRevision(parsed.rev)`) | The diff deletes evidencesource's local `REVISION` regex and rulelint's inline `!REVISION.test(...)` refusal; the sweep (§3) hits neither file. (`rulelint.ts:740` `rangeOf` and `changegates.ts` call `REVISION_PATTERN.test` — the shared constant, for quiet range parsing/labels, not an inline pattern) |
| 5 | `packages/mcp/src/tools.ts` uses `REVISION_REGEX_STRING` in the revision schema, the range refine and `isChangeTarget`; nothing else in packages/mcp names a revision pattern | `tools.ts:725` (schema `.regex(new RegExp(REVISION_REGEX_STRING))`), `:732` (range refine), `:1934` and `:1936` (`isChangeTarget`, the `branch:` and `<a>..<b>` branches) | Grep over `packages/mcp` for the pattern text returns only the constant (`tools.ts:718`) and the test literal (`test/tools.test.ts:620`); the diff replaces all three previous inline `/^[A-Za-z0-9][A-Za-z0-9._/-]*$/` copies |
| 6 | A test in packages/mcp asserts the exact literal | `packages/mcp/test/tools.test.ts:620` — `expect(REVISION_REGEX_STRING).toBe('^[A-Za-z0-9][-A-Za-z0-9._/^~@{}]*$')` | Ran `pnpm --filter @krudo/mcp test`: 5 files, 173 passed, including this assertion (the drift catch required by m1) |
| 7 | rule lint tests: `--baseline HEAD~1` and `HEAD^` reach git; `HEAD~99` answers `unknown revision`; `main; rm -rf /` answers the shared refusal | `packages/cli/test/rulelint.test.ts:938` (HEAD~1 resolves, exit 1, `from: 'HEAD~1'`), `:947` (HEAD^, `from: 'HEAD^'`), `:954` (HEAD~99 → diagnostics contain `unknown revision "HEAD~99"` and NOT `not a revision`), `:963` (`main; rm -rf /` → exactly `not a revision: "main; rm -rf /"`) | All four ran green in the CLI suite; the HEAD~99 case proves the assertion distinguishes a git error from the pattern refusal, as the spec demands |
| 8 | Every door covered: CLI, daemon, MCP for rule lint; CLI and MCP schema for `--rev` | `packages/cli/test/vocabparity.test.ts:268` "a relative revision --baseline is read by git on every door: HEAD~1 and HEAD^ answer the same" — loops both revisions through the verb, the CLI (`throughCli`), the daemon (socket call) and MCP (`client.callTool`), asserting exit 1, no `not a revision`, and `structuredContent` equal to the verb result on each door. `--rev` CLI: `evidencesource.test.ts:286-302` (HEAD~1, HEAD^ run; `main; rm -rf /` refused). `--rev` MCP schema: `mcp/test/tools.test.ts:943-961` (`toArgs` carries `--rev HEAD~1`; schema accepts HEAD~1/HEAD^, refuses `main; rm -rf /`) | All ran green in the CLI and MCP suites |
| 9 | `gitrev.ts` JSDoc states the guard is syntactic only and semantic git errors propagate unchanged | `gitrev.ts:26-31`: "This is a syntax check only — git refuses any revision that does not exist, and that error propagates unchanged; we never re-validate it." | Read at HEAD; behavior proven by `rulelint.test.ts:954` (git's own `unknown revision` for HEAD~99 surfaces verbatim) |

Also in the diff and consistent with criterion 1: `changegates.ts` follows the
`REVISION` → `REVISION_PATTERN` rename at both of its call sites (`branch:` names and
`<a>..<b>` targets), and `drift.ts` keeps its deliberate standalone copy at the shared
literal (m0 deliverable).

## 3. Leftover sweep

`git grep -n 'A-Za-z0-9._' -- packages` returns exactly four hits — the allowed set, nothing else:

1. `packages/cli/src/gitrev.ts:32` — the shared constant (`REVISION_PATTERN`)
2. `packages/cli/src/drift.ts:9` — the deliberate standalone copy (`BASE_COMMIT`)
3. `packages/mcp/src/tools.ts:718` — the MCP string constant (`REVISION_REGEX_STRING`)
4. `packages/mcp/test/tools.test.ts:620` — the test literal asserting the exact value

## 4. Branch history

`main..HEAD` is conventional commits only — `fix:` and `test:` types:

| Commit | Type | Subject |
| --- | --- | --- |
| `54c0e2a` | fix | one revision pattern and one refusal message in gitrev |
| `6c14cfc` | fix | rule lint takes relative revisions through the shared guard |
| `d213a2e` | fix | evidence verbs refuse with the one shared revision message |
| `5d51b71` | fix | drift keeps its standalone revision copy in step with gitrev |
| `97ee0db` | fix | the mcp door takes relative revisions through the one pattern |
| `9454f5a` | test | a relative revision is read by git on every door of rule lint |
| `69321b6` | test | follow the feature and agents renames through the mcp tests and README |

`69321b6` repairs pre-existing main breakage (see §1); the six before it are the
issue-17 work, each covering its milestone deliverable (m0: gitrev/rulelint/
evidencesource/drift; m1: tools.ts, the mcp sync test, the three-doors parity test).

## 5. Verdict

Every acceptance criterion from the issue is satisfied by named files and named tests;
the gate is green; the sweep is clean; the history is conventional. No fix was needed
during this pass — no source file was touched after `69321b6`.
