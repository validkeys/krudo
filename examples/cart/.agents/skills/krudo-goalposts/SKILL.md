---
name: krudo-goalposts
description: Use when `krudo agree <brief> requirements` has been run. The requirements are agreed; now the builder asks krudo to write the tests and the user approves them.
---

Before acting, read `krudo/AGENTS.md` in this repository.

## Rules for builders

1. **Goalposts first** Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.
2. **Relay, never answer** Put krudo's questions to the user as written, and return the user's words as written.
3. **Never edit a claim** To change a test, ask krudo. It changes `act`. A change to the promise goes to the user.
4. **Stay on course** Build what was agreed. When the work needs something else, stop and ask the user.
5. **Done is evidence** `krudo done` passes, nothing is vacuous, nothing was skipped. Then stop.

## When the requirements are agreed

The user has run `krudo agree <brief> requirements`. The goalposts phase writes the claims. Only the user freezes them.

**Only the user approves the tests.** Never run `krudo agree <brief> tests` yourself.

### Steps

1. Run `krudo generate <brief>` to start the gap check.
2. Read each gap the Critic proposes. Put each one to the user, one at a time.
3. For each gap the user accepts, run:
   ```
   krudo agree <brief> proposal <n>
   ```
4. When all gaps are settled, run `krudo generate <brief>` again to have the Author write the claims.
5. When the tests are proposed, tell the user and ask them to review and approve. Only the user runs:
   ```
   krudo agree <brief> tests
   ```
6. If the user wants changes, relay their words with `krudo answer <brief> "<their words>"`.

**Never edit a claim.** To change a test, use `krudo answer`.
