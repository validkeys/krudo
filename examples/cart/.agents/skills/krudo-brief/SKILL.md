---
name: krudo-brief
description: Use when the user brings work to do — a new feature, a bug fix or a change. Opens a brief and runs the Analyst, then relays questions and answers until the user agrees the requirements.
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

## When a piece of work arrives

The user typed a brief — a new feature, a bug fix or a change. Hand it to krudo, relay what comes back, and stop where only the user can go on.

**Only the user agrees.** Never run `krudo brief agree` or `krudo claim agree` yourself.

**How to relay a question:** when your harness has a built-in question UI with options, put the question through it — krudo's options as given, the recommended one shown first or marked. One question at a time; krudo asks them one per round. Fall back to formatted text only when there is no such UI.

**A brief that already exists and is past requirements** — in gap-check, generating, proposed or frozen — is not this skill: the goalposts phase or the build is under way. Find it with `krudo brief list` and follow the krudo-goalposts skill.

**Send the task to krudo before you judge the state of the code.** Whether the goalposts exist, and whether they hold, is krudo's answer to give — not yours to guess from claim files or lock files. Step 1 is unconditional, even when the work looks already built: open the brief, and krudo tells you what is already proven and what the goalposts are. Deciding the work needs no brief is the user's call, not yours. Only when krudo itself names a brief for this task that is past requirements do you follow the krudo-goalposts skill instead.

### Steps

1. Send the whole brief to krudo with `krudo brief "<text>"` (or `--file=<path>`).
2. Read the requirements and open questions krudo prints.
3. Put every question to the user **as written**, with its options. A question's options come with krudo's recommendation marked; say which one krudo recommends. The user answers with an option or in their own words.
4. Return the user's words **as written** with `krudo brief answer <brief> "<their words>"`.
5. Repeat steps 2-4 until there are no more open questions.
6. Tell the user the requirements list and ask them to agree it. Only the user runs:
   ```
   krudo brief agree <brief> requirements
   ```
