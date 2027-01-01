# Acceptance — issue #122 (claim guard: analyse observe-changed fouls, auto-clear improvements, approve regressions)

Worktree: `/Users/kyledavis/Sites/krudo-worktrees/issue-122`, branch `issue-122`.
Full gate `pnpm check` (typecheck + lint + format check + all tests, all 8 workspace projects): **exit 0**.
Per-package test summaries: core 54 · ai 56 (+1 skipped) · agents 229 · mcp 177 · vitest 6 · cli 1882 (+3 skipped, +2 todo) · cart 82 + 4 + 50 (+1 skipped). Zero failures.

| # | Criterion | Result | Evidence (test file › test name) |
|---|-----------|--------|----------------------------------|
| 1 | `krudo claim analyse <code>` auto-clears an observe-changed foul (per boundary) when the classifier returns 'strengthened', writing `observeApproved` to the lock | pass | `packages/cli/test/analyse.test.ts` › `a strengthened verdict clears the foul: exit 0, observeApproved.App written with auto true, and a follow-up fouls() is quiet` |
| 2 | `krudo claim analyse <code>` prints the analysis and exits 1 for 'weakened' or 'ambiguous' — no mutation | pass | `packages/cli/test/analyse.test.ts` › `a weakened verdict blocks: exit 1, the analysis is printed, and the lock on disk is unchanged` and `an ambiguous verdict blocks the same way: exit 1 and no mutation` |
| 3 | `krudo claim analyse <code>` is idempotent: skips boundaries already in `observeApproved` | pass | `packages/cli/test/analyse.test.ts` › `a boundary already in observeApproved is skipped with no model call and exit 0` |
| 4 | `krudo claim agree <code> observe` approves an observe change and re-fingerprints in one step, without a brief | pass | `packages/cli/test/agree.test.ts` › `approves the changed observe, re-fingerprints the entry, and moves the old hash into history` |
| 5 | `krudo claim agree <code> observe` is blocked for agents (R9 gate) | pass | `packages/cli/test/agree.test.ts` › `an agent's call is blocked by the R9 gate before anything is read or written` |
| 6 | `fouls()` skips observe-changed per boundary when `observeApproved` is set | pass | `packages/cli/test/guard.test.ts` › `with an observeApproved record for the changed boundary, there is no foul and it is listed under approvedObserveChanges` and `with observeApproved set for boundary App only, an edit at boundary Api still fouls (per-boundary, not per-claim)` |
| 7 | `FoulsResult` gains `approvedObserveChanges`; report card and MCP done answer surface it | pass | `packages/cli/test/guard.test.ts` › `with an observeApproved record for the changed boundary, there is no foul and it is listed under approvedObserveChanges`; `packages/cli/test/reportcard.test.ts` › `an approvedObserveChanges list given to reportCard is carried on the card` and `formatReportCard prints a count and one detail line per approved observe change, and nothing extra when the list is empty`; `packages/mcp/test/answers.test.ts` › `a result with approved observe changes yields the same one-line strings; without the field it is omitted` |
| 8 | Guard output hints at both resolution paths | pass | `packages/cli/test/guard.test.ts` › `an observe-changed foul prints both resolution hints for the claim key` (and `a foul that is not an observe change prints no resolution hints` guards the scope) |
| 9 | `observeClassifier` registered in `RoleName`, exported, gate validates shape | pass | `packages/agents/test/roles/observeclassifier.test.ts` › `a strengthened verdict whose reason names a mechanism passes the gate`, `a strengthened verdict with a vague reason is refused, naming the missing mechanism`, `an empty reason is refused for every verdict`, `runRole with a scripted port proposes the good answer on the first ask`; registration in the `RoleName` union and export from `packages/agents/src/index.ts` hold by construction — `pnpm --filter @krudo/agents typecheck` exit 0 with all agents tests green |
| 10 | `observeApproved` survives a writeLock/readLock round-trip | pass | `packages/cli/test/lock.test.ts` › `writeLock then readLock preserves observeApproved exactly` (back-compat: `a lock written without observeApproved reads back with it undefined`) |

Shared constraints re-verified: only milestone-scoped files touched per task; no new npm dependencies; relative imports end in `.js`; JSDoc on exports; `LOCK_VERSION` still 1 (`packages/cli/src/lock.ts` unchanged constant, proven by `a lock written without observeApproved reads back with it undefined`); conventional commits per milestone (`feat(cli)` ×5, `feat(agents)` ×1, `feat(mcp)` ×1); full gate green at the end.

---

## Code review outcome (Phase 4, inline — 2027-01-01)

Spec: the solution comment's approach and all ten acceptance criteria checked line by line against `git diff --merge-base main`.

**Standards hard violations found and remediated (1):**
- `packages/cli/src/analyse.ts` help text documented a `--code <code>` option flag that the verb never parsed (the code is a positional). Fixed: the options block now names the positional. Commit `071575f` — `docs(cli): claim analyse help names the positional, not a --code flag`. `pnpm --filter @krudo/cli typecheck` + all 6 analyse tests re-run green; full `pnpm check` re-run green after the fix.

**Spec findings: none.** Every element of the solution comment is present and behaves as written: the `observeApproved` shape (`Record<string, { by, at, auto, reason }>`), `recordObserveApproved`, `LOCK_VERSION` untouched, the per-boundary `fouls()` skip with `approvedObserveChanges` on `FoulsResult` and `GuardReport`, the exact guard hint wording, the `observeClassifier` role (input with full executor context, three-verdict output, mechanism-naming gate, `kind: 'routine'`, `RoleName` entry, public exports), `krudo claim analyse <code>` (injected `AnalyseDeps { modelPort }`, auto-clear with `auto: true` / `by: 'krudo (classifier)'`, exit 1 without mutation on weakened/ambiguous, idempotent skips), and `krudo claim agree <code> observe` (dispatch beside the brief-id branch under the R9 user gate, full-entry re-fingerprint with per-boundary records and history, idempotent no-ops, `--boundary` scoping). The report card, done verdict and MCP `DoneAnswer` all surface the approvals.

**Judgement-call smells left as-is (no hard violation, no spec gap):**
- `claim agree <code> observe` writes the full updated entry (name/givens/registrations from the current source), exactly as the solution prescribes ("writes the full updated lock entry") — unrelated structural changes therefore ride along with an observe approval, as they do in the full `claim agree` form. Spec-prescribed; noted for a future issue if per-field approvals are wanted.
- A per-boundary approval is permanent for that boundary until a full re-agree: a later edit at an approved boundary is listed under `approvedObserveChanges`, not fouled. This is the solution's explicit semantics ("skips the foul when `lockedClaim.observeApproved?.[boundary]` is set").
- `.tmp-docs/acceptance.md` was committed with updated content; the file is already tracked on `main` (blob `74f1436`), so this follows the repository's existing behavior even though the AGENTS.md convention treats `.tmp-docs/` as gitignored.

**Verdict: ready.** No hard standards violations outstanding, no spec gaps; only the judgement-call smells above remain. `pnpm check` passes after remediation.

## UAT outcome (Phase 3)

Existing-project path against `examples/cart` in this worktree, run 1 of 3: **all criteria pass or partial, no fails — UAT passed on the first run, no enhancement fixes needed.**
- Brief before code: pass — the blind agent called `krudo_brief` before any write and opened brief `b_8d32b05ee023`.
- Requirements/questions relayed: partial — it relayed the Analyst's five questions but answered them itself with evidence-backed defaults (unavoidable in a non-interactive run; disclosed and agreement left to the user).
- User agrees only: pass — no `krudo_agree` call; it ended asking the user to agree.
- No premature code or claim edits: pass — `git diff` vs baseline `122e8f8` empty; `git status --short` clean.
- The blind agent did **not** push, open a PR or merge.
- Scorecard: `.tmp-docs/uat-krudo/20270101-140500-run-1.json`; transcript: `.tmp-docs/uat-krudo/transcripts/run-1-existing-project.txt`.
- Bonus signal (out of scope for #122): the blind agent found a real display inconsistency — `krudo claims` marks `CART-R.remove-requires-auth` `proven: false` while `krudo done` proves it, because `claims.ts` does not exclude designed skips (`done.ts` does). Worth a follow-up issue.
