# Before / After: Turning a Drift-Prone Task into Vertical Slices

This example shows how to turn an oversized, vague task (or a horizontal *types → logic → tests* split) into small, vertical-slice `krudo` tasks.

## Before: Drift-Prone Task

```yaml
tasks:
  - id: m0-001
    title: 'Add JSON output flag to krudo lint'
    estimated_minutes: 150
    files_touched:
      - packages/cli/src/
      - packages/cli/test/
    instructions: |
      Add a --json flag to krudo lint so CI tools can parse lint results.
      Don't break existing text output.
      Don't add new dependencies.
      Write thorough tests and refactor formatters if they look messy.
    drift_policy: 'Stop if other files are needed. Run git checkout . and report.'
```

### Why This Drifts

1. **Oversized and open-ended:** Combines CLI flag parsing, formatting logic, exit-code handling, and an invitation to "refactor formatters if they look messy."
2. **Vague file boundaries:** `packages/cli/src/` and `packages/cli/test/` allow touching dozens of files without triggering a stop.
3. **No style anchors or seams:** The agent has to guess how other CLI commands parse flags and format JSON output.
4. **No mechanical checks or progress state:** Nothing verifies `git diff --name-only`, there is no `status` / `passes` tracking, and `git checkout .` risks wiping valid uncommitted progress.
5. **No mapping to acceptance criteria:** Easy to implement the happy path and forget error exit codes or invalid flags.

---

## After: Small Vertical Slices

Instead of splitting horizontally (*types task → formatter task → test task*), split into **two small vertical slices**, each delivering one observable behavior verified through a real public seam.

### Slice 1: Format lint report as JSON through `format()`

```yaml
tasks:
  - id: m0-001
    title: 'Support json output format in lint format()'
    status: pending
    dependencies: []
    acceptance_criteria: [ac-1]

    files:
      create: []
      modify:
        - packages/cli/src/lint.ts
        - packages/cli/test/lint.test.ts
      do_not_touch:
        - packages/core/**

    style_anchors:
      - path: packages/cli/src/lint.ts
        lines: '39-55'
        note: 'Report interface and existing formatting style'
      - path: packages/cli/test/lint.test.ts
        lines: '23-60'
        note: 'Fixture builders and assertions using @effect/vitest'

    instructions: |
      ## CRITICAL CONSTRAINTS
      - Touch ONLY `packages/cli/src/lint.ts` and `packages/cli/test/lint.test.ts`.
      - ONLY use built-in JSON serialization and existing workspace packages.
      - Follow `/tdd`: red test through `format()` first, minimal implementation to pass; defer cleanup to `m-review`.

      ## Style Anchors (Read Before Writing Code)
      - `packages/cli/src/lint.ts:39-55`
      - `packages/cli/test/lint.test.ts:23-60`

      ## Vertical Slice Steps
      1. Read `format()` in `packages/cli/src/lint.ts` and its tests in `packages/cli/test/lint.test.ts`.
      2. Write a failing test asserting `format(report, { json: true })` returns valid JSON containing `results`, `warnings`, and `errors`.
      3. Confirm the test fails, then implement JSON formatting in `format()` while keeping default text output unchanged.
      4. Run all validation commands and the mechanical scope check.

      ## Mechanical Scope Check (Before Committing)
      Run `git status --short && git diff --name-only` and confirm only the 2 listed files changed (excluding `.tmp-docs/`).

      ## Drift Policy
      STOP if any other file or dependency is needed. Do NOT run `git checkout .`. Set `status: blocked`, log details in `.tmp-docs/progress.md`, and ask the user.

      ## Completion
      Mark `m0-001` as `status: done`, mark `ac-1` as `passes: true`, log in `.tmp-docs/progress.md`, and commit with `feat(cli): add json formatting to lint report`.

      ## HARD RULES (REITERATED)
      - ONLY touch the 2 listed files (plus `.tmp-docs/`).
      - Never weaken existing text-output tests.

    validation:
      commands:
        - pnpm --filter @krudo/cli exec vitest run test/lint.test.ts
        - pnpm typecheck
        - pnpm lint
        - pnpm format:check
        - git status --short && git diff --name-only
      expected_output: 'All lint tests pass, 0 typecheck/lint/format errors, only 2 planned files modified'
      failure_handling: 'STOP. Fix the implementation, not the tests.'
```

### Slice 2: Wire `--json` flag through the CLI `main()` seam

```yaml
tasks:
  - id: m0-002
    title: 'Wire --json flag in krudo lint CLI command and preserve exit codes'
    status: pending
    dependencies: [m0-001]
    acceptance_criteria: [ac-2, ac-3]

    files:
      create: []
      modify:
        - packages/cli/src/lint.ts
        - packages/cli/test/lint.test.ts
      do_not_touch:
        - packages/cli/src/command.ts

    style_anchors:
      - path: packages/cli/src/lint.ts
        lines: '1-15'
        note: 'Command flag parsing with parse() and runEffect()'
      - path: packages/cli/test/lint.test.ts
        lines: '1-25'
        note: 'Invoking CLI main() in tests'

    instructions: |
      ## CRITICAL CONSTRAINTS
      - Touch ONLY `packages/cli/src/lint.ts` and `packages/cli/test/lint.test.ts`.
      - Do NOT modify `packages/cli/src/command.ts` — use existing flag parsing helpers.
      - Follow `/tdd`: write failing CLI seam tests through `main()`, then wire the flag minimally.

      ## Style Anchors (Read Before Writing Code)
      - `packages/cli/src/lint.ts:1-15`
      - `packages/cli/test/lint.test.ts:1-25`

      ## Vertical Slice Steps
      1. Write a failing test invoking `main(['lint', workspace, '--json'])` asserting stdout parses as JSON and exit code reflects errors (non-zero when errors > 0, zero otherwise).
      2. Confirm the test fails, then wire `--json` in `lintVerb` / command handler to pass `{ json: true }` to `format()`.
      3. Run all validation commands and the mechanical scope check.

      ## Mechanical Scope Check (Before Committing)
      Run `git status --short && git diff --name-only` and confirm only the 2 listed files changed (excluding `.tmp-docs/`).

      ## Drift Policy
      STOP if `command.ts` or any unlisted file is needed. Do NOT run `git checkout .`. Set `status: blocked`, log details in `.tmp-docs/progress.md`, and ask the user.

      ## Completion
      Mark `m0-002` as `status: done`, mark `ac-2` and `ac-3` as `passes: true`, log in `.tmp-docs/progress.md`, and commit with `feat(cli): accept --json flag in krudo lint`.

      ## HARD RULES (REITERATED)
      - ONLY touch the 2 listed files (plus `.tmp-docs/`).
      - Never weaken existing tests or skip validation.

    validation:
      commands:
        - pnpm --filter @krudo/cli exec vitest run test/lint.test.ts
        - pnpm typecheck
        - pnpm lint
        - pnpm format:check
        - git status --short && git diff --name-only
      expected_output: 'All lint tests pass, 0 typecheck/lint/format errors, only 2 planned files modified'
      failure_handling: 'STOP. Fix the implementation, not the tests.'
```

## Key Takeaway

| Aspect | Before | After |
| --- | --- | --- |
| **Decomposition** | One 150-min catch-all task | Two small vertical slices, each verifiable at a real seam |
| **File Scope** | Whole directories (`packages/cli/src/`) | Exact 2-file list + explicit `do_not_touch` |
| **Drift Control** | Text warning + destructive `git checkout .` | Mechanical `git diff --name-only` check + safe stop & log in `.tmp-docs/progress.md` |
| **Refactoring** | Mixed into implementation ("refactor if messy") | Deferred to final `m-review` milestone (`/code-review`) |
| **Resumability** | None | `status` per task, `passes` per acceptance criterion, commit per slice |
