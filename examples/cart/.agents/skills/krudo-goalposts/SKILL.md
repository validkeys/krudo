---
name: krudo-goalposts
description: Use when `krudo brief agree <brief> requirements` has been run. The requirements are agreed; now the builder asks krudo to write the tests and the user approves them.
---

Before acting, read `krudo/AGENTS.md` in this repository.

## Rules for builders

1. **Goalposts first** Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.
2. **Relay, never answer** Put krudo's questions to the user as written, and return the user's words as written.
3. **Never edit a claim** To change a test, ask krudo. It changes `act`. A change to the promise goes to the user.
4. **Stay on course** Build what was agreed. When the work needs something else, stop and ask the user.
5. **Done is evidence** `krudo done` passes, nothing is vacuous, nothing was skipped. Then stop.

## When the requirements are agreed

The user has run `krudo brief agree <brief> requirements`. The goalposts phase writes the claims. Only the user freezes them.

**Only the user approves the tests.** Never run `krudo brief agree <brief> tests` yourself.

### Steps

1. Run `krudo brief generate <brief>` to start the gap check. It prints the gaps the Critic proposes.
2. Walk the user through the gaps. Put each one to the user, one at a time, through your harness's built-in question UI when there is one — with two options: close it, or pass on it — and record the answer. Change nothing yet — no command runs during the walkthrough.
3. When every gap is settled, tell the user the full decision list. Only the user settles it, in one command that closes the named gaps and passes the rest over:
   ```
   krudo brief agree <brief> proposals 1,3 --pass 2,5
   ```
   Bare `proposals` closes every pending gap; with `--pass` and no numbers, it only passes the named gaps over. An optional `--reason "<why>"` records why the passed-over gaps were declined.
4. Run `krudo brief generate <brief>` again to have the Author write the claims.
5. When the tests are proposed, tell the user and ask them to review and approve. Only the user runs:
   ```
   krudo brief agree <brief> tests
   ```
6. If the user wants changes, relay their words with `krudo brief answer <brief> "<their words>"`.

**Never edit a claim.** To change a test, use `krudo brief answer`.
