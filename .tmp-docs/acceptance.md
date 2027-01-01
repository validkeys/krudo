# m2-001 Acceptance walk — krudo generate progress checklist

Date: 2027-01-01 · Branch: `issue-116` · HEAD at walk start: `b92c7d6`
Every criterion below was verified against the worktree at that commit, plus one
formatting fix (see criterion 8) committed during the walk.

## 1. Non-TTY parity — ✓

- `pnpm --filter @krudo/cli exec vitest run test/generate.test.ts test/progress.test.ts`
  → **65/65 passed** (47 generate + 18 progress), stderr is not a TTY under vitest,
  so every run took the plain port.
- `git diff --stat 621c8dc -- packages/cli/test/generate.test.ts` (merge-base with
  `main`) → `401 insertions(+), 2 deletions(-)`. The only two deleted lines are the
  import lines that gained names (`existsSync`/`readFileSync` from `node:fs`; the
  lock/sidecar helpers from `../src/generate.js`). No test body was added to,
  removed from, or rewritten in the pre-existing suite; all additions are new
  `describe` blocks and their fixtures.

## 2. `--json` shape: unchanged `next` strings — ✓

- The exact literal `` Run \`krudo brief generate ${briefId}\` again to get the result. ``
  still stands in all three result fields: `generate.ts:212` (alreadyGenerating),
  `:1416` (in-flight poll safety net), `:1459` (async start).
- `generate.test.ts` asserts the exact string on both the busy call
  (`already generating`) and the poll call (`still generating`) of the in-flight
  async scenario — see `krudo generate — progress port > while async work is in
  flight…` (assertions at generate.test.ts:1662 and :1679).

## 3. TTY guards — ✓

`packages/cli/test/progress.test.ts` (m0-003 suite), all green:

- non-TTY stderr → `startChecklist` returns the plain port; `log(msg)` writes
  `err(quiet(msg))` to stderr, other methods are safe no-ops (line 220).
- `KRUDO_PLAIN_PROGRESS=1` on a stubbed-TTY stderr → plain port (line 241).
- `TERM=dumb` on a stubbed-TTY stderr → plain port (line 251).
- Singleton guard with `vi.mock('ink')`: the second live view is refused until
  `resetChecklistForTesting()` (line 261) — Ink never really mounts in tests.

## 4. Resume seeding — ✓

- Reducer test: `initialRows('gap-check')` seeds
  `[{ name: 'Gap check — Critic', status: 'skipped', detail: 'settled earlier' },
  { name: 'Settle gaps — Gatekeeper', status: 'skipped', detail: 'settled earlier' }]`;
  `initialRows()` seeds nothing (progress.test.ts line 27).
- Code reading: `generate.ts:1470` — the blocking path calls
  `startChecklist(briefId, brief.state === 'gap-check' ? 'gap-check' : undefined)`,
  so the skipped rows seed exactly when the entry state is `gap-check`. The
  state machine reaches the blocking `runLocked` with `gap-check` both on direct
  entry and after the async-branch poll settles (generate.ts:1424-1436).

## 5. Async dispatch uses noopPort — ✓

- Code reading: the async dispatch branch passes `noopPort` into the detached
  work — `generate.ts:1433`: `runWork(briefId, pkg, workspace, deps, noopPort)`;
  `runWork` forwards it to `runLocked`. The TTY port cannot be captured into the
  detached promise: `startChecklist` is called only at `generate.ts:1470`, on the
  blocking path, after the async branch has already returned.
- Test: the m1-001 async scenario runs a full in-flight generate with the plain
  port and asserts the busy/poll stage reporting — no Ink, no TTY involved.

## 6. Sidecar lifecycle — ✓

Unit tests (m0-001 + m1-001 suites), all green:

- written on stage start and read back (`writeStageSidecar` then
  `readStageSidecar` returns the stage);
- invalid without the lock: sidecar present + lock absent → `readStageSidecar`
  returns undefined;
- `releaseBriefLock` removes lock and sidecar together; a completed run leaves
  neither on disk;
- stale takeover removes the leftover sidecar;
- `alreadyGenerating` prints the stage with em-dashes normalised
  ('already generating — Author batch 2 of 4' from a sidecar of
  'Author — batch 2 of 4'), and the in-flight poll prints
  'still generating — <stage>' the same way.

Live proof from the manual smoke (criterion 9): a daemon-held run wrote
`{"stage":"Gap check — Critic"}` beside its lock; a second CLI call printed
`already generating — Gap check Critic (started …)`; after the holder was
killed, the next run took the lock over, printed
`krudo: brief b_smoke0000001 was interrupted in the generating state; restarting`,
and finished with lock and sidecar removed.

## 7. Interrupted run stays recoverable — ✓

- Pre-existing tests pass unmodified:
  'a run interrupted during the Author phase is recovered into the Author phase,
  not the gap check' and 'Should have restarted and have a diagnostic about it'
  (`stderr` contains 'interrupted') — both green in the 47-test suite.
- Live proof: see the takeover run quoted under criterion 6 — the interrupted
  brief restarted instead of re-running the gap check.

## 8. Full gate: `pnpm check` — ✓ (after one fix)

- First run: typecheck ✓ (all packages), oxlint ✓ — but `prettier --check`
  flagged 4 files (`packages/cli/src/generate.ts`, `packages/cli/src/ui.tsx`,
  `packages/cli/test/generate.test.ts`, `packages/cli/test/progress.test.ts`).
- Fix: `pnpm exec prettier --write` on those 4 files (the owning files of the
  milestone work; no other file touched). Committed as a `fix:`.
- Re-run `pnpm check`: **green** — typecheck across core/ai/agents/vitest/
  playwright/mcp/cli and examples/cart, `oxlint --deny-warnings` clean,
  `prettier --check` clean, every package's unit tests pass, and
  examples/cart: 50 browser tests passed, 1 skipped.
- Post-format sanity: generate + progress suites re-run → 65/65.

## 9. Manual smoke (plain path) — ✓

Scratch package in a temp dir (`package.json`, `krudo/index.ts`, one agreed
brief `b_smoke0000001`), CLI run as
`node packages/cli/bin/krudo.mjs brief generate b_smoke0000001` from the scratch
dir. Three observations:

1. **Stage-aware busy call, real processes.** With the shell default (the CLI
   hands the run to a `krudo daemon up --session <dir>` process), the daemon took
   the lock and wrote the sidecar (`{"stage":"Gap check — Critic"}`). A second
   CLI call printed on stdout:
   `Brief b_smoke0000001 is already generating — Gap check Critic (started 2027-01-01T07:08:17.226Z). Run \`krudo brief generate b_smoke0000001\` again to get the result.`
   — the feature working end-to-end across two real processes.
2. **Plain path with a model present** (`KRUDO_DAEMON=off KRUDO_PLAIN_PROGRESS=1`):
   after killing the daemon (stale takeover: 'interrupted in the generating
   state; restarting' on stderr), the run walked the plain channel —
   `krudo: preparing context…`, `krudo: gap check…`, `krudo: reviewing gaps…`,
   `krudo: settling 4 gaps…` on stderr, the full gap-check result text on
   stdout, exit 0, and no Ink rendering anywhere. Lock and sidecar were removed
   by the finished run.
3. **No-model fail-fast** (`KRUDO_CONFIG_HOME` pointed at an empty dir, so no
   model is configured): **exit 1 in ~1s**. stdout empty; stderr:

   ```
   krudo: preparing context…
   krudo: gap check…
   krudo: the Critic refused (1 attempt):
     - No model configured. Run: krudo setup config ai:model <provider/model-id>
   ```

   and the lock + sidecar were cleaned up. This is the criterion's expected
   fail-fast, via the Critic-refusal path in `runLocked`.

## 10. Fixes committed — ✓

- `fix: format the progress work with prettier` — the only red found by the
  walk (criterion 8's first `pnpm check`); re-verified green afterwards.
- This file is committed with `git add -f` even though `.tmp-docs/` is
  gitignored, per the task instruction.

## Verdict

**Every criterion ✓. `pnpm check` green on the whole monorepo.** No criterion
failed in code; the only fix the walk produced was formatting.
