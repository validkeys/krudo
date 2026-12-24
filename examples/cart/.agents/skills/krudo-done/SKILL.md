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
6. **Browser claims use data-testid selectors** Find them by reading the application template source. Use `[data-testid="..."]` in observe blocks, not bare id or CSS class selectors.
7. **Role selector before testid.** Reach an element by its semantic role and accessible name first — `getByRole("button", { name: "..." })`, `getByRole("textbox", { name: "..." })`. Fall back to `[data-testid="..."]` only when no semantic role exists (charts, custom loading states, entity-scoped rows with no unique accessible name). Never use CSS class or bare element selectors.
8. **Define locators once.** A selector string that appears in both `act` and `observe` belongs in a named constant or helper at the top of the file, not reconstructed inline in each block. Duplication means two places to update when the DOM changes.
9. **Extract repeated interactions.** A sequence of two or more steps that appears in more than one claim's `act` belongs in a named helper, named after user intent ("addProductToCart", "signInAs") — not after the mechanics ("clickButton"). Keep helpers beside the claims that use them, in a shared `helpers/` file under the krudo directory.

## Before stopping

1. Run `krudo done`.
2. When it passes, stop.
3. When it does not pass, read the reasons it prints.
4. Fix the code — never a claim.
5. Ask again.
