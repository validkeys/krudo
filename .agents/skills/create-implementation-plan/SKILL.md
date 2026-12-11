---
name: create-implementation-plan
description: Research the codebase, write a drift-resistant vertical-slice implementation plan in <worktree>/.tmp-docs/, and spawn an independent reviewer subagent to verify it against both the source spec/codebase and execution hygiene. Use when turning a GitHub issue, brief, or feature spec into executable milestones and tasks.
---

# Create Implementation Plan

Produces a reviewed, ready-to-execute implementation plan stored in `<worktree>/.tmp-docs/` (or `<repoRoot>/.tmp-docs/` when not in a worktree).

Runs in three phases:

1. **Research** — inspect the real target code, callers, public seams, and style anchors before designing tasks.
2. **Plan** — write `milestones.yaml`, `milestone-m*.tasks.yaml`, and `progress.md` into `.tmp-docs/` using small vertical slices, mechanical scope checks, and persistent status tracking.
3. **Independent Review** — spawn a fresh reviewer subagent with the source spec, codebase access, and plan files to verify both **spec/codebase truth** and **execution hygiene**, fixing gaps inline.

---

## Output Location

All plan artifacts live in `<worktree>/.tmp-docs/`. Create the directory if needed. `.tmp-docs/` is gitignored — never write plan files, progress logs, or drift notes anywhere else (never in `docs/` or repo root).

```text
.tmp-docs/
  milestones.yaml
  milestone-m0.tasks.yaml
  milestone-m1.tasks.yaml
  ...
  milestone-m-review.tasks.yaml
  progress.md
```

---

## Phase 0 — Research the Real Code

Never draft tasks from a ticket or triage comment alone. Before writing any YAML:

1. **Locate target files and callers.** Use the codebase knowledge graph (`search_graph`, `trace_path`, `get_code_snippet`) first, falling back to `Read`/`Grep`. Read every file the work will modify or integrate with.
2. **Verify assumptions.** Confirm every file path, exported symbol, and package boundary mentioned in the spec actually exists. Flag any mismatch before proceeding.
3. **Identify public seams under test** (aligned with `/tdd`). Name the public interfaces where behavior will be verified without reaching into internals. Give each seam a one-line note on what it catches and what it misses.
4. **Pick 2–3 style anchors.** Choose real files in the same package that demonstrate the exact patterns to follow (Effect services/layers, `it.effect` tests, CLI verbs, etc.). Record exact repo-relative paths and verified line ranges.
5. **Define explicit exclusions.** List files, packages, or adjacent behaviors that are **out of scope** so executing sessions do not drift into opportunistic refactors.
6. **Map acceptance criteria.** Extract every acceptance criterion from the issue/spec and give each an ID (`ac-1`, `ac-2`, ...). Every criterion must map to at least one task and one observable test/check.

---

## Phase 1 — Write the Plan

### Core Principles

- **Small vertical slices, not large horizontal batches.** Size each task around one observable behavior at a real public seam (typically 1–3 files, 1–3 tests, one minimal implementation, one commit). Avoid splitting into "all types → all logic → all tests" unless a cross-package contract genuinely must land first (and pair that contract with a seam/type test).
- **Mechanical guardrails over prose.** Combine explicit file lists with a mandatory `git status --short && git diff --name-only` check before every commit and full repo validation commands (`pnpm typecheck`, `pnpm lint`, `pnpm format:check`, package tests).
- **Safe escalation, never blind reverts.** If an agent hits unexpected scope, it must stop, inspect `git status` / `git diff --stat`, record the blocker in `.tmp-docs/progress.md`, and ask the human — never run `git checkout .` and wipe uncommitted work.
- **Fresh sessions at milestone boundaries.** Every task updates its `status`, updates verified `acceptance_criteria`, appends to `.tmp-docs/progress.md`, and makes one conventional commit. Sessions rotate cleanly after each milestone via `/create-continuation-prompt` or `/orchestrate-with-herdr`.
- **Prompt positioning.** In every task's `instructions`, put `## CRITICAL CONSTRAINTS` and `## Style Anchors` at the top, and reiterate `## HARD RULES` at the end. Prefer affirmative phrasing (`ONLY touch:`, `ONLY use:`).

### Krudo Repo Rules (Bake Into Every Plan)

- **Package boundaries (`AGENTS.md`):**
  - `packages/core`: no runner dependencies, never calls a model, filesystem read only in `contextFromFile`.
  - `packages/vitest` and `packages/playwright`: depend on `@krudo/core` only.
  - `packages/cli`: depends on `@krudo/core` (and workspace packages listed in `packages/cli/package.json`); commands live in `src/` with one file per command.
  - `packages/agents` and `packages/ai`: depend on no other krudo package.
  - `examples/cart/src`: no direct krudo dependency (krudo lives under `examples/cart/krudo/`).
- **Code & test conventions:**
  - Relative imports must end in `.js` (Node ESM).
  - JSDoc on every export; inline comments explain _why_, not _what_.
  - Effect tests use `it.effect` from `@effect/vitest` with dependencies injected via `Effect.provide` / `Layer`.
  - Follow `/tdd`: red failing test at a public seam → minimal implementation to pass; do not refactor mid-loop (refactoring belongs in the final `m-review` milestone).
- **Validation commands:**
  - Single test file: `pnpm --filter @krudo/<package> exec vitest run <path-relative-to-package>`
  - Package tests: `pnpm --filter @krudo/<package> test`
  - Typecheck: `pnpm typecheck`
  - Lint: `pnpm lint`
  - Format check: `pnpm format:check`
  - Full repo gate: `pnpm check`

---

### Canonical Schema — `milestones.yaml`

Path: `<worktree>/.tmp-docs/milestones.yaml`

```yaml
meta:
  issue: '#42' # omit if not from a GitHub issue
  title: '<concise title>'
  branch: 'issue-42'
  worktree: '<absolute worktree path>'
  base_ref: 'origin/main'
  commit_type: 'feat' # feat | fix | refactor | chore | docs
  created: 'YYYY-MM-DD'

out_of_scope:
  - '<explicit file, package, or behavior NOT to change>'

seams:
  - name: '<public function, CLI command, or module boundary>'
    catches: '<what behavior this seam verifies>'
    misses: '<what this seam intentionally does not cover>'

acceptance_criteria:
  - id: ac-1
    criterion: '<verbatim or tightened criterion from spec>'
    verified_by: [m0-001]
    passes: false

milestones:
  - id: m0
    title: '<short milestone title>'
    description: '<what capability exists when this milestone is done>'
    dependencies: []
    tasks_file: milestone-m0.tasks.yaml
    status: pending # pending | in_progress | done | blocked
    success_criteria:
      - '<measurable outcome>'

  # Always include this final milestone
  - id: m-review
    title: 'Code review and acceptance pass'
    description: 'Run /code-review (Standards + Spec), handle any review refactors, verify every acceptance criterion end-to-end, and pass pnpm check.'
    dependencies: [<all prior milestone ids>]
    tasks_file: milestone-m-review.tasks.yaml
    status: pending
    success_criteria:
      - 'All acceptance_criteria marked passes: true with observed evidence'
      - '/code-review Standards and Spec axes report zero unresolved hard findings'
      - 'pnpm check passes with 0 errors'
```

---

### Canonical Schema — `milestone-m<N>.tasks.yaml`

Path: `<worktree>/.tmp-docs/milestone-m<N>.tasks.yaml`

Task sizing hard rules:

- **1–3 files** preferred per task; **>5 files** requires a written `scope_justification` field.
- One observable behavior per task (finishable comfortably inside a single focused context window).
- If a task crosses a package boundary (e.g., adds an export in `@krudo/core` consumed by `@krudo/cli`), split into one task per package boundary (provider + seam tests first, consumer + seam tests second).

```yaml
tasks:
  - id: m0-001
    title: '<short, behavior-focused title>'
    status: pending # pending | in_progress | done | blocked
    dependencies: []
    acceptance_criteria: [ac-1]

    files:
      create:
        - packages/cli/src/<file>.ts
        - packages/cli/test/<file>.test.ts
      modify:
        - packages/cli/src/index.ts
      do_not_touch:
        - packages/core/**

    style_anchors:
      - path: packages/cli/src/lint.ts
        lines: '1-45'
        note: 'Command verb shape, JSDoc exports, .js relative imports'
      - path: packages/cli/test/lint.test.ts
        lines: '1-60'
        note: 'Effect test structure with @effect/vitest and fixture helpers'

    instructions: |
      ## CRITICAL CONSTRAINTS
      - Touch ONLY the files listed in `files.create` and `files.modify`.
      - Do NOT add npm dependencies or cross package boundaries forbidden by AGENTS.md.
      - Follow `/tdd`: test at the agreed public seam, write one failing test, then minimal code to pass.
      - End relative imports with `.js` and add JSDoc to every export.

      ## Style Anchors (Read Before Writing Code)
      - `packages/cli/src/lint.ts:1-45` — command verb shape and exports
      - `packages/cli/test/lint.test.ts:1-60` — test structure with `@effect/vitest`

      ## Vertical Slice Steps
      1. Read the style anchors and target files.
      2. Write a failing test in `packages/cli/test/<file>.test.ts` verifying <concrete behavior> through <public seam>.
      3. Run the targeted test command and confirm it fails for the expected reason.
      4. Implement the minimum code in `packages/cli/src/<file>.ts` (and wire in `packages/cli/src/index.ts`) to make the test pass.
      5. Add edge-case test(s) for <specific failure/boundary case> and make them pass.
      6. Run all validation commands below.

      ## Mechanical Scope Check (Before Committing)
      Run `git status --short && git diff --name-only`.
      Confirm every changed or untracked file (excluding `.tmp-docs/`) is listed in `files.create` or `files.modify`.
      Allowed minor deviations: Prettier formatting or single-line type imports in already-listed files.

      ## Drift Policy
      STOP IMMEDIATELY if:
      - A file outside `files.create` / `files.modify` must be changed.
      - A new npm dependency or forbidden cross-package import is needed.
      - A test fails and you are tempted to weaken or delete the test.
      - Validation errors cannot be fixed within this task's scope.

      When stopped:
      1. Do NOT run `git checkout .` or discard work blindly.
      2. Run `git status --short` and `git diff --stat`.
      3. Set this task's `status: blocked`, record what extra file/change is needed and why in `.tmp-docs/progress.md`, and ask the user how to proceed.

      ## Completion
      1. Mark this task `status: done` in `milestone-m0.tasks.yaml`.
      2. If an acceptance criterion in `milestones.yaml` is now fully verified, set `passes: true`.
      3. Append a 2–3 line entry to `.tmp-docs/progress.md`.
      4. Commit only the task's source/test files with a conventional commit (`<commit_type>(<scope>): <summary>`).

      ## HARD RULES (REITERATED)
      - ONLY touch files listed in `files.create` and `files.modify` (plus `.tmp-docs/` status updates).
      - Never weaken tests to make them pass.
      - Never skip the mechanical scope check or validation commands.

    validation:
      commands:
        - pnpm --filter @krudo/cli exec vitest run test/<file>.test.ts
        - pnpm typecheck
        - pnpm lint
        - pnpm format:check
        - git status --short && git diff --name-only
      expected_output: 'Targeted tests pass, 0 typecheck/lint/format errors, only planned files modified'
      failure_handling: 'STOP. Fix the implementation (not the tests). Do not commit or advance until green.'
```

---

### Final Milestone Template — `milestone-m-review.tasks.yaml`

Always generate `milestone-m-review.tasks.yaml` as the last milestone:

```yaml
tasks:
  - id: m-review-001
    title: 'Run two-axis code review (Standards + Spec) and address findings'
    status: pending
    dependencies: []
    acceptance_criteria: []
    files:
      create: []
      modify: ['<only files already touched in prior milestones if fixes are needed>']
    style_anchors: []
    instructions: |
      ## CRITICAL CONSTRAINTS
      - Invoke the `/code-review` skill against `<base_ref>` (e.g. `origin/main`).
      - Fix every hard Standards violation, Spec gap, or justified refactor flagged by the review.
      - Do not expand scope beyond the originating issue/spec.

      ## Steps
      1. Invoke `/code-review` with `<base_ref>` as the fixed point.
      2. Review both the `## Standards` and `## Spec` reports.
      3. Apply fixes for any missing requirements, bugs, or standards breaches (this is also the right stage for cleanup/refactoring kept out of the TDD loop).
      4. Re-run `pnpm check` and commit any review fixes cleanly.
      5. Update `.tmp-docs/progress.md` and mark this task `status: done`.
    validation:
      commands:
        - pnpm check
      expected_output: 'All packages typecheck, lint, format-check, and pass all tests with 0 errors'
      failure_handling: 'STOP. Resolve every failing check before proceeding.'

  - id: m-review-002
    title: 'Verify every acceptance criterion end-to-end and run final gate'
    status: pending
    dependencies: [m-review-001]
    acceptance_criteria: [<all ac-* ids>]
    files:
      create: []
      modify: []
    style_anchors: []
    instructions: |
      ## CRITICAL CONSTRAINTS
      - Do NOT mark any criterion `passes: true` without directly observing passing verification output.
      - Do NOT modify source files in this task; if a criterion fails, mark this task `blocked` and report what failed.

      ## Steps
      1. Read `acceptance_criteria` in `.tmp-docs/milestones.yaml`.
      2. Verify each criterion against observed test/CLI output (and if `examples/cart` or krudo claims were touched, run `pnpm krudo lint examples/cart` and `pnpm krudo done examples/cart` or relevant Playwright/CLI checks).
      3. Mark verified criteria `passes: true` in `.tmp-docs/milestones.yaml`.
      4. Run `pnpm check` and `git status --short` (confirm clean working tree and no stray files outside `.tmp-docs/`).
      5. Mark `m-review-002` and milestone `m-review` as `status: done` and record the final summary in `.tmp-docs/progress.md`.
    validation:
      commands:
        - pnpm check
        - git status --short
      expected_output: 'pnpm check green, working tree clean (only gitignored .tmp-docs/ untracked), every acceptance criterion passes: true'
      failure_handling: 'STOP. Report failing criteria to the user.'
```

---

### Progress Log Template — `.tmp-docs/progress.md`

Initialize `.tmp-docs/progress.md` at the end of Phase 1:

```markdown
# Progress — <issue or title>

- **Branch:** `<branch>`
- **Base:** `<base_ref>` (`<base_sha>`)
- **Baseline `pnpm check`:** `<passed | skipped — reason>`

## Key Decisions & Seams
- <decision or seam summary>

## Completed Tasks
<!-- Append one line per completed task: `- [x] <task-id> (<short-sha>): <what passed>` -->

## Blockers / Drift
<!-- Record any unplanned file/dependency needs or blocked tasks here -->
```

---

## Phase 2 — Independent Two-Axis Reviewer Subagent

After writing all files into `.tmp-docs/`, **immediately** spawn a fresh subagent using the `task` tool. Pass:

- Absolute paths to every file in `.tmp-docs/`
- The full source spec (GitHub issue body + triage solution comment, or user prompt/brief)
- The worktree root path so the subagent can verify real files, symbols, and line ranges

### Subagent prompt (fill in placeholders verbatim)

```text
You are a skeptical senior engineer reviewing an implementation plan in the krudo monorepo before any code is written.
You are running in a fresh context to catch blind spots the planner missed.
Fix concrete issues directly in the YAML files (or flag genuine spec ambiguities as `needs-human-review`).

WORKTREE ROOT: <absolute worktree path>

SOURCE SPEC / ISSUE:
<issue body + triage solution comment, or user spec>

PLAN FILES:
<absolute paths to .tmp-docs/milestones.yaml, .tmp-docs/milestone-m*.tasks.yaml, and .tmp-docs/progress.md>

Audit the plan along BOTH axes below:

─── AXIS 1: SPEC & CODEBASE TRUTH ─────────────────────────────────────────────
1. Acceptance criteria coverage:
   - Does EVERY acceptance criterion in the source spec appear in `milestones.yaml` under `acceptance_criteria`?
   - Does every `ac-*` map to at least one task AND a concrete, non-tautological test/verification step?
2. Scope fidelity:
   - Did the plan invent features or refactors the spec did not ask for? Remove or move to `out_of_scope`.
   - Are explicit `out_of_scope` boundaries listed?
3. Codebase truth (VERIFY AGAINST REAL FILES in WORKTREE ROOT):
   - Do all paths in `files.modify` and `style_anchors` actually exist?
   - Do the `style_anchors` line ranges actually contain the described patterns?
   - Do referenced functions, types, exports, and package boundaries (`AGENTS.md`) match the real code?
   - Are the proposed `seams` real public interfaces (not private internals)?

─── AXIS 2: EXECUTION & DRIFT HYGIENE ─────────────────────────────────────────
4. Structure & dependencies:
   - All YAML files parse cleanly, all `tasks_file` paths exist, no circular or missing dependencies.
   - Every task has `status: pending`, and every acceptance criterion starts with `passes: false`.
5. Vertical slicing & sizing:
   - Are tasks small, single-behavior vertical slices (1–3 files preferred; >5 requires `scope_justification`)?
   - Split any oversized or horizontal-only task (e.g., giant "build whole feature" or untestable "types only" batch).
6. Anti-drift & TDD hygiene:
   - Every code task puts `CRITICAL CONSTRAINTS` and `Style Anchors` at the top and `HARD RULES` at the bottom.
   - Instructions use affirmative scope (`ONLY touch:`, `ONLY use:`) and follow `/tdd` (red -> green at public seams; refactoring deferred to `m-review`).
   - Every task includes the mechanical `git status --short && git diff --name-only` check before committing.
   - Drift policy stops and escalates via `.tmp-docs/progress.md` (NEVER instructs `git checkout .` or writing outside `.tmp-docs/`).
   - Validation commands use real `krudo` commands (`pnpm --filter @krudo/...`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm check`) and ESM `.js` import / JSDoc rules.
7. Final milestone:
   - `m-review` exists, runs `/code-review` against `base_ref`, verifies all `acceptance_criteria`, and runs `pnpm check`.

After fixing concrete issues inline, append a `review:` block at the end of `.tmp-docs/milestones.yaml`:

```yaml
review:
  date: '<YYYY-MM-DD>'
  spec_findings_fixed: <count>
  hygiene_findings_fixed: <count>
  changes_made:
    - '<one-line summary of each edit>'
  readiness: ready # ready | ready-with-caveats | needs-human-review
  notes: '<any caveats, assumptions, or human decisions needed>'
```

Return a concise summary of what you checked, what you changed, and the final readiness verdict.
```

---

## Examples

See `examples/` for krudo-native references:

- `examples/well-structured-task.md` — a complete vertical-slice task using the canonical schema
- `examples/before-after-improvements.md` — splitting a vague, oversized task into drift-resistant vertical slices
