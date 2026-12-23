# Rule target: a directory and what is under it

## Purpose

A rule's target must name "a directory and what is under it" in one form. A mixed Go and TypeScript repository places both a package directory (`internal/storage`) and a file (`internal/storage/store.ts`); today one target matches one form only, so a rule needs two targets to cover both. This document is the contract any surface syntax must satisfy, in krudo and plainer-code alike. Tracked in [validkeys/krudo#29](https://github.com/validkeys/krudo/issues/29).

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

## The open question for plainer-code

The upstream matcher is `matchGlobPath` in `internal/audit/glob.go`. It splits a pattern into `/`-separated segments; `*` and `?` match within one segment; `**` spans zero or more segments; matching is anchored at both ends, and the pattern may also match any segment-aligned suffix of the path. There is no dedicated directory-and-descendants sugar today.

Under those semantics, `internal/storage/**` already matches all three positive cases and none of the negative ones, because `**` consumes zero or more segments — `internal/storage/**` matches the bare directory `internal/storage` too. So the upstream decision may be "bless and document the `dir/**` idiom as the single-target form" rather than "invent new syntax".

One discrepancy is open. The krudo side reports needing two targets (`internal/storage` and `internal/storage/**`) to cover both forms, which suggests the krudo port's anchoring or `**` handling differs from upstream. The port does not exist on krudo main yet — it is planned for `feat/rule-lint` — so this is to be confirmed when it lands.

## Phase 2 port checklist (blocked)

**Blocked.** Everything below waits on two things: the upstream decision in plainer-code, and `feat/rule-lint` landing on krudo. Neither has happened. One atomic PR carries all of it:

- **Port `matchGlobPath`** into `packages/cli/src/archrules.ts` from the cited upstream commit. The upstream commit must be merged and publicly reachable before the PR merges; cite its permalink (a release tag if one exists, otherwise the commit SHA on the default branch) in the PR description. The port passes the six cases above and the same cases as plainer-code's own test suite.
- **Add `packages/cli/test/archrules.test.ts`**: one target using the new form, three positive assertions (directory form, file form, nested file form) and at least two negative assertions (sibling directory, parent directory). The fixture is path strings passed directly to the matcher — no filesystem I/O.
- **Update the CLI README's "krudo rule lint" section**: remove the two-target workaround, show the single-target form, document the minimum upstream version or commit it pairs with, and state the silent version-mismatch risk — a rules file using the new form against an older matcher produces wrong results with no error, so both tools must be upgraded together.
- **Confirm backward compatibility**: existing two-target rules still work. The workaround becomes redundant, not broken.
