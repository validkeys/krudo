# Acceptance — issue #121, milestone m3

- Branch: `issue-121` (worktree `/Users/kyledavis/Sites/krudo-worktrees/issue-121`)
- Date: 2027-01-01
- Spec source: GitHub issue 121 body + triage solution comment (2026-12-30), criteria as listed in `.tmp-docs/milestone-m3.tasks.yaml`
- Verdict: **all 9 criteria pass — no fixes needed, no source files touched in m3**

## The gate

`pnpm check` = `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test`.

- `pnpm typecheck` — `tsc --noEmit` across all 8 workspace projects, all Done, exit 0.
- `pnpm lint` — `oxlint --deny-warnings .`, no violations, exit 0.
- `pnpm format:check` — "All matched files use Prettier code style!", exit 0. No reformatting was needed, so no `chore: format` commit was made.
- `pnpm test` (full run in this worktree):
  - `packages/cli`: 89 test files passed | 1 skipped; 1862 tests passed | 3 skipped | 2 todo (135.9s)
  - `packages/mcp`, `packages/core`, `packages/agents`, `packages/vitest`, `packages/playwright`: all green
  - `examples/cart`: 4 unit tests + 82 claim tests (vitest) + 50 Playwright tests passed (1 skip), 134 evidence records written

Exit 0, zero lint/format violations, all tests green.

## Milestone commits under review

| Commit | Milestone | Subject |
| --- | --- | --- |
| `fee1df7` | m0 | fix(cli): add amend and testsAmended fields to the brief store |
| `a9673c6` | m1 | fix(cli): re-agree tests on a frozen brief with --amend --reason |
| `6920718` | m1 | fix(cli): report all missing placed files together and point frozen refusals at --amend |
| `be6441a` | m2 | docs(cli): show --amend --reason on the brief agree tests usage lines |
| `369032f` | m2 | feat(mcp): expose --amend and --reason on the brief agree tools |

## Criteria checklist

### [x] 1. `krudo brief agree <id> tests --amend --reason "<why>"` succeeds when brief is frozen

- Code: `packages/cli/src/agree.ts` — `runBriefTests` parses `--amend`/`--reason` (agree.ts:504–518); the frozen-state gate passes a frozen brief (agree.ts:582–591); lock entries written via `agreeEntries` (agree.ts:674–675); brief saved frozen (agree.ts:686).
- Test: `packages/cli/test/agree.test.ts:1054` — "agreeing tests with --amend --reason on a frozen brief exits 0, keeps the brief frozen, marks testsAmended, and records the re-agreement" (exit 0 asserted at agree.test.ts:1077).
- Commit: `a9673c6`.

### [x] 2. Re-running it re-fingerprints all claims in `brief.applied` and updates lock entries, with the old hash pushed to history

- Code: every applied path is re-read and re-fingerprinted (agree.ts:598–670: `appliedPaths` from `brief.applied` at agree.ts:598, fingerprint per claim at agree.ts:660); entries handed to `agree()` (agree.ts:675), which moves a changed hash's old value into history (packages/cli/src/lock.ts:393–402, `history: [...current.history, { hash: current.hash, agreed: current.agreed }]`).
- Test: `packages/cli/test/agree.test.ts:1054` — the claim file is edited after the freeze (agree.test.ts:1066–1068), then the re-agree asserts `entryAfter.hash` equals the recomputed fingerprint (agree.test.ts:1106), `entryAfter.history` has length 1 (agree.test.ts:1107) carrying the old hash (agree.test.ts:1108) and the original agreed record (agree.test.ts:1109).
- Commit: `a9673c6` (with history semantics from `lock.ts` already in place).

### [x] 3. Brief stays frozen after `--amend`; `brief.testsAmended` is true; the new BriefAgreement carries `amend: true`

- Code: the re-agreed brief is written with `state: 'frozen'`, `testsAmended: true` when amending, and the agreement extended with `amend: true` (agree.ts:679–685).
- Types: `BriefAgreement.amend?: true | undefined` (packages/cli/src/briefstore.ts:182) and `Brief.testsAmended?: boolean | undefined` (packages/cli/src/briefstore.ts:300), documented at `fee1df7`.
- Test: `packages/cli/test/agree.test.ts:1054` asserts `state === 'frozen'` (agree.test.ts:1081), `testsAmended === true` (agree.test.ts:1082), last agreement `type === 'tests'` with `amend === true` (agree.test.ts:1085–1086).

### [x] 4. `krudo brief agree <id> tests --amend` without `--reason` exits 2 with a clear diagnostic

- Code: agree.ts:520–529 — exit 2, diagnostic `krudo: --reason is required with --amend`.
- Test: `packages/cli/test/agree.test.ts:1112` — "`--amend` without `--reason` exits 2 naming --reason is required with --amend" (exit 2 and message asserted at agree.test.ts:1117–1119).

### [x] 5. All missing paths in `brief.applied` are reported together in one diagnostic

- Code: agree.ts:603–618 — every applied path is probed up front, the failures collected in one `missing` list, and one diagnostic (`krudo: placed files missing:` naming each path) is returned before anything is written ("Nothing is written while any applied file is missing", agree.ts:601–602).
- Test: `packages/cli/test/agree.test.ts:1145` — "missing applied files are all reported together in one diagnostic": two applied files removed, both named in the single output (agree.test.ts:1156–1161).
- Commit: `6920718`.

### [x] 6. The frozen-brief refusal error message mentions the `--amend --reason` escape hatch

- Code: agree.ts:575 — the state refusal names the command: `run: krudo brief agree ${briefId} tests --amend --reason '<why>'`.
- Test: `packages/cli/test/agree.test.ts:1134` — "a frozen brief refused without --amend names the --amend --reason escape hatch" (asserts both `--amend` and `--reason` appear, agree.test.ts:1141–1142).
- Commit: `6920718`.

### [x] 7. `packages/cli/src/index.ts` help text updated

- Code: both help blocks list the flag — `krudo brief agree <id>      agree requirements, proposals, or tests (--amend re-freezes)` at packages/cli/src/index.ts:396 and index.ts:495.
- The usage forms inside the verb also show the flags: `krudo brief agree <brief> tests [--amend --reason "<why>"]` (packages/cli/src/agree.ts:214, agree.ts:252).
- Commit: `be6441a` (diff touches index.ts:396 and index.ts:495 plus the agree.ts forms).

### [x] 8. MCP schema updated for the agree tests verb

- Code: `packages/mcp/src/tools.ts` — the shared `agreeInput` schema carries `reason` ("why the tests are re-agreed (tests with amend)", tools.ts:277–281) and `amend` ("Re-agree the tests of an already frozen brief. Requires reason. Only with what: \"tests\".", tools.ts:282–285), with a refinement binding them: amend is tests-only and requires reason (tools.ts:246–259). Both tools pass the flags to the CLI: `krudo_agree` `toArgs` (tools.ts:394, pass-through at tools.ts:419–421) and `krudo_brief_agree` `toArgs` (tools.ts:2411, pass-through at tools.ts:2431–2432).
- Tests: `packages/mcp/test/tools.test.ts:106` — "krudo_agree and krudo_brief_agree take amend with reason for tests, and refuse amend without it" (schema accepts `amend` + `reason` for `what: 'tests'`, refuses `amend` without `reason`, refuses `reason` on a plain freeze); `packages/mcp/test/tools.test.ts:145` — "krudo_agree and krudo_brief_agree pass --amend and --reason through for the tests form".
- Commit: `369032f`.

### [x] 9. Tests in `packages/cli/test/agree.test.ts` cover the three paths (happy amend, missing reason, missing files)

- Happy amend: `packages/cli/test/agree.test.ts:1054` — exit 0, frozen, `testsAmended`, `amend: true`, lock hash + history.
- Missing reason: `packages/cli/test/agree.test.ts:1112` — exit 2, `--reason is required with --amend`.
- Missing files: `packages/cli/test/agree.test.ts:1145` — exit 1, both missing files named in one diagnostic.
- Additional coverage of the amend path in the same suite: `--amend` on a non-frozen brief exits 1 naming the state (agree.test.ts:1122), frozen refusal without `--amend` names the escape hatch (agree.test.ts:1134), other-state refusal (agree.test.ts:1164).

## m3 disposition

- No criterion failed, so per the drift policy no fix commits were made and no source file was touched in m3.
- `.tmp-docs/acceptance.md` (this file) is the only file written; it is tracked in the repository (precedent: the issue-113 record of the same name), so the record was committed as `cb07a99`.

## Code review (inline, standards + spec) — outcome

Reviewed 2027-01-01 as `git diff --merge-base main` (7 files, +348/−162) against the issue body, the triage
solution comment, and the repo conventions in `AGENTS.md`/`CONTRIBUTING.md`.

**Standards — hard violations: none.**
- Package boundaries respected: only `packages/cli` and `packages/mcp` touched; `packages/mcp` holds schema
  and `toArgs` mapping only, the behavior lives in the CLI verb.
- Every relative import ends in `.js`; the new `BriefAgreement.amend` and `Brief.testsAmended` fields carry
  full-sentence JSDoc; inline comments explain why (the reason-required gate, the escape hatch, the history
  chain at the `agreeEntries` call site).
- Commits are conventional (`fix:`, `docs:`, `feat:`); the diff is minimal and nothing unrelated was touched.

**Spec (issue body + solution comment) — findings: none.** All nine acceptance criteria are met: the
`--amend --reason` flags with the exit-2 diagnostic, the frozen-only gate, the batched missing-path
diagnostic that writes nothing, the lock-history chain (proven, via the existing `agree()` machinery),
state stays `frozen` with `testsAmended` and `amend: true` on the record, the escape hatch in the refusal,
both help lines, the MCP schema on both agree tools, and the three required test paths.

**Judgement-call smells (noted, not remediated — none rise to a violation):**
1. The shared schema refine reports every refusal on path `['pass']` even when the misuse is reason or
   amend; the refine message now states all three rules, so the text carries what the path does not.
2. A placed file that exists is read twice (the missing-path walk, then the fingerprint loop); the walk's
   shape is what the plan prescribed, and the cost is one extra read per file on a command the user runs
   by hand.
3. The `tests` form now rejects unknown flags (`parseArgs` throws into `UsageError`) where the old code
   silently ignored everything after `tests`; strictness here matches the verb's other forms.
