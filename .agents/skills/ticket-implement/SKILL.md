---
name: ticket-implement
description: 'Pick a specific GitHub issue by number (e.g. /ticket-implement 42), or find the next open, solutioned, unassigned issue in validkeys/krudo. Validates the issue and codebase first, sets up a clean worktree from origin/main with a verified baseline, builds and independently reviews a vertical-slice plan via /create-implementation-plan, presents a human sign-off summary, and emits a milestone handoff prompt.'
author: Kyle Davis
version: 2.0.0
---

# ticket-implement

Given an optional GitHub issue number immediately after the command (e.g. `/ticket-implement 42`), validates the issue, verifies the proposed solution against the current codebase, creates a clean worktree from `origin/main` with a verified passing baseline, builds and independently reviews an implementation plan via `/create-implementation-plan`, presents a concise human-review summary, and emits a milestone handoff via `/create-continuation-prompt`.

If no number is provided, finds the next ready-to-develop open issue (`solutioned` + `ready`, unassigned).

All GitHub operations use the `gh` CLI.

---

## Execution Steps

Work through every step in order. Do not skip any step.

---

### 1. Verify repository and GitHub identity

Confirm the current repository is `validkeys/krudo` and capture your GitHub login:

```bash
gh repo view --json nameWithOwner --jq .nameWithOwner
gh api user --jq .login
```

If the repository is not `validkeys/krudo`, stop and tell the user. Capture `login` for assignment in step 5.

---

### 2. Select the issue

**If an issue number was provided:** capture `<NUMBER>` and proceed to step 3 (do not assign yet).

**If no number was provided:** list open, unassigned issues labeled `solutioned` and `ready`:

```bash
gh issue list --repo validkeys/krudo \
  --label "solutioned" --label "ready" \
  --assignee "" \
  --state open \
  --limit 20 \
  --json number,title,labels,createdAt
```

If empty, stop and tell the user there are no open, solutioned, unassigned issues in `validkeys/krudo`.

Choose the highest-priority candidate (if priority labels exist, pick the highest priority; break ties by oldest `createdAt` so older ready issues do not starve). Capture `<NUMBER>`.

---

### 3. Load and validate the issue (before assigning)

```bash
gh issue view <NUMBER> --json number,title,body,labels,assignees,comments,state
```

Validate all four preconditions before mutating GitHub state:

1. **Open:** `state` must be `OPEN`. If closed, stop and tell the user.
2. **Unassigned or yours:** `assignees` must be empty or already include `<login>`. If assigned to someone else, stop and tell the user who owns it.
3. **Solution comment exists:** Read every comment and locate the most recent comment with a `## Proposed Solution` heading (posted by `ticket-triage`). If missing, stop and tell the user `#<NUMBER>` has no solution comment and needs `/ticket-triage` first.
4. **Extract requirements:** Capture:
   - **Root cause / motivation**
   - **Approach**
   - **Trade-offs and risks**
   - **Acceptance criteria** (every bullet/checkbox — each will become an `ac-*` entry in the plan)

Determine the conventional commit type from labels:

- Label `bug` → `fix`
- Label `enhancement` or no type label → `feat`

---

### 4. Verify the solution against the current codebase

Before creating a worktree or plan, confirm the work is still needed and the solution still matches reality. Prefer the codebase knowledge graph (`search_graph`, `search_code`, `trace_path`) first, falling back to `git grep` / `Read`.

#### 4a. Check for prior implementation

From the solution **Approach**, extract 3–5 concrete, specific identifiers (function names, type names, exported symbols, CLI commands, config keys) that would only appear if the solution were already implemented. Search `packages/` and `examples/` for each token.

- **All or most tokens present** in matching locations → **STOP and report the exact file/line matches to the user.** Do **not** automatically strip labels or change GitHub state without human confirmation; ask whether they want you to label `#<NUMBER>` as `needs-verification` instead of implementing it.
- **None or few tokens present** → continue.
- **Ambiguous** (tokens exist in unrelated contexts) → note the ambiguity for the step 8 summary and continue.

#### 4b. Check that referenced files and symbols still exist

Verify every existing file, module, type, or function referenced by the solution. If a referenced path or symbol was renamed or deleted, stop and tell the user `#<NUMBER>` references `<thing>` which no longer exists — the triage solution needs updating before pickup.

---

### 5. Self-assign the issue

If `<login>` is not already in `assignees`, claim the issue now (only after steps 3–4 succeeded):

```bash
gh issue edit <NUMBER> --add-assignee "<login>"
```

If this fails, report the error and stop.

---

### 6. Create and verify a clean worktree from `origin/main`

Always branch from the latest `origin/main` — never from whatever local `HEAD` happens to be checked out.

```bash
git fetch origin main
REPO_ROOT=$(git rev-parse --show-toplevel)
WORKTREE_BASE="$(dirname "$REPO_ROOT")/krudo-worktrees"
WORKTREE="$WORKTREE_BASE/issue-<NUMBER>"
mkdir -p "$WORKTREE_BASE"
```

Check that neither the worktree nor the branch already exists:

```bash
git worktree list | grep "issue-<NUMBER>"
git show-ref --verify --quiet "refs/heads/issue-<NUMBER>"
```

If either exists, stop and tell the user rather than overwriting it.

Otherwise create the worktree, install dependencies, verify a clean baseline, and create `.tmp-docs/`:

```bash
git worktree add -b "issue-<NUMBER>" "$WORKTREE" origin/main
pnpm --dir "$WORKTREE" install
pnpm --dir "$WORKTREE" check
mkdir -p "$WORKTREE/.tmp-docs"
```

If `pnpm install` or baseline `pnpm check` fails on unmodified `origin/main`, **stop and report the failure to the user** — do not hand a broken workspace to the coding session.

---

### 7. Build and independently review the plan

Invoke the `/create-implementation-plan` skill targeting `<WORKTREE>/.tmp-docs/`.

Pass it:

- The issue number (`#<NUMBER>`), title, body, and full `## Proposed Solution` comment (including all acceptance criteria)
- `branch: issue-<NUMBER>`, `worktree: <WORKTREE>`, `base_ref: origin/main`, `commit_type: <feat|fix>`
- The baseline `pnpm check` result from step 6

Follow all three phases of `/create-implementation-plan` completely:

1. **Phase 0 — Research:** read the actual target files, callers, public seams, and style anchors inside `<WORKTREE>`.
2. **Phase 1 — Write Plan:** author `milestones.yaml`, `milestone-m*.tasks.yaml` (small vertical slices + final `m-review` milestone invoking `/code-review` and `pnpm check`), and `progress.md` inside `<WORKTREE>/.tmp-docs/` using the canonical schema in `/create-implementation-plan`.
3. **Phase 2 — Independent Review:** spawn the fresh two-axis reviewer subagent with the issue, solution comment, `<WORKTREE>`, and plan files.

If the reviewer fixes significant issues or returns `ready-with-caveats`, inspect its `review:` summary in `milestones.yaml` and confirm no high-priority gaps remain.

---

### 8. Present the human plan-approval summary

Before emitting a coding prompt, print a concise plain-English summary so the user can review decisions and catch wrong assumptions before any code is written:

```text
Picked #<NUMBER>: "<title>"
Branch:   issue-<NUMBER> (from origin/main)
Worktree: <WORKTREE>
Baseline: pnpm check passed
Plan:     <WORKTREE>/.tmp-docs/ (<M> milestones, <T> tasks + m-review)
Review:   <ready | ready-with-caveats | needs-human-review>

Key decisions & seams under test:
- <decision or public seam 1>
- <decision or public seam 2>

Out of scope:
- <explicit exclusion 1>

Review notes / caveats:
- <caveats, ambiguities, or "none">
```

**If `Review` is `needs-human-review`:** stop here and ask the user to resolve the open questions before generating a coding handoff.

---

### 9. Emit the milestone handoff

When the plan is `ready` or `ready-with-caveats`, invoke `/create-continuation-prompt` (Mode 1 — Plan / Milestone Handoff) targeting **milestone `m0`** inside `<WORKTREE>`.

Below the continuation prompt, note both execution options:

- **Manual fresh session (default):** open a fresh agent session in `<WORKTREE>` and paste the continuation prompt above (rotate to a fresh session after each milestone).
- **Automated milestone loop (if using Herdr with `HERDR_ENV=1`):** open a session in `<WORKTREE>` and run `/orchestrate-with-herdr` with `.tmp-docs/milestones.yaml` to execute each milestone sequentially in its own fresh pane.

---

## Rules

- **Verify the repo (`validkeys/krudo`) first.**
- **Validate issue state, assignee, solution comment, and codebase validity BEFORE self-assigning.**
- **Never auto-strip GitHub labels on suspected duplicates** — report matches and ask a human first.
- **Always branch from fetched `origin/main` and verify `pnpm install` + baseline `pnpm check` pass** before handing off.
- **Never write plan files, progress logs, or drift notes outside `<WORKTREE>/.tmp-docs/`.**
- **Never duplicate or diverge from the canonical schema in `/create-implementation-plan`.**
- **Never skip the independent Phase 2 plan review or the human approval summary.**
- **Never create commits or push** — this skill scaffolds and plans only; implementation belongs to the coding session(s).
- **If any `gh`, `git`, or `pnpm` command fails**, report the error and stop rather than continuing in a broken state.
