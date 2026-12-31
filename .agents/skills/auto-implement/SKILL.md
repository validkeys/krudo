---
name: auto-implement
description: 'Sweeps the solutioned, unassigned GitHub issues in validkeys/krudo with a fleet of Herdr panes. You are the orchestrator: list every open issue carrying solutioned but no assignee, open opencode --auto workers in Herdr panes, and drive each worker through the ticket-implement skill followed by the orchestrate-with-herdr skill on one issue at a time — resetting the worker''s opencode session after every issue so each implementation starts fresh, and handing the freed worker the next unclaimed issue until the list is exhausted. Three workers run concurrently when you pass no number; a number sets the fleet size. Use when asked to auto-implement, implement everything, clear the implementation backlog, or run fleet implementation.'
author: Kyle Davis
version: 1.1.0
---

# auto-implement

An implementation fleet. You are **PRIMARY**, the orchestrator. You never touch GitHub's write surface yourself: you list the work, open **WORKERs** — `opencode --auto` agents in dedicated Herdr panes — hand each one issue at a time, verify each ticket's outcome, reset the worker's opencode session, and deal the next unclaimed ticket to the freed worker. The sweep ends when the worklist is empty.

Every ticket is handled in a fresh session: no context bleeds from one issue into the next. The assignment ledger is the record of who holds what, so no ticket is ever given to two workers.

Each worker runs two skills back-to-back: **ticket-implement** (scaffolds the worktree and plan) then **orchestrate-with-herdr** (drives the implementation milestone by milestone), all in a single uninterrupted session.

All artifacts (worklist, ledger, prompts) live in `.tmp-docs/auto-implement/` of the repository. Nothing is written anywhere else.

---

## Step 0 — Guards

This skill drives workers through Herdr. If you are not running inside Herdr, stop and say so; do not fall back to running implementations inline.

```bash
test "${HERDR_ENV:-}" = 1 || { echo "ERROR: auto-implement must run inside Herdr (HERDR_ENV=1)"; exit 1; }
```

The workers run the ticket-implement skill, which must run in the `validkeys/krudo` repository. Verify once, upfront:

```bash
test "$(gh repo view --json nameWithOwner --jq .nameWithOwner)" = "validkeys/krudo" \
  || { echo "ERROR: auto-implement must run in the validkeys/krudo repository"; exit 1; }
```

---

## Step 1 — Resolve the root and the fleet size

```bash
KRUDO_ROOT="$(git -C "$(pwd)" rev-parse --show-toplevel)"
RUN_BASE="$KRUDO_ROOT/.tmp-docs/auto-implement/run-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN_BASE"
JOBS="${1:-3}"
```

`JOBS` is the fleet size. It must be a whole number from 1 to 8; anything else (including words) is an error — report and stop, do not guess. The number is **how many workers run concurrently**, never an issue number.

---

## Step 2 — List the solutioned, unassigned issues

An issue is ready to implement when it is open, carries `solutioned`, and has no assignee. Raise `--limit` above 200 when the count hits the cap.

```bash
WORKLIST="$RUN_BASE/worklist.tsv"
LEDGER="$RUN_BASE/ledger.tsv"
touch "$LEDGER"

gh issue list --state open --limit 200 --json number,title,labels,assignees \
  --jq '.[] | select(
    (.labels | map(.name) | any(. == "solutioned")) and
    (.assignees | length == 0)
  ) | [.number, .title] | @tsv' \
  | sort -n > "$WORKLIST"

echo "ready to implement: $(wc -l < "$WORKLIST" | tr -d ' ')"
```

If the worklist is empty, print "nothing ready to implement" and stop. Do not open panes.

---

## Step 3 — Open the fleet

Open one worker per ticket, up to `min(JOBS, worklist length)`. Never more panes than tickets.

Worker names are `impl-1`, `impl-2`, … — they must be unique among live agents (`herdr agent list`); if one is taken, append `-a`, `-b`, … Follow the Herdr geometry rule: split a wide pane right, a narrow or tall pane down; avoid repeated same-direction splits that create unusable columns. Keep the user's focus in the calling pane:

Before the first start, pin the model. The opencode TUI takes no `--model` flag — only `opencode run` does, and passing `--model` to the TUI fails with "Unrecognized flag". The model comes from configuration: project `opencode.json` overrides the user's global default. If `$KRUDO_ROOT/opencode.json` does not already name a model, write one:

```json
{ "$schema": "https://opencode.ai/config.json", "model": "zai/glm-5.3-flash" }
```

The config service can lag a freshly written file; a worker started too early boots on the stale global default. After every start, read the pane and confirm the TUI footer names the intended model; if it shows anything else, exit the agent and start it again before handing out tickets.

```bash
PANE="$(herdr pane split --current --direction right --cwd "$KRUDO_ROOT" --no-focus | jq -r '.result.pane.pane_id')"
AGENT="impl-1"
herdr agent start "$AGENT" --kind opencode --pane "$PANE" --timeout 60000 -- --auto
herdr pane read "$PANE" --source recent-unwrapped --lines 25  # footer must name the pinned model
```

`agent start` returns only when the agent is detected and ready for input. Record `PANE` and `AGENT` per worker. A worker sits idle until you hand it a ticket (Step 4).

---

## Step 4 — Hand out tickets

### 4a. The ledger

The ledger is append-only, one row per event, tab-separated: `number`, `status`, `worker`, `note`. A number with any row is **claimed** — no worker may receive it again this run, even if its latest status is `failed`.

```bash
ledger() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >> "$LEDGER"; }
```

Statuses: `in-flight`, `implemented`, `retry`, `skipped`, `failed`.

### 4b. The next unclaimed ticket

The first worklist number with no ledger row yet:

```bash
NEXT=$(awk -F'\t' 'NR==FNR{seen[$1]=1; next} !($1 in seen){print $1; exit}' "$LEDGER" "$WORKLIST")
```

### 4c. The handout

Write the brief, then send it. One issue per worker at a time — never batch. The prompt instructs the worker to run **ticket-implement** first (which scaffolds the worktree and plan), then immediately run **orchestrate-with-herdr** to drive the implementation.

```bash
PROMPT_FILE="$RUN_BASE/prompt-$NEXT.md"
cat > "$PROMPT_FILE" << ENDOFPROMPT
Implement GitHub issue $NEXT in this repository. Your issue number is $NEXT. Do not pick another.

Work fully autonomously. Never ask the user a question; never stop to wait for input.

## Phase 1: Scaffold

Run the ticket-implement skill on issue $NEXT. Follow every step exactly:
- Self-assign the issue.
- Read the solution comment and verify the solution is still valid.
- Create the worktree at the standard location (../krudo-worktrees/issue-$NEXT).
- Copy the repository-root opencode.json into the worktree root (the worktree sits outside the repo, so config discovery will not find it; the copy pins the model for every opencode session started inside).
- Build the full implementation plan in the worktree's .tmp-docs/ directory.
- Review the plan with the implementation-plan-review skill and fix any high-priority issues.
- Do NOT emit the continuation prompt step — proceed directly to Phase 2 instead.

## Phase 2: Implement

Once the worktree and plan are in place, immediately run the orchestrate-with-herdr skill:
- Change into the worktree: cd ../krudo-worktrees/issue-$NEXT
- Read the milestones.yaml and all milestone task files from .tmp-docs/.
- Drive every milestone sequentially using Herdr worker panes inside the worktree.
- Every pane you open must start opencode with: --auto
  (the model comes from the opencode.json copied into the worktree; never pass --model to the opencode TUI — it is not a supported flag)
- Run pnpm check in the worktree after all milestones complete and confirm it passes.

## Phase 3: UAT

Once all milestones are complete, run the uat-krudo skill against the worktree on the existing-project path:
- The UAT working directory is the worktree: ../krudo-worktrees/issue-$NEXT
- Run up to 3 iterations as the skill describes. Apply any fixes the skill proposes.
- After every fix, run pnpm check in the worktree to confirm it still passes.
- If UAT fails all 3 iterations and the remaining failures are not auto-fixable, record the failing criteria, continue to Phase 4 anyway, and note the UAT result in the done signal.

## Phase 4: Code review

Run the code-review skill, using main as the fixed point and the GitHub issue as the spec source:
- git diff --merge-base main (run from inside the worktree)
- The spec is issue #$NEXT — fetch it with: gh issue view $NEXT --json title,body,comments
- Remediate every Standards hard violation and every Spec finding before proceeding.
- After remediating, re-run pnpm check to confirm it still passes.
- If only judgement-call smells remain (no hard violations, no spec gaps), proceed.

## Phase 5: Merge

After a passing pnpm check, UAT, and code review:
- Push the branch: git push -u origin issue-$NEXT
- Open a pull request and merge it immediately:
  gh pr create --title "<issue title>" --body "Closes #$NEXT" --head issue-$NEXT --base main
  gh pr merge --squash --auto issue-$NEXT
- Confirm the issue closed automatically (GitHub closes it when the PR merges via "Closes #N"):
  gh issue view $NEXT --json state --jq .state
- If the issue is still open, close it explicitly:
  gh issue close $NEXT --comment "Implemented and merged via PR."

## Done signal

End your turn with one line, exactly:
IMPLEMENT-DONE $NEXT <implemented|failed> <one-line summary including PR number and UAT/review outcome>
ENDOFPROMPT

ledger "$NEXT" in-flight "$AGENT" "handed out $(date -u +%FT%TZ)"
herdr agent prompt "$AGENT" "$(cat "$PROMPT_FILE")" --wait --timeout 7200000
```

The timeout is 2 hours — scaffolding plus multi-milestone implementation takes time.

**A timeout does not mean the prompt was lost — never resend it.** The prompt was delivered; keep waiting (Step 5).

---

## Step 5 — Watch, verify, reset, deal again

This is the orchestration loop. Run it until every worklist number has a ledger row.

### 5a. Wait on the workers

Cycle over the workers holding an `in-flight` ticket:

```bash
STATE="$(herdr agent get "$AGENT" | jq -r '.result.agent.agent_status')"
```

- `idle` or `done` — the worker settled. Verify (5b).
- `blocked` — the worker hit an approval or question dialog. Read the pane, show it to the user, and do not answer it yourself. Mark the ticket `failed` (reason: blocked, needs user input) and retire that pane: it gets no further work this run.
- `working` or `unknown` — `herdr agent wait "$AGENT" --timeout 7200000` and check again.

Give each ticket up to 2 hours total. Past that, read the pane tail and check GitHub once more; if neither shows an outcome, ledger the ticket `failed` (reason: stalled) and reset the pane anyway — the next ticket gets a fresh session.

### 5b. Verify on GitHub

The pane's word is not the record; GitHub is:

```bash
gh issue view "$NEXT" --json state,assignees,labels \
  --jq '[.state, ([.labels[].name] | join(",")), ([.assignees[].login] | join(","))] | @tsv'
```

- Issue state is `closed` and a merged PR referencing it exists → ledger `implemented`
- Branch `issue-$NEXT` exists on origin but no merged PR yet → worker may still be in progress; wait and re-check
- Worker reported `IMPLEMENT-DONE … failed` or its turn ended without a closed issue → retry once (5c), then ledger `failed`
- Neither → ledger `failed`

A worker that reported one thing and did another is a finding: record what GitHub says in the ledger note, and quote the discrepancy in the final report.

### 5c. Retry once on failure

Before marking a ticket `failed`, attempt one retry:

1. Record a `retry` row in the ledger with the reason.
2. Reset the worker's opencode session (5d).
3. Re-send the same prompt file (do not regenerate it — reuse `$RUN_BASE/prompt-$NEXT.md`).
4. If the retry also fails, ledger `failed` with the reason and move on. No second retry.

### 5d. Reset the worker's opencode session

Every ticket starts in a fresh session. Exit the agent, confirm the pane is back at a shell prompt, and start a new agent in the same pane:

```bash
herdr agent send-keys "$AGENT" ctrl+c
herdr pane wait-output "$PANE" --regex '(\$|%|>)\s*$' --timeout 15000
herdr pane read "$PANE" --source recent-unwrapped --lines 3
```

That regex can match a line of the agent's own output — confirm the last line really is a shell prompt before moving on. If opencode is still in the foreground (the agent name still resolves), send `ctrl+c` once more. The name frees when the agent exits, so start the fresh session under the same name:

```bash
herdr agent start "$AGENT" --kind opencode --pane "$PANE" --timeout 60000 -- --auto
```

### 5e. Deal the next ticket

Hand the freshly reset worker the next unclaimed ticket (4b, 4c). When the worklist is exhausted, workers that finish their last ticket are simply not dealt another — leave their panes open.

---

## Step 6 — Final report

Print one row per worklist number, from the last ledger row per ticket:

```
Issue | Title                        | Outcome      | Note
----- | ---------------------------- | ------------ | --------------------------
   42 | Add X to Y                   | implemented  | PR #89 merged; UAT pass; review clean
   55 | Fix Z when ...               | failed       | UAT failed 3 runs; pnpm check failing
   61 | Refactor A                   | skipped      | worktree already existed
```

- State the fleet size, the run directory, and how many tickets landed in each outcome.
- List every merged PR with its number and URL, and the closed issue number.
- Note UAT iteration count and any criteria that never reached Pass.
- Note any code-review findings that were remediated.
- Name every discrepancy between a worker's claim and GitHub's truth.
- Leave every pane open — each holds its last session transcript; close them only when the user asks.

---

## Rules

- **Never run this skill outside Herdr, or outside validkeys/krudo.** Both guards are step 0; both must pass.
- **PRIMARY never writes to GitHub.** Comments, labels, assignments, and PRs belong to the workers. The orchestrator reads, lists, and verifies only.
- **A number is a fleet size, never an issue number.** No argument means 3.
- **No ticket is handed out twice.** The ledger is the record; any number with a row is claimed for this run, including `failed`.
- **One issue per worker at a time.** Never batch two issues into one prompt.
- **Every ticket starts a fresh opencode session.** Reset between tickets (5d) without exception.
- **Never resend a timed-out prompt.** Wait, read, and verify on GitHub instead.
- **Never answer a blocked dialog.** Show it to the user; retire that pane for the run.
- **GitHub is the source of truth**, not the worker's report; record what the labels and branches say.
- **Retry once, then skip.** No issue gets more than two attempts in a single run.
- **`--no-focus` on every split.** The user keeps their pane and their focus.
- **The opencode TUI takes no `--model` flag.** Pin the model through `opencode.json` (repo root, copied into each worktree), and verify the TUI footer after every start.
- **Redact credentials** before any worker output is quoted, stored, or reported.
- **Report honestly.** A `failed` row is a valuable signal; record it as-is.
