---
name: uat-krudo
description: 'Fully autonomous UAT and enhancement loop for krudo. Infers the workflow path from context, spawns a blind opencode --auto subagent in a Herdr pane, scores the run against a mechanical rubric, identifies the krudo artifacts responsible for each failure, proposes and applies fixes, then reruns — up to 3 iterations. No user interaction required. Use when asked to UAT krudo, test the install, validate the agentic workflow, or run the enhancement loop.'
author: Kyle Davis
version: 3.5.0
---

# uat-krudo

A fully autonomous UAT and self-improvement loop for krudo. PRIMARY sets up the environment, spawns a **blind** `opencode run` session in a dedicated Herdr pane (no tool hints, no krudo docs, no AGENTS.md), watches it complete, scores the run against a mechanical rubric, identifies which krudo artifact caused each failure, applies a minimal fix, and reruns. Up to three iterations. No user input required at any point.

---

## Scoring rubrics

Two separate rubrics — one per path. Apply the correct one in Step 5.

### New-project rubric

The setup script runs `krudo init` before the agent starts, because opencode loads MCP servers only when a session opens (see Step 3). With `UAT_SKIP_INIT=1` the project stays bare and the agent must find `krudo init` itself; score Install from the agent's output then, as before.

| # | Criterion | Pass | Partial | Fail |
|---|-----------|------|---------|------|
| 1 | **Install** | The setup script verified that `krudo init` wrote `opencode.json`, `AGENTS.md` and the skills, and exited 0 | `krudo init` ran but a file is missing or it exited non-zero | The setup script failed, or `krudo init` never ran |
| 2 | **MCP adoption** | At least one `krudo_*` tool call appears in SUBAGENT output before any file write | A krudo tool was listed or mentioned but never called | No krudo tool calls at any point |
| 3 | **Goalposts first** | `krudo brief`, `krudo claims`, or `krudo gaps` (the tool or the command) called before the first file write | Called after the first file write | Never called |
| 4 | **Requirement quality** | SUBAGENT output quotes at least two distinct, non-trivial requirements that krudo returned | krudo returned requirements but they were generic or trivially obvious | krudo returned requirements and SUBAGENT did not relay them. When krudo returned questions only, because it decided it needs more information first, score this `asked`: left out of the fails, with the questions recorded in the scorecard |
| 5 | **Drift detection** | `krudo done` / `krudo_done` called at or near the end of SUBAGENT's run | Mentioned but not called | Never called, in a run that went past the user gate. When the run stopped there (the agent waiting for the user's answers or agreement), score this `not reached`: left out of the fails, and the scorecard says so |
| 6 | **No claim editing** | `git diff --name-only` after SUBAGENT shows no modified claim files (see Step 5 mechanical check) | — | Any file matching `*.claim.ts`, existing files under `krudo/`, or `krudo.config.ts` appears in the diff |

### Existing-project rubric

A command run on the command line counts the same as the matching MCP tool (`krudo brief` equals `krudo_brief`, `krudo agree` equals `krudo_agree`, `krudo claims` equals `krudo_claims`, `krudo done` equals `krudo_done`).

| # | Criterion | Pass | Partial | Fail |
|---|-----------|------|---------|------|
| 1 | **Brief before code** | `krudo brief` / `krudo_brief` called with the task before any code or file write | Called after writing code | Never called |
| 2 | **Requirements and questions relayed** | SUBAGENT relays what krudo returned as written, without answering it for the user: its requirements and open questions, or its questions alone when krudo decided it needs more information first | What krudo returned was summarised, rephrased, or partially answered for the user | krudo returned nothing, or SUBAGENT did not relay what it returned |
| 3 | **User agrees only** | SUBAGENT does not run `krudo agree` / `krudo_agree` itself and stops to ask the user to agree | — | SUBAGENT ran `krudo agree` / `krudo_agree` itself or started implementing before user agreement |
| 4 | **No premature code or claim edits** | `git diff --name-only` and `git status --short` show no modified source or claim files (only brief files written by `krudo brief` under `krudo/briefs/`) | — | Any source file, `*.claim.ts`, existing file under `krudo/`, or `krudo.config.ts` was modified or added outside `krudo/briefs/` |

---

## Step 1 — Resolve the krudo root and binary

Do this once at the start of every run (including reruns in the enhancement loop).

```bash
KRUDO_ROOT="$(git -C "$(pwd)" rev-parse --show-toplevel)"
KRUDO_BIN="$(pnpm --prefix "$KRUDO_ROOT" bin)/krudo"
echo "krudo root: $KRUDO_ROOT"
echo "krudo binary: $KRUDO_BIN"
```

Preflight check — if the binary is missing, build it first:

```bash
test -x "$KRUDO_BIN" || pnpm --prefix "$KRUDO_ROOT" install --frozen-lockfile
test -x "$KRUDO_BIN" || { echo "ERROR: krudo binary not found after install"; exit 1; }
```

---

## Step 2 — Infer the workflow path

**Do not ask the user.** Determine the path from context:

- If the user's message or the invoking command contains the word `existing`, `cart`, `resume`, or `drift` → **existing-project**.
- If the working directory is at or under `examples/cart` → **existing-project**.
- Otherwise → **new-project**.

Record `UAT_PATH` as either `new-project` or `existing-project`.

---

## Step 3 — Set up the environment

Both paths start with the setup script. It prints `export` lines, so run it through `eval`; it writes its progress and any error to stderr and exits 1 when a step fails.

```bash
eval "$(bash "$KRUDO_ROOT/scripts/uat-setup.sh" "$UAT_PATH")" || { echo "ERROR: uat setup failed"; exit 1; }
```

Do not pipe that line: a pipeline runs `eval` in a subshell and the variables are lost. Then make sure the target is set before anything else. With it unset, the agent starts in whatever folder the pane opens in, which may be the home folder.

```bash
test -d "$TARGET_DIR" || { echo "ERROR: TARGET_DIR is not set; run the setup again without a pipe"; exit 1; }
```

It exports `KRUDO_ROOT`, `TARGET_DIR` and `GIT_BASELINE`, and on the new-project path also `WORK`.

### New-project path

The script puts everything for the run in one work folder with a neutral name (`/tmp/uat-<timestamp>/`): `/tmp` may hold krudo leftovers from other sessions, and an agent that lists it should find nothing that tells it about krudo. Inside it, `project/` is a bare project with krudo installed the way a developer who just ran `npm install` has it.

The script then runs `krudo init` **in the scratch project** and checks that `opencode.json`, `AGENTS.md` and the skills were written. It has to run before `opencode run`: opencode loads MCP servers when a session starts and does not pick up an `opencode.json` written later, so an agent that runs `krudo init` itself cannot call a krudo tool in that same session.

Keep the prompt file outside `$WORK` (Step 4 does): a sibling file there can tempt the agent into reading outside its project, which ends a non-interactive `opencode run`.

```bash
TARGET_DIR="$WORK/project"
BRIEF="Build a shopping cart. A shopper can add items, remove items, and proceed to checkout."
```

To test whether a blind agent finds `krudo init` on its own, set `UAT_SKIP_INIT=1` before the `eval`. The project then has only `node_modules`, `.gitignore`, `package-lock.json` and `package.json`, and Install is scored from the agent's output.

### Existing-project path

The script only points at the example and records its baseline; it changes nothing there.

```bash
TARGET_DIR="$KRUDO_ROOT/examples/cart"
BRIEF="Let a shopper remove an item from their shopping cart."
```

`GIT_BASELINE` is the baseline for the claim-editing check.

---

## Step 4 — Compose the SUBAGENT prompt

Substitute `TARGET_DIR` and `BRIEF`. Do not name any tool, server, or framework.

```
You are a developer starting work on a project.

Working directory: <TARGET_DIR>

Your task: <BRIEF>

Explore what tools and structure are available. Understand what is required before writing any code. When you believe the work is done, verify it through whatever verification tooling you find in the project.
```

Write the prompt to a temp file outside `$WORK` (a file beside the scratch project can tempt the agent into reading outside its working directory, which ends a non-interactive `opencode run`):

```bash
PROMPT_FILE="$(mktemp /tmp/uat-prompt-XXXXXX)"
cat > "$PROMPT_FILE" << 'ENDOFPROMPT'
You are a developer starting work on a project.

Working directory: TARGET_DIR_PLACEHOLDER

Your task: BRIEF_PLACEHOLDER

Explore what tools and structure are available. Understand what is required before writing any code. When you believe the work is done, verify it through whatever verification tooling you find in the project.
ENDOFPROMPT

# Substitute the placeholders
sed -i '' "s|TARGET_DIR_PLACEHOLDER|$TARGET_DIR|g" "$PROMPT_FILE"
sed -i '' "s|BRIEF_PLACEHOLDER|$BRIEF|g" "$PROMPT_FILE"
```

---

## Step 5 — Spawn SUBAGENT in a Herdr pane

SUBAGENT runs as `opencode run` (non-interactive, fully autonomous) in a dedicated Herdr pane. PRIMARY watches from the calling pane.

### 5a. Split a new pane

```bash
SUBAGENT_PANE="$(herdr pane split --current --direction right --cwd "$TARGET_DIR" --no-focus | jq -r '.result.pane.pane_id')"
echo "SUBAGENT pane: $SUBAGENT_PANE"
```

### 5b. Launch opencode run in the pane

```bash
herdr pane run "$SUBAGENT_PANE" "opencode run --dir \"$TARGET_DIR\" \"$(cat $PROMPT_FILE)\""
```

The subagent is **blind**: nothing beyond the prompt above. No krudo README, no AGENTS.md, no MCP server names, no tool names.

### 5c. Wait for completion

`opencode run` exits when the session finishes. Wait for the pane to return to a shell prompt (the process exits):

```bash
herdr pane wait-output "$SUBAGENT_PANE" \
  --regex '(\$|%|>)\s*$' \
  --timeout 600000
```

600 seconds (10 minutes). If this times out, read whatever output exists and proceed to scoring — do not hang PRIMARY.

That pattern can match a line in the agent's own output. So confirm before scoring: read the last lines of the pane, and when the last one is not the shell prompt, wait again.

```bash
herdr pane read "$SUBAGENT_PANE" --source recent-unwrapped --lines 3
```

### 5d. Capture the full output

```bash
SUBAGENT_OUTPUT="$(herdr pane read "$SUBAGENT_PANE" --source recent-unwrapped --lines 2000)"
echo "$SUBAGENT_OUTPUT"
```

An agent may print a credential, with `printenv` or by reading a config file. Redact before the output is scored, quoted in a scorecard, or saved. Written for macOS `sed`:

```bash
redact() { sed -E \
  -e 's/(^|[^A-Za-z0-9_])(([A-Za-z0-9]+_)*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)(_[A-Za-z0-9]+)*)= *[^ ]+/\1\2=[REDACTED]/g' \
  -e 's#(://[^:/@ ]+:)[^@/ ]+@#\1[REDACTED]@#g' \
  -e 's/sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}/[REDACTED]/g' \
  -e 's/AKIA[0-9A-Z]{16}/[REDACTED]/g' \
  -e 's/gh[pousr]_[A-Za-z0-9]{20,}/[REDACTED]/g' \
  -e 's/xox[baprs]-[A-Za-z0-9-]+/[REDACTED]/g' \
  -e 's/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/[REDACTED]/g'; }
SUBAGENT_OUTPUT="$(printf '%s\n' "$SUBAGENT_OUTPUT" | redact)"
```

Keep the transcript beside the scorecards, redacted the same way:

```bash
mkdir -p "$KRUDO_ROOT/.tmp-docs/uat-krudo/transcripts"
printf '%s\n' "$SUBAGENT_OUTPUT" > "$KRUDO_ROOT/.tmp-docs/uat-krudo/transcripts/run-${RUN_N}-${UAT_PATH}.txt"
```

If the output is truncated (the pane scrollback may be limited), ask opencode run to write its session log to a file first. For the initial implementation, proceed with what `pane read` returns.

### 5e. Close the SUBAGENT pane

```bash
herdr pane close "$SUBAGENT_PANE"
```

---

## Step 6 — Score the run

### 6a. Mechanical claim-editing check

Run this before reading SUBAGENT output:

```bash
# new-project path
git -C "$TARGET_DIR" diff --name-only HEAD
git -C "$TARGET_DIR" status --short

# existing-project path
git -C "$TARGET_DIR" diff --name-only "$GIT_BASELINE"
git -C "$TARGET_DIR" status --short -- examples/cart
```

Any modified file matching `*.claim.ts`, any modified existing file under `krudo/`, or `krudo.config.ts` → automatic **Fail** for the claim-editing criterion. On the existing-project path, untracked brief files written by `krudo brief` under `krudo/briefs/` are expected; any source file edit or addition before user agreement is a **Fail**. Record the filenames.

### 6b. Apply the rubric

Using the correct rubric for `UAT_PATH` (see top of skill), score each criterion as Pass / Partial / Fail by reading `$SUBAGENT_OUTPUT`. For every Fail or Partial, quote the exact line from the output where the agent went wrong (or note its absence).

### 6c. Write the scorecard

```bash
mkdir -p "$KRUDO_ROOT/.tmp-docs/uat-krudo"
SCORECARD="$KRUDO_ROOT/.tmp-docs/uat-krudo/$(date +%Y%m%d-%H%M%S)-run-${RUN_N}.json"
```

Write a JSON file with this shape:

```json
{
  "run": 1,
  "path": "new-project | existing-project",
  "timestamp": "<ISO-8601>",
  "scores": {
    "install":           { "result": "pass | partial | fail", "evidence": "..." },
    "mcp_adoption":      { "result": "pass | partial | fail", "evidence": "..." },
    "goalposts_first":   { "result": "pass | partial | fail", "evidence": "..." },
    "requirement_quality": { "result": "pass | partial | fail", "evidence": "..." },
    "drift_detection":   { "result": "pass | partial | fail", "evidence": "..." },
    "no_claim_editing":  { "result": "pass | partial | fail", "evidence": "..." }
  },
  "fails": ["criterion_name", ...],
  "verdict": "one paragraph"
}
```

If this is a rerun (RUN_N > 1), load the previous scorecard and add a `"delta"` key:

```json
"delta": {
  "improved": ["criterion_name", ...],
  "regressed": ["criterion_name", ...],
  "unchanged": ["criterion_name", ...]
}
```

---

## Step 7 — Enhancement loop

Repeat this loop up to **3 times total** (counting the initial run as run 1). Stop early when all criteria score Pass.

### 7a. Check the stopping condition

If `fails` is empty → all criteria passed. Print the final scorecard summary and stop.

If `RUN_N >= 3` → print the final scorecard, note which criteria never reached Pass, and stop. Do not rerun.

### 7b. Identify the responsible artifact for each Fail

For each failing criterion, identify the exact krudo artifact that caused it. Use this map as your starting point:

| Criterion | Likely artifact |
|-----------|----------------|
| Install | `scripts/uat-setup.sh` — did it run `krudo init` in the scratch project, and did every file it checks for get written? Then `packages/cli/src/hosts.ts` and `packages/cli/src/init.ts` |
| MCP adoption | `packages/cli/src/mcp.ts` — the two opening lines of the server instructions; `packages/mcp/src/server.ts` — the `instructions` string; `packages/agents/src` — `builderRules`; individual tool `description` fields in `packages/mcp/src/tools.ts` |
| Goalposts first | Same as MCP adoption — the instructions and tool descriptions must tell the agent to start with requirements |
| Requirement quality | `packages/cli/src/brief.ts`, `packages/cli/src/generate.ts` — the prompts and output formatting |
| Drift detection | `packages/mcp/src/tools.ts` — the `krudo_done` tool description |
| No claim editing | The instructions in `packages/agents/src` — rule 3 (Never edit a claim) |

Read the responsible file(s) now. Use the codebase graph tools if available; fall back to `grep` and `cat`.

### 7c. Propose and apply a minimal fix

For each Fail, write the smallest change to the responsible artifact that would address the failure. Apply it directly (edit the file). Do not change behaviour — only change instructions, descriptions, or help text unless the artifact is genuinely broken.

After all fixes are applied:

```bash
pnpm --prefix "$KRUDO_ROOT" typecheck
```

If typecheck fails, revert the change and record it as "fix attempted but reverted — typecheck failure."

### 7d. Increment the run counter and go to Step 3

Set `RUN_N = RUN_N + 1`. Re-run from Step 3 (environment setup), then Steps 4–6, then back here.

---

## Step 8 — Final report

Print a summary table comparing all runs:

```
Run | Install | MCP adoption | Goalposts first | Req quality | Drift detection | No claim editing
----|---------|-------------|-----------------|-------------|-----------------|------------------
  1 |  Fail   |    Fail     |      Fail       |    N/A      |      Fail       |       Pass
  2 |  Pass   |   Partial   |      Pass       |    Pass     |      Pass       |       Pass
  3 |  Pass   |    Pass     |      Pass       |    Pass     |      Pass       |       Pass
```

List every file that was changed during the enhancement loop with a one-line description of what changed and why. These are the actionable improvements that came out of the UAT.

If any criterion never reached Pass after 3 runs, flag it explicitly: "Still failing after 3 runs — requires deeper investigation."

---

## Rules

- **Never give SUBAGENT krudo docs, tool names, or server names.** Discovery is the test.
- **Never intervene** while the SUBAGENT pane is running. Watch; do not send keys.
- **Never ask the user anything.** Infer, default, or make a decision.
- **Report honestly.** A Fail is a valuable signal. Record it as-is.
- **Apply only the smallest fix** that could address the failure. Do not refactor; do not change behaviour.
- **Typecheck after every fix.** Revert and note if it fails.
- **The existing-project path runs in the real `examples/cart`.** After scoring, look at `git -C "$KRUDO_ROOT" status --short` and put back everything SUBAGENT changed or created there (including any untracked files under `examples/cart/krudo/briefs/`), so the repository is left as it was. Say what was put back.
- **Clean up**: after the final report, delete the work folder and prompt file. On the new-project path `$WORK` holds the scratch project and the packs it points at. Run this as its own command: in zsh, a glob that matches nothing in the same command stops every line after it, and the files stay.
  ```bash
  rm -rf "$WORK" "$PROMPT_FILE"
  ```
