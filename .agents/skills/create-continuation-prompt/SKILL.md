---
name: create-continuation-prompt
description: Create a concise, copy-pasteable continuation prompt to hand off to a fresh agent session — supports both quick mid-session resets and structured milestone handoffs backed by .tmp-docs/milestones.yaml and .tmp-docs/progress.md.
---

# Create Continuation Prompt

Generates a self-contained markdown prompt you can paste into a fresh agent session to clear context without losing progress or drifting off-spec.

---

## Mode Selection

Inspect the current workspace first:

- **Plan / Milestone Handoff** — use when `.tmp-docs/milestones.yaml` exists (including when called by `/ticket-implement` or at the end of a milestone).
- **Quick Mid-Session Handoff** — use when working ad-hoc without a `.tmp-docs/` plan.

---

## Mode 1 — Plan / Milestone Handoff

Before generating the prompt, read:

1. `.tmp-docs/milestones.yaml` (branch, worktree, `out_of_scope`, `commit_type`, next `pending` or `in_progress` milestone)
2. The target milestone's `.tmp-docs/milestone-m*.tasks.yaml` (first `pending` or `in_progress` task)
3. `.tmp-docs/progress.md` (completed commits, decisions, blockers)

Output a single copy-pasteable markdown block containing:

```markdown
Implement **milestone `<milestone-id>` (<milestone title>)** for `<issue or title>`.

- **Worktree:** `<absolute worktree path>` (open your session in this directory before starting)
- **Branch:** `<branch>` (base: `<base_ref>`)
- **Plan & state:** read `.tmp-docs/milestones.yaml`, `.tmp-docs/<tasks_file>`, and `.tmp-docs/progress.md` first
- **Start with task:** `<task-id>` — `<task title>`
- **Scope & constraints:**
  - <key constraints and out-of-scope boundaries from milestones.yaml>
  - Follow `/tdd` (test at agreed public seams; defer refactoring to `m-review`).
  - Load each task's `style_anchors` before editing code.
  - Before every commit, run `git status --short && git diff --name-only` to verify only planned files changed, and run the task's validation commands (`pnpm check` before finishing the milestone).
  - Use `<commit_type>(<scope>): <summary>` commits — one commit per completed task.
  - On drift or unexpected file needs: STOP, do NOT run `git checkout .`, log the blocker in `.tmp-docs/progress.md`, and ask the user.
- **Session boundary:** stop after completing milestone `<milestone-id>`, update `.tmp-docs/milestones.yaml` and `.tmp-docs/progress.md`, and run `/create-continuation-prompt` to hand off the next milestone to a fresh session.
```

Notes:
- Keep the block tight (roughly 12–18 lines) and point to files instead of pasting code or task bodies.
- When handing off `m-review`, remind the session to invoke `/code-review` against `<base_ref>`, verify every `acceptance_criteria` entry with observed output, and pass `pnpm check`.

---

## Mode 2 — Quick Mid-Session Handoff

Use when there is no `.tmp-docs/` plan. Aim for **under 10 lines** — focus forward, reference file paths instead of pasting code, and omit already-settled discussion.

```markdown
Continue working on <objective>:

**Progress:**
- <completed change with file path>

**Next:**
- <immediate next action with file path:line>

**Constraints:** <critical rules, out-of-scope boundaries, or test command>
**Blockers:** <open question or "none">
```

---

## Rules

- **Output raw markdown ready to copy-paste** — no long preambles.
- **Reference paths, never paste source code** — the fresh session should read current files directly.
- **Preserve failure/blocker state** — never hide unresolved errors or blockers; pass them explicitly so the next session does not repeat dead ends.
- **Prefer fresh sessions per milestone** — do not ask a single session to execute an entire multi-milestone plan in one context window.
