---
name: ticket-implement
description: 'Pick a specific GitHub issue by number (e.g. /ticket-implement 42), or find the next solutioned, unassigned issue in validkeys/krudo. Creates a worktree, derives an implementation plan from the solution comment, reviews it, and emits a continuation prompt to start development.'
author: Kyle Davis
version: 1.0.0
---

# ticket-implement

Given an optional GitHub issue number immediately after the command (e.g. `/ticket-implement 42`), scaffolds a worktree, derives a full implementation plan from the triage solution comment, reviews it, and emits a continuation prompt to hand off to a fresh session.

If no number is provided, the skill finds the next ready-to-develop issue automatically (labelled `solutioned` + `ready`, no assignee).

All GitHub operations use the `gh` CLI. No Jira integration is required.

---

## Execution steps

Work through every step in order. Do not skip any step.

---

### 1. Resolve your GitHub identity

Before touching any issue, resolve your own GitHub login:

```bash
gh api user --jq .login
```

Capture `login` — you will need it for assignment.

---

### 2. Find the issue

**If an issue number was provided**: use it directly — go to step 3 with that number.

**If no number was provided**, search for the next available issue:

```bash
gh issue list --repo validkeys/krudo \
  --label "solutioned" --label "ready" \
  --assignee "" \
  --state open \
  --limit 1 \
  --json number,title,labels,assignees
```

If that returns no results, stop and tell the user there are no open, solutioned, unassigned issues in validkeys/krudo.

Capture: `number`, `title`, `labels`.

---

### 3. Self-assign

```bash
gh issue edit <NUMBER> --add-assignee "<login from step 1>"
```

If this fails, report the error and stop.

---

### 4. Load the full issue

```bash
gh issue view <NUMBER> --json number,title,body,labels,assignees,comments,state
```

Read every comment. The solution is in the most recent comment with a `## Proposed Solution` heading (posted by `ticket-triage`). Extract:

- **Root cause / motivation**
- **Approach** (the bulleted list of specific changes)
- **Trade-offs and risks**
- **Acceptance criteria**

If no solution comment is found, unassign yourself:

```bash
gh issue edit <NUMBER> --remove-assignee "<login>"
```

Then stop and tell the user: the issue has a `solutioned` label but no solution comment — it may need re-triaging.

---

### 5. Verify the solution is still valid

Before investing time in a worktree or plan, confirm the work hasn't been done and the solution still matches the current codebase.

#### 5a. Check for prior implementation

From the solution **Approach** list, extract 3–5 concrete, specific identifiers: function names, type names, exported symbols, config keys, or similar tokens that would _only_ appear if the solution was actually implemented. Avoid generic words.

Search the current working tree for each token:

```bash
git grep -n "<token>" -- packages examples
```

Evaluate:

- **All or most tokens present** in locations matching the solution → work appears already done. Unassign yourself, remove `ready` and `solutioned` labels, add `needs-verification`, and stop — tell the user: "#<NUMBER> appears already implemented (found: `<tokens>`). Labeled `needs-verification` for a human to review."
- **None or few tokens present** → not yet done. Continue.
- **Ambiguous** (tokens present but in unrelated contexts) → note it in the step 11 report and continue.

#### 5b. Check that referenced concepts still exist

From the solution, identify specific files, modules, types, or functions it mentions as _currently existing_. Verify each:

```bash
ls <path>
git grep -n "<SymbolName>" -- packages examples
```

If a referenced file or symbol no longer exists (renamed, deleted, refactored), unassign yourself and stop — tell the user: "#<NUMBER> solution references `<thing>` which no longer exists — the solution needs updating before this issue can be picked up."

---

### 6. Determine the commit type from issue type

The issue labels determine the conventional-commit type used in plan tasks:

- Label `bug` → commit type `fix`
- Label `enhancement`, or no type label → commit type `feat`

---

### 7. Create the worktree

Branch and worktree names are derived from the issue number: issue `42` → branch `issue-42`.

First, derive the worktree base directory at runtime:

```bash
REPO_ROOT=$(git rev-parse --show-toplevel)
WORKTREE_BASE="$(dirname "$REPO_ROOT")/krudo-worktrees"
mkdir -p "$WORKTREE_BASE"
```

Worktrees live at `<WORKTREE_BASE>/issue-<number>` on branch `issue-<number>`.

First check whether it already exists:

```bash
git worktree list | grep "issue-<number>"
```

If it exists, stop and tell the user rather than overwriting it.

Otherwise create it:

```bash
git worktree add -b issue-<number> "$WORKTREE_BASE/issue-<number>"
```

Record the worktree path: `WORKTREE="$WORKTREE_BASE/issue-<number>"`.

---

### 8. Create the `.tmp-docs/` directory

```bash
mkdir -p <WORKTREE>/.tmp-docs
```

All plan files go here. Never write plan files anywhere else in the worktree.

---

### 9. Build the implementation plan

Read the `/implementation-plan-best-practices` skill now and follow it exactly. You are acting as the planner — there are no separate requirements files; the GitHub issue body and solution comment are the requirements.

Use ordering strategy **Single Feature Branch** (all work on `issue-<number>`, single PR at the end).

Use target audience **AI Agent** (full step-by-step instructions, TDD checklists, explicit constraints).

#### 9a. Identify style anchors

Before writing any plan files, scan the worktree codebase for 2–3 exemplary files most similar in type to the work described in the solution. Record them as style anchors with exact paths and line ranges.

#### 9b. Write `milestones.yaml`

Path: `<WORKTREE>/.tmp-docs/milestones.yaml`

Required top-level fields:

```yaml
meta:
  issue: "#<NUMBER>"
  title: "<issue title>"
  branch: "issue-<number>"
  worktree: "<absolute worktree path>"
  ordering_strategy: single_feature_branch
  target_audience: ai
  created: "<YYYY-MM-DD>"

milestones:
  - id: m0
    title: "..."
    description: "..."
    deliverables: [...]
    dependencies: []
    tasks_file: milestone-m0.tasks.yaml

  - id: m1
    ...
```

Always include a final milestone that is a dedicated code-review / acceptance pass.

#### 9c. Write `milestone-m*.tasks.yaml` for each milestone

Path: `<WORKTREE>/.tmp-docs/milestone-m<N>.tasks.yaml`

Each task must have:

```yaml
tasks:
  - id: m<N>-<NNN>
    title: '...'
    estimated_minutes: <30–150>
    files_touched: [<max 3–5 paths>]
    style_anchors:
      - path: '...'
        lines: '<start>-<end>'
        note: '...'
    instructions: |
      <step-by-step, affirmative, specific>
    tdd_checklist:
      - 'Write failing test for ...'
      - 'Implement minimum code to pass'
      - 'Run: <exact test command>'
      - 'Verify: <expected output>'
    acceptance_criteria:
      - '...'
    drift_policy: 'Stop immediately if files outside the listed set are required. Revert and report.'
```

Task sizing rules (hard constraints):

- Minimum 30 minutes, maximum 150 minutes
- 1–3 files preferred per task; >5 requires written justification in the task
- Split any task that introduces a new public API or crosses a package boundary into at least two tasks (contract first, then implementation)

Repo testing conventions (bake into every `tdd_checklist` run/verify line):

- Full check: `pnpm check` (typecheck + lint + format check + all tests)
- Tests only: `pnpm test`
- Typecheck only: `pnpm typecheck`
- Lint only: `pnpm lint`
- Package filter: `pnpm --filter @krudo/<package> test`
- Effect-based tests use `it.effect` from `@effect/vitest` with dependencies injected via `Effect.provide`
- Relative imports must end in `.js` (Node ESM requirement)

---

### 10. Review the plan

Invoke the `/implementation-plan-review` skill.

Point it at `<WORKTREE>/.tmp-docs/milestones.yaml` and all associated task files.

If the review surfaces **high-priority issues** (missing TDD checklists, tasks over 150 min, missing acceptance criteria, style anchors absent), fix them in the plan files before proceeding. Re-run the review if significant changes were made.

If the review returns "ready for development" or "ready with minor modifications", continue.

---

### 11. Emit the continuation prompt

Invoke the `/create-continuation-prompt` skill.

The continuation prompt must include:

- **Objective:** implement the plan for #<NUMBER> — `<title>`
- **Worktree path:** `<absolute worktree path>` (tell the user to `cd` there or open it in their editor before pasting the prompt)
- **Branch:** `issue-<number>` (push to origin immediately after the first commit — claim before implementing)
- **Plan location:** `.tmp-docs/milestones.yaml` and `.tmp-docs/milestone-m*.tasks.yaml`
- **First task:** the `id` and `title` of `m0-001`
- **Key constraints** extracted from the issue (e.g. "only touch packages/core/src", "no new npm dependencies", "follow the Effect pattern"), plus the full local gate (`pnpm check`) and the commit type from step 6
- **Reminder:** load style anchors before writing any code

---

### 12. Report to the user

```
Picked #<NUMBER>: "<title>"
Branch:   issue-<number>
Worktree: <WORKTREE>
Plan:     <WORKTREE>/.tmp-docs/ (<M> milestones, <T> tasks)
Review:   <ready | ready-with-modifications | needs-work>

Paste the continuation prompt above into a fresh agent session opened in the worktree.
```

---

## Rules

- **Always self-assign before doing anything else** (step 3) — prevents two sessions racing on the same issue.
- **Never write plan files outside `.tmp-docs/`.**
- **Never create commits or push** — this skill scaffolds only; implementation is for the continuation session.
- **Never skip the plan review** — the review catches sizing and TDD gaps before they become implementation drift.
- **If the worktree already exists**, stop and tell the user rather than overwriting it.
- **If any `gh` command or `git` command fails**, report the error and stop. Do not continue in a broken state.
- **Do not pick a closed issue** — the `--state open` flag guards this, but double-check before proceeding.
