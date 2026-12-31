<!-- krudo:pointer:begin -->

## krudo

krudo is how this project tests: the user agrees the requirements, krudo writes the claims, and `krudo done` says when they hold.

Start every piece of work with `krudo brief "<text>"` — even when the feature looks already built: the brief finds the goalposts that already cover the task — and write no code until the user has agreed the requirements and the tests. The `krudo-brief` skill has the steps.

To check work in progress, ask krudo: `krudo review` says whether it is on course, `krudo done` whether it is finished. `krudo gaps` names the situations not claimed yet, for a feature, a brief or the whole product. `krudo review` answers for an open brief.

**Prefer the krudo MCP tools over the CLI.** The MCP server is already connected — use it for every krudo action. The `next` field in every MCP response tells you exactly what to do next; follow it rather than reasoning from the claims list yourself.

- Read `krudo/AGENTS.md` before writing or judging tests.

<!-- krudo:pointer:end -->
