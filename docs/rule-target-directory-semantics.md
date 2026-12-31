# Rule target: a directory and what is under it

## Purpose

A rule's target must name "a directory and what is under it" in one form. A mixed Go and TypeScript repository places both a package directory (`internal/storage`) and a file (`internal/storage/store.ts`); one target `dir/**` covers both — the directory and what is under it — in both forms the resolvers place. This document is the contract any surface syntax must satisfy, in krudo and plainer-code alike. Tracked in [validkeys/krudo#29](https://github.com/validkeys/krudo/issues/29).

## The two forms

The Go resolver places a package directory: `internal/storage`. TypeScript, Python and a Java class import place a file: `internal/storage/store.ts`. One rule, one target, both forms.

## Invariants

- **Syntax-agnostic.** The cases below hold whatever surface syntax wins.
- **One rules file reads the same in both tools.** krudo ports plainer-code's matcher, it does not fork it; the decision is made upstream first and krudo follows.
- **Additive.** Existing two-target rules keep working; nothing breaks on upgrade.

## The cases

- **Match — directory form:** `internal/storage`
- **Match — file form:** `internal/storage/store.ts`
- **Match — nested file form:** `internal/storage/sub/deep.ts` (recursive)
- **No match — sibling directory:** `internal/cache`
- **No match — parent directory:** `internal`
- **No match — unrelated path:** `cmd/server/main.go`

The cases hold for the path as placed by the resolver: when the Go form arrives as a full import path (`github.com/validkeys/plainer-code/internal/storage`), the target still matches it as a segment-aligned suffix.

## What Phase 2 confirmed

The upstream matcher is `matchGlobPath` in `internal/audit/glob.go`. It splits a pattern into `/`-separated segments; `*` and `?` match within one segment; `**` spans zero or more segments; matching is anchored at both ends, and the pattern may also match any segment-aligned suffix of the path. krudo ports it as `matchGlobPath` in `packages/cli/src/archrules.ts`, from commit bb5123b75c9931487560b53d87086fd0e8e227ab (2026-12-15), the commit `glob.go` was last touched at.

Verification against the six cases above found the contract already satisfied with one target `dir/**`: `**` consumes zero or more segments, so `internal/storage/**` matches the bare directory, every file under it, and every nested file, and none of the negative cases. Upstream behaves identically — the port is faithful. The two-target claim in the issue was written before the port existed; this document flagged it for confirmation when it landed, and the confirmation closed it.

One difference between the two forms remains, and it behaves identically in both tools: a `dir/**` target against a full import path naming the bare directory (`github.com/validkeys/plainer-code/internal/storage`) does not match, where the bare target does. It is no divergence between krudo and plainer-code, so a rules file still reads the same in both; the question stays owned by [validkeys/plainer-code#109](https://github.com/validkeys/plainer-code/issues/109).

## Phase 2, done

Phase 2 delivered with no matcher change. The port was verified against the cases above and plainer-code's own test-suite cases rather than re-written — it landed in commit 74b7616 (2026-12-22) — and the one-target contract is pinned by the mixed-language test in `packages/cli/test/archrules.test.ts`, whose backward-compatibility assertions prove existing two-target rules still work. The CLI README's "krudo rule lint" section teaches the one-target form, the plainer-code version pairing, the silent version-mismatch risk and the one form `dir/**` does not match, and the rule lint help text teaches the one-target form, so the two-target workaround is gone from every place it was documented.
