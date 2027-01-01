# Acceptance notes — issue 113

**Auto-configure `designs.sources` when a known language or tool is detected (Vite-style presets)**

Branch `issue-113`, reviewed as `git diff --merge-base main` (8 files, +383/−21).
Reviewed: 2027-01-01. Every criterion verified against the code and its proving test.

## `pnpm check` summary

| Gate          | Result                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| typecheck     | **pass** — all 9 workspace projects, `tsc --noEmit` clean                                                                             |
| lint          | **pass** — `oxlint --deny-warnings` clean                                                                                             |
| format:check  | **pass** — after one sanctioned fix inside the feature's own files (`prettier --write` on `packages/cli/src/sources.ts` and its tests) |
| test          | **1841 passed / 1 failed** — the 1 failure is pre-existing and outside this feature (see Known gaps)                                   |

The full suite: `Test Files 1 failed | 88 passed | 1 skipped (90)` — the one failed file is
`packages/cli/test/change.test.ts`, which fails identically on the clean tree (verified twice by
`git stash`), so it is **reported, not patched**: it is outside this feature's files.

## Acceptance criteria

- [x] **`defineConfig` with `sources: 'auto'` compiles** — pass.
      `packages/core/src/config.ts` adds `export type DesignSources = EvidenceSources | 'auto'` and widens
      `KrudoConfig.designs.sources` to it; JSDoc documents both forms and keeps the "Unset: … `unverified`,
      never clean" sentence. Proven by `packages/core/test/config.test.ts` §5d
      ("defineConfig accepts designs.sources: 'auto', and the explicit form still passes through") and by
      `pnpm typecheck` being clean across the monorepo.

- [x] **`sourcesOf` returns `{ ok: 'auto' }` synchronously** — pass.
      `packages/cli/src/sources.ts`: `SourcesOfAnswer = SourcesAllowed | { readonly ok: 'auto' }` (SourcesAllowed
      stays a two-branch union); `if (named === 'auto') return { ok: 'auto' }` sits before the `isRecord` guard;
      the not-an-object refusal now ends "…, or 'auto' to detect automatically".
      Proven by `packages/cli/test/sources.test.ts` "designs.sources in krudo.config.ts" →
      "sources: 'auto' is no source but the sentinel, for the caller to resolve" (exact `{ ok: 'auto' }`) and
      "another string for sources is refused, and 'auto' is named as the alternative".

- [x] **`resolveAutoSources`: `tsconfig.json` + `typescript-language-server` → agentLsp `--stdio`** — pass.
      Proven by sources.test.ts "sources: 'auto' (issue 113)" → "a tsconfig.json with typescript-language-server
      available configures the TS language server" (`{ kind: 'agentLsp', source: { command:
      'typescript-language-server', args: ['--stdio'] } }`).

- [x] **`resolveAutoSources`: `go.mod` + `gopls` → agentLsp gopls** — pass.
      Proven by "a go.mod with gopls available configures gopls" (`{ kind: 'agentLsp', source: { command:
      'gopls' } }`, no args).

- [x] **Both languages → ONE agentLsp with `['go:gopls', 'typescript:typescript-language-server,--stdio']`** — pass.
      Proven by "a polyglot root configures ONE language server for both languages" (a single `agentLsp` entry,
      no second source). "an available codebase-memory-mcp adds the graph, after the language server" pins the
      precedence (agentLsp before codebaseMemory).

- [x] **Nothing detected → `{ ok: true, sources: [] }` plus one stderr diagnostic** — pass.
      Proven by "nothing detected is no source, and one diagnostic names the root and what was checked"
      (`console.error` spied: called exactly once; the line names the root and `tsconfig.json`, `go.mod`,
      `codebase-memory-mcp`). Probe failures are swallowed: an unreadable root answers like the empty case.

- [x] **`prepareRoot` resolves the sentinel** — pass.
      `packages/cli/src/prepared.ts`: after `sourcesOf`, `if (sources.ok === 'auto') sources = await
      resolveAutoSources(root)`. Proven by sources.test.ts "prepareRoot resolves sources: 'auto' into the
      detected sources of the root" (`configured` equals the detected agentLsp), with guard-rails
      "prepareRoot passes an explicit sources through unchanged" and "prepareRoot refuses a sources it cannot
      read, naming 'auto' as the alternative".

- [x] **`evidencesource.ts`'s `prepare()` resolves the sentinel** — pass.
      Same guard shape as `prepareRoot`. Proven by `packages/cli/test/evidencesource.test.ts`
      "sources: 'auto' (issue 113)" → "evidence search asks the source that auto detection configured, so the
      verb got past resolution" (the detected language server is genuinely asked: `failed` names `agent-lsp`,
      unverified reason "no source answered: agent-lsp did not answer").

- [x] **`SOURCE_HINT` names `sources: 'auto'` first** — pass.
      `SOURCE_HINT` now reads "Set designs.sources: 'auto' in krudo.config.ts to detect a source from the
      project; or configure one explicitly: …; with both, the language server wins a disagreement."
      `SOURCE_CONFIG`'s explicit-form text is intact. Proven by evidencesource.test.ts "evidence search on a
      root where nothing is detected answers with the hint that names sources: 'auto' first" and by the updated
      equality in "without a source the answer is unverified…", which pins the full new hint.

- [x] **Explicit `EvidenceSources` unaffected** — pass.
      `EvidenceSources`, `EvidenceSource` and `evidenceSourceNames` are unchanged in core. Explicit configs pass
      through everywhere: core §5d asserts the explicit object round-trips; sources.test.ts asserts
      `prepareRoot` passes it through unchanged; the whole pre-existing explicit-source suites
      (`krudoconfig.test.ts` reads an explicit object — its one line now compares the whole object instead of
      destructuring the widened union — and every `configure({ lsp, graph })` test in evidencesource.test.ts)
      pass untouched.

- [x] **`clearAutoSourcesCache` exported and used in tests** — pass.
      Exported from `packages/cli/src/sources.ts` (JSDoc notes it is for tests); the per-root cache holds
      promises so concurrent callers await one probe. Proven by sources.test.ts "the answer is cached per root,
      and clearAutoSourcesCache makes the next call probe again" (delete `tsconfig.json`, cached answer survives;
      after a clear, the probe re-runs), and it runs in the auto describe's `afterEach` and in
      evidencesource.test.ts's shared `afterEach`.

## Known gaps

1. **Pre-existing, unrelated failure in `pnpm check` — FIXED after review.** `packages/cli/test/change.test.ts`
   ("C13: the blocking gates run with no model…") asserted `openedAt: expect.stringMatching(/^2026-/)`; the machine
   clock rolled into 2027, so the year assertion failed (reproducing identically on the clean tree, verified by
   `git stash` twice — unrelated to this feature). Fixed post-acceptance in commit `400dcb6`
   ("test: openedAt matches the shape of a timestamp, not the year 2026"): the matcher is now
   `/^\d{4}-\d{2}-\d{2}T/`, the file's own suite passes (45/45), and a full `pnpm check` after it is green.
2. **Test-only PATH scoping.** This machine has real `gopls` (`~/go/bin`) and `codebase-memory-mcp`
   (`~/.local/bin`) on `PATH`. The auto tests therefore scope `PATH` to the scratch root's own `.bin`
   (`resolveInRoot`/`inRootPath` in sources.test.ts, `withRootBin` in evidencesource.test.ts) so detection is
   deterministic on any machine. Production code needed no change for this.
3. **Detection requires marker AND tool.** A `tsconfig.json` without a runnable `typescript-language-server`
   (and a `go.mod` without `gopls`) configures nothing — by design ("a go.mod without gopls anywhere configures
   no source for go").
4. **Deliberate deviation from the m2 task text (documented in the commits).** The literal
   `return await resolveAutoSources(root)` cannot satisfy the callers' return contracts
   (`{ ok: true } & Prepared` / `ready`), so both call sites resolve-and-continue
   (`sources = await resolveAutoSources(root)`) while keeping the task's guard placement and order.
5. **Scope of auto detection today:** TypeScript (`tsconfig.json`), Go (`go.mod`) and codebase-memory-mcp.
   Other languages/tools are future work; an unknown tool on `PATH` alone configures nothing.

## Verdict

**Accept.** Every acceptance criterion of issue 113 is implemented and proven by a named test, and `pnpm check`
is green across the worktree after the year-agnostic `openedAt` fix.

## Code review (inline, standards + spec) — outcome

Reviewed 2027-01-01 as `git diff --merge-base main` (10 files, +503/−21) against the issue body, the triage
solution comment, and the repo conventions in `AGENTS.md`/`CONTRIBUTING.md`.

**Standards — hard violations: none.**
- Package boundaries respected: core holds the type widening only; all behaviour lives in the CLI package.
- Every relative import ends in `.js`; every export added (`DesignSources`, `SourcesOfAnswer`,
  `resolveAutoSources`, `clearAutoSourcesCache`) carries full-sentence JSDoc; inline comments say why.
- The stderr diagnostic follows the `[krudo]` one-line house style; `SourcesAllowed` itself stays a two-branch
  union as the solution required; no subprocess is spawned anywhere; no new dependencies.
- Minimal-change check: the only out-of-feature file touched is `change.test.ts`, a one-line year-bomb fix in a
  separate commit, forced by `pnpm check` and unrelated to the feature (proven on the clean tree).

**Spec (issue body + solution comment) — findings: none.** All ten acceptance criteria of the solution comment
are met, including the polyglot single-`agentLsp` args form, the stderr diagnostic on nothing-detected, the
per-root promise cache with a test-only clear, both call sites, and `SOURCE_HINT` leading with `sources: 'auto'`.

**Judgement-call smells (noted, not remediated — none rise to a violation):**
1. `fakeBin`/`withRootBin` test helpers are duplicated across `sources.test.ts` and `evidencesource.test.ts`;
   consistent with the repo's existing file-local helper style (`scratch` vs `scratch2`).
2. The unverified-evidence hints inside `change.ts` still name only the explicit source forms; the solution
   scoped hint changes to `SOURCE_HINT` alone, so they were left alone.
3. The `prepareRoot` import in `sources.test.ts` sits one slot off alphabetical order; lint is clean.

**Result: review passed — no hard violations, no spec gaps; the smells above are recorded as accepted.**
