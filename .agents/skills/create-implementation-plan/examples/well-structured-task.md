# Example: Well-Structured Task

This example demonstrates the canonical vertical-slice task format for the `krudo` monorepo.

## Task Definition

```yaml
tasks:
  - id: m0-001
    title: 'Report missing-description warning in krudo lint'
    status: pending
    dependencies: []
    acceptance_criteria: [ac-1, ac-2]

    files:
      create: []
      modify:
        - packages/cli/src/lint.ts
        - packages/cli/test/lint.test.ts
      do_not_touch:
        - packages/core/**
        - packages/cli/src/claims.ts

    style_anchors:
      - path: packages/cli/src/lint.ts
        lines: '8-55'
        note: 'Rule union type, Severity mapping, and LintResult structure'
      - path: packages/cli/test/lint.test.ts
        lines: '23-60'
        note: 'Effect test helpers and claim fixture builder using @effect/vitest'

    instructions: |
      ## CRITICAL CONSTRAINTS
      - Touch ONLY `packages/cli/src/lint.ts` and `packages/cli/test/lint.test.ts`.
      - ONLY use existing `@krudo/cli` and `@krudo/core` exports — do NOT add npm dependencies.
      - Follow `/tdd`: test through the public `assess` seam, write one failing test first, then minimal code to pass. Do not refactor mid-loop.
      - End relative imports with `.js` and add JSDoc to every export.

      ## Style Anchors (Read Before Writing Code)
      - `packages/cli/src/lint.ts:8-55` — how rules and severities are declared
      - `packages/cli/test/lint.test.ts:23-60` — how `assess` is tested with `claim()` fixtures

      ## Vertical Slice Steps
      1. Read both style anchors and `assess()` in `packages/cli/src/lint.ts`.
      2. Write a failing test in `packages/cli/test/lint.test.ts` asserting that `assess()` emits a `missing-description` warning when a claim has an empty description.
      3. Run `pnpm --filter @krudo/cli exec vitest run test/lint.test.ts` and confirm the new test fails for the expected reason.
      4. Add `'missing-description'` to `Rule`, map its severity to `'warn'`, and emit the `LintResult` inside `assess()` in `packages/cli/src/lint.ts`.
      5. Add a boundary test asserting that a claim with a non-empty description does not emit `missing-description`.
      6. Run every validation command below.

      ## Mechanical Scope Check (Before Committing)
      Run `git status --short && git diff --name-only`.
      Confirm only `packages/cli/src/lint.ts` and `packages/cli/test/lint.test.ts` are changed (excluding `.tmp-docs/`).
      Allowed minor deviations: Prettier formatting or single-line type imports in those same files.

      ## Drift Policy
      STOP IMMEDIATELY if:
      - Any file outside `packages/cli/src/lint.ts` and `packages/cli/test/lint.test.ts` needs changes.
      - A new npm dependency or change in `packages/core` is needed.
      - An existing test fails and you are tempted to weaken or delete it.

      When stopped:
      1. Do NOT run `git checkout .` or discard uncommitted work.
      2. Run `git status --short` and `git diff --stat`.
      3. Set `status: blocked`, record what extra file/change is needed and why in `.tmp-docs/progress.md`, and ask the user how to proceed.

      ## Completion
      1. Set `status: done` on `m0-001` in `.tmp-docs/milestone-m0.tasks.yaml`.
      2. Mark `ac-1` and `ac-2` as `passes: true` in `.tmp-docs/milestones.yaml`.
      3. Append a 2–3 line entry to `.tmp-docs/progress.md`.
      4. Commit with `feat(cli): warn on missing claim description in lint`.

      ## HARD RULES (REITERATED)
      - ONLY touch the 2 listed files (plus `.tmp-docs/` status updates).
      - Never modify or weaken tests to force a pass.
      - Never skip the scope check or validation commands.

    validation:
      commands:
        - pnpm --filter @krudo/cli exec vitest run test/lint.test.ts
        - pnpm typecheck
        - pnpm lint
        - pnpm format:check
        - git status --short && git diff --name-only
      expected_output: 'All lint tests pass, 0 typecheck/lint/format errors, only 2 planned files modified'
      failure_handling: 'STOP. Fix the implementation (not the tests). Do not commit or advance until green.'
```

## Why This Task Resists Drift

- **Vertical slice at a real seam:** Tests one observable behavior through `assess()` rather than mocking internals or splitting types from logic.
- **Tiny blast radius:** Touches 2 files, completes inside one focused context window, and ends in one clean commit.
- **Grounded style anchors:** Points directly to real `krudo` files and line ranges so the coding agent matches Effect, Vitest, and JSDoc conventions without guessing.
- **Mechanical scope verification:** Checks `git status --short && git diff --name-only` before committing instead of relying on prose alone.
- **Safe escalation:** Stops and logs blockers in `.tmp-docs/progress.md` rather than running destructive `git checkout .` or writing outside `.tmp-docs/`.
- **Persistent state:** Tracks `status` per task, `passes` per acceptance criterion, and commit history in `.tmp-docs/progress.md` for clean session restarts.
