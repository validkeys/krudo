---
name: krudo-build
description: Use from the moment the goalposts are frozen until the work is done. Guides the builder through healing failing tests, reviewing progress and finding gaps.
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

## While building

The goalposts are frozen (`krudo brief agree <brief> tests` has been run). Now build the feature until every claim passes.

**Never edit a claim.** Claims are the goalposts — the builder moves the code to meet them.

### When a test fails

Ask krudo what act must do now:
```
krudo claim heal <brief> <claim> [--executor <key>] [--request "<what changed>"]
```

- If krudo accepts the change, the test now passes. Continue.
- If krudo refuses and says the promise must change, tell the user. Only the user approves:
  ```
  krudo brief agree <brief> change <n>
  ```
  This is an amendment: the claims already frozen are not touched. Then run `krudo brief generate <brief>` to write the amended claim, and the user agrees the tests again with `krudo brief agree <brief> tests`.

### To check progress

Ask krudo whether the work is on course:
```
krudo brief review [<brief>]
```

Read every foul and every guard rail. Fix fouls before stopping.

### To find gaps

Ask krudo which business situations are not yet claimed, for the whole product, for one feature, or for the brief:
```
krudo claim gaps [<feature | brief>]
```

On a frozen brief the gaps are saved and closing one is an amendment: krudo writes the claim for it, the gate proves it, and only the user freezes it again. Walk the user through each gap — close it or pass on it — then have the user settle the lot in one command:
```
krudo brief agree <brief> proposals 1,3 --pass 2,5
```
Then run `krudo brief generate <brief>`, and the user agrees the tests again:
```
krudo brief agree <brief> tests
```

### Never

- Never edit a claim file by hand.
- Never add a skip, a stub or a sleep to a test.
- Never call `krudo brief agree` or `krudo claim agree` for requirements, tests or changes on behalf of the user.
