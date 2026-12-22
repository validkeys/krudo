---
name: krudo-brief
description: Use when the user brings work to do — a new feature, a bug fix or a change. Opens a brief and runs the Analyst, then relays questions and answers until the user agrees the requirements. Also use when the user asks to extract requirements from existing code.
---

Before acting, read `krudo/AGENTS.md` in this repository.

## Rules for builders

1. **Goalposts first** Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.
2. **Relay, never answer** Put krudo's questions to the user as written, and return the user's words as written.
3. **Never edit a claim** To change a test, ask krudo. It changes `act`. A change to the promise goes to the user.
4. **Stay on course** Build what was agreed. When the work needs something else, stop and ask the user.
5. **Done is evidence** `krudo done` passes, nothing is vacuous, nothing was skipped. Then stop.

## When a piece of work arrives

The user typed a brief — a new feature, a bug fix or a change. Hand it to krudo, relay what comes back, and stop where only the user can go on.

**Only the user agrees.** Never run `krudo brief agree` or `krudo claim agree` yourself.

**How to relay a question:** when your harness has a built-in question UI with options, put the question through it — krudo's options as given, the recommended one shown first or marked. One question at a time; krudo asks them one per round. Fall back to formatted text only when there is no such UI.

**A brief that already exists and is past requirements** — in gap-check, generating, proposed or frozen — is not this skill: the goalposts phase or the build is under way. Find it with `krudo brief list` and follow the krudo-goalposts skill.

### Steps

1. Send the whole brief to krudo with `krudo brief "<text>"` (or `--file=<path>`).
2. Read the requirements and open questions krudo prints.
3. Put every question to the user **as written**. Do not rephrase or answer for them.
4. Return the user's words **as written** with `krudo brief answer <brief> "<their words>"`.
5. Repeat steps 2-4 until there are no more open questions.
6. Tell the user the requirements list and ask them to agree it. Only the user runs:
   ```
   krudo brief agree <brief> requirements
   ```

## When asked to extract requirements from existing code

Use `krudo brief from-code` instead of `krudo brief "<text>"`. This runs the
Archaeologist — a role that reads source files and extracts what they already
do as requirements, without a conversation.

### How to pick the right files

**Always use `--entry` when you can identify an entrypoint.**

An entrypoint is the file that ties a feature together: a route handler, a
server file, a controller, a command handler. `--entry` traces the import
graph from that file (BFS) so the Archaeologist sees the entrypoint and
everything it depends on — the same files you would open if asked to explain
the feature yourself.

To find the entrypoint:
1. Read the code map or the directory listing.
2. Look for files that declare HTTP routes, CLI commands, or service
   interfaces — these are where features begin.
3. Pass that file as `--entry`.

```bash
# Trace from the HTTP layer — reads http.ts, pages.ts, domain.ts, db.ts
krudo brief from-code --entry src/http.ts

# Narrow to a specific feature with a hint
krudo brief from-code --entry src/http.ts --feature "Cart summary"

# Multiple entrypoints
krudo brief from-code --entry src/http.ts --entry src/worker.ts
```

**Use `--files` only when you know the exact files and need no traversal.**

```bash
krudo brief from-code --files src/http.ts --files src/pages.ts
```

**Never run `krudo brief from-code` without `--entry` or `--files`** unless
the whole codebase is small (fewer than 5 source files). Without them, only
the first 5 alphabetical files are read, which is rarely the right set.

### Steps

1. Identify the entrypoint file for the area being extracted.
2. Run `krudo brief from-code --entry <file> [--feature "<name>"]`.
3. Read the requirements krudo prints.
4. Tell the user the requirements list and ask them to agree it. Only the user runs:
   ```
   krudo brief agree <brief> requirements
   ```
5. Once agreed, run `krudo brief generate <brief>` to write the claims and tests.
