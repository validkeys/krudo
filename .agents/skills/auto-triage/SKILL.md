---
name: auto-triage
description: 'Sweeps the un-triaged GitHub issues in validkeys/krudo with a fleet of Herdr panes. You are the orchestrator: list every open issue carrying neither solutioned nor needs-info, open opencode --auto workers in Herdr panes, and drive each worker through the ticket-triage skill on one issue at a time — resetting the worker''s opencode session after every ticket so each triage starts fresh, and handing the freed worker the next unclaimed issue until the list is exhausted. Three workers run concurrently when you pass no number; a number sets the fleet size. Use when asked to auto-triage, triage everything, clear the triage backlog, or run fleet triage.'
author: Kyle Davis
version: 1.0.0
---

# auto-triage

A triage fleet. You are **PRIMARY**, the orchestrator. You never touch GitHub's write surface yourself: you list the work, open **WORKERs** — `opencode --auto` agents in dedicated Herdr panes — hand each one issue at a time, verify each ticket's outcome on GitHub, reset the worker's opencode session, and deal the next unclaimed ticket to the freed worker. The sweep ends when the worklist is empty.

Every ticket is triaged in a fresh session: no context bleeds from one issue into the next. The assignment ledger is the record of who holds what, so no ticket is ever given to two workers.

All artifacts (worklist, ledger, prompts) live in `.tmp-docs/auto-triage/` of the repository. Nothing is written anywhere else.

---

## Step 0 — Guards

This skill drives workers through Herdr. If you are not running inside Herdr, stop and say so; do not fall back to running triages inline.

```bash
test "${HERDR_ENV:-}" = 1 || { echo "ERROR: auto-triage must run inside Herdr (HERDR_ENV=1)"; exit 1; }
```

The workers run the ticket-triage skill, which must run in the `validkeys/krudo` repository. Verify once, upfront:

```bash
test "$(gh repo view --json nameWithOwner --jq .nameWithOwner)" = "validkeys/krudo" \
  || { echo "ERROR: auto-triage must run in the validkeys/krudo repository"; exit 1; }
```

---

## Step 1 — Resolve the root and the fleet size

```bash
KRUDO_ROOT="$(git -C "$(pwd)" rev-parse --show-toplevel)"
RUN_BASE="$KRUDO_ROOT/.tmp-docs/auto-triage/run-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN_BASE"
JOBS="${1:-3}"
```

`JOBS` is the fleet size. It must be a whole number from 1 to 8; anything else (including words) is an error — report and stop, do not guess. The number is **how many workers run concurrently**, never an issue number.

---

## Step 2 — List the un-triaged issues

An issue is un-triaged when it is open and carries neither `solutioned` nor `needs-info` — exactly the labels ticket-triage writes. Raise `--limit` above 200 when the count hits the cap.

```bash
WORKLIST="$RUN_BASE/worklist.tsv"
LEDGER="$RUN_BASE/ledger.tsv"
touch "$LEDGER"

gh issue list --state open --limit 200 --json number,title,labels \
  --jq '.[] | select((.labels | map(.name) | any(. == "solutioned" or . == "needs-info")) | not)
        | [.number, .title] | @tsv' \
  | sort -n > "$WORKLIST"

echo "un-triaged: $(wc -l < "$WORKLIST" | tr -d ' ')"
```

You may strike a row from `$WORKLIST` when the title alone shows it is not triageable material — a handoff note, a meta issue tracking other issues, an epic with no behaviour of its own. Record every strike in the ledger with a reason (Step 4a); you never label anything yourself.

If the worklist is empty, print "nothing un-triaged" and stop. Do not open panes.

---

## Step 3 — Open the fleet

Open one worker per ticket, up to `min(JOBS, worklist length)`. Never more panes than tickets.

Worker names are `triage-1`, `triage-2`, … — they must be unique among live agents (`herdr agent list`); if one is taken, append `-a`, `-b`, … Follow the Herdr geometry rule: split a wide pane right, a narrow or tall pane down; avoid repeated same-direction splits that create unusable columns. Keep the user's focus in the calling pane:

```bash
PANE="$(herdr pane split --current --direction right --cwd "$KRUDO_ROOT" --no-focus | jq -r '.result.pane.pane_id')"
AGENT="triage-1"
herdr agent start "$AGENT" --kind opencode --pane "$PANE" --timeout 60000 -- --auto
```

`agent start` returns only when the agent is detected and ready for input. Record `PANE` and `AGENT` per worker. A worker sits idle until you hand it a ticket (Step 4).

---

## Step 4 — Hand out tickets

### 4a. The ledger

The ledger is append-only, one row per event, tab-separated: `number`, `status`, `worker`, `note`. A number with any row is **claimed** — no worker may receive it again this run, even if its latest status is `failed`.

```bash
ledger() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >> "$LEDGER"; }
```

Statuses: `in-flight`, `solutioned`, `needs-info`, `skipped`, `failed`.

### 4b. The next unclaimed ticket

The first worklist number with no ledger row yet:

```bash
NEXT=$(awk -F'\t' 'NR==FNR{seen[$1]=1; next} !($1 in seen){print $1; exit}' "$LEDGER" "$WORKLIST")
```

When it is a strike, write `skipped` with the reason and take the next one.

### 4c. The handout

Write the brief, then send it. One issue per worker at a time — never batch.

```bash
PROMPT_FILE="$RUN_BASE/prompt-$NEXT.md"
cat > "$PROMPT_FILE" << ENDOFPROMPT
Triage GitHub issue $NEXT in this repository using the ticket-triage skill.

Your issue number is $NEXT. Do not pick another.

Work fully autonomously. Never ask the user a question; never stop to wait for
input. Follow the ticket-triage skill exactly: verify the repository, read the
issue, search the codebase, classify the scope, draft the proposal, run the
adversarial debate, post the solution comment, update the labels. If the issue
is unclear, post the clarifying questions and add needs-info — that is a valid
outcome, not a failure.

End your turn with one line, exactly:
TRIAGE-DONE $NEXT <solutioned|needs-info|failed> <one-line summary>
ENDOFPROMPT

ledger "$NEXT" in-flight "$AGENT" "handed out $(date -u +%FT%TZ)"
herdr agent prompt "$AGENT" "$(cat "$PROMPT_FILE")" --wait --timeout 600000
```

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
- `blocked` — the worker hit an approval or question dialog. Read the pane, show it to the user, and do not answer it yourself. Mark the ticket back per its GitHub truth (5b) and retire that pane: it gets no further work this run.
- `working` or `unknown` — `herdr agent wait "$AGENT" --timeout 600000` and check again.

Give each ticket up to 30 minutes total (triage runs a debate). Past that, read the pane tail and check GitHub once more; if neither shows an outcome, ledger the ticket `failed` (reason: stalled) and reset the pane anyway — the next ticket gets a fresh session.

### 5b. Verify on GitHub

The pane's word is not the record; GitHub is:

```bash
gh issue view "$NEXT" --json state,labels --jq '[.state, ([.labels[].name] | join(","))] | @tsv'
```

- labels contain `solutioned` → ledger `solutioned`
- labels contain `needs-info` → ledger `needs-info`
- neither, but the worker reported `TRIAGE-DONE … failed` or its turn ended without a comment → ledger `failed`

A worker that reported one thing and did another is a finding: record what GitHub says in the ledger note, and quote the discrepancy in the final report.

### 5c. Reset the worker's opencode session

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

### 5d. Deal the next ticket

Hand the freshly reset worker the next unclaimed ticket (4b, 4c). When the worklist is exhausted, workers that finish their last ticket are simply not dealt another — leave their panes open.

---

## Step 6 — Final report

Print one row per worklist number, from the last ledger row per ticket:

```
Issue | Title              | Outcome     | Note
----- | ------------------ | ----------- | ------------------
  117 | brief agree ...    | solutioned  | 2 debate rounds
  121 | brief: no clean... | needs-info  | asked for repro steps
  112 | Handoff: ...       | skipped     | meta issue, not triageable
```

- State the fleet size, the run directory, and how many tickets landed in each outcome.
- Name every discrepancy between a worker's claim and GitHub's truth.
- Leave every pane open — each holds its last session transcript; close them only when the user asks.

---

## Rules

- **Never run this skill outside Herdr, or outside validkeys/krudo.** Both guards are step 0; both must pass.
- **PRIMARY never writes to GitHub.** Comments and labels belong to the workers, through ticket-triage. The orchestrator reads, lists, and verifies only.
- **A number is a fleet size, never an issue number.** No argument means 3.
- **No ticket is handed out twice.** The ledger is the record; any number with a row is claimed for this run, including `failed` and `skipped`.
- **One issue per worker at a time.** Never batch two issues into one prompt.
- **Every ticket starts a fresh opencode session.** Reset between tickets (5c) without exception — a triage must not inherit the previous issue's context.
- **Never resend a timed-out prompt.** Wait, read, and verify on GitHub instead.
- **Never answer a blocked dialog.** Show it to the user; retire that pane for the run.
- **GitHub is the source of truth**, not the worker's report; record what the labels say.
- **`--no-focus` on every split.** The user keeps their pane and their focus.
- **Redact credentials** before any worker output is quoted, stored, or reported.
- **Report honestly.** A `failed` row is a valuable signal; record it as-is.
