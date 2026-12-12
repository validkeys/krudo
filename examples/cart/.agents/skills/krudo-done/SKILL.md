---
name: krudo-done
description: Use before stopping any piece of work. Run `krudo done` and stop only when it passes.
---

Before acting, read `krudo/AGENTS.md` in this repository.

## Rules for builders

1. **Goalposts first** Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.
2. **Relay, never answer** Put krudo's questions to the user as written, and return the user's words as written.
3. **Never edit a claim** To change a test, ask krudo. It changes `act`. A change to the promise goes to the user.
4. **Stay on course** Build what was agreed. When the work needs something else, stop and ask the user.
5. **Done is evidence** `krudo done` passes, nothing is vacuous, nothing was skipped. Then stop.

## Before stopping

1. Run `krudo done`.
2. When it passes, stop.
3. When it does not pass, read the reasons it prints.
4. Fix the code — never a claim.
5. Ask again.
