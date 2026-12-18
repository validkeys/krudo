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

## While building

The goalposts are frozen (`krudo brief agree <brief> tests` has been run). Now build the feature until every claim passes.

**Never edit a claim.** Claims are the goalposts — the builder moves the code to meet them.

### When a test fails

Ask krudo what act must do now:
```
krudo heal <brief> <claim> [--executor <key>] [--request "<what changed>"]
```

- If krudo accepts the change, the test now passes. Continue.
- If krudo refuses and says the promise must change, tell the user. Only the user approves:
  ```
  krudo brief agree <brief> change <n>
  ```
  Then run `krudo brief generate <brief>` to rewrite the claim.

### To check progress

Ask krudo whether the work is on course:
```
krudo review [<brief>]
```

Read every foul and every guard rail. Fix fouls before stopping.

### To find gaps

Ask krudo which business situations are not yet claimed, for the whole product, for one feature, or for the brief:
```
krudo gaps [<feature | brief>]
```

Put each gap to the user. For each one the user accepts, run:
```
krudo brief agree <brief> proposal <n>
```

### Never

- Never edit a claim file by hand.
- Never add a skip, a stub or a sleep to a test.
- Never call `krudo brief agree` for requirements, tests or changes on behalf of the user.
