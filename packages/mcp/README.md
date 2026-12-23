# @krudo/mcp

The second door: the krudo tools over stdio, into the same krudo commands.

```sh
pnpm add -D @krudo/mcp
```

## What it does

A harness whose agent works better with tools than with a shell gets the same
verbs through this package. `krudo mcp` hands the verbs in; nothing here
depends on any other krudo package. Transport and schemas only.

## The tools

| Tool                    | What it does                                    | Reads only |
| ----------------------- | ----------------------------------------------- | ---------- |
| `krudo_claim_next`      | What should I implement next?                   | ✓          |
| `krudo_claims`          | List what the product claims                    | ✓          |
| `krudo_brief`           | Open a brief from the user's words              |            |
| `krudo_brief_from_code` | Extract requirements from existing code         |            |
| `krudo_briefs`          | Where were we?                                  | ✓          |
| `krudo_answer`          | Send the user's words back to the Analyst       |            |
| `krudo_agree`           | The user agrees requirements, tests or a change |            |
| `krudo_generate`        | Write tests from the agreed requirements        |            |
| `krudo_heal`            | Change act in one failing test                  |            |
| `krudo_review`          | Am I on course?                                 | ✓          |
| `krudo_gaps`            | Any gaps?                                       |            |
| `krudo_done`            | Am I done?                                      | ✓          |
| `krudo_ai_check`        | Are the testing rules complete?                 | ✓          |
| `krudo_ai_setup_rules`  | Write the testing rules with the user           |            |
| `krudo_examples`        | Example claims                                  | ✓          |

Tools that only read carry `readOnlyHint: true`; the others say
`readOnlyHint: false`. `krudo_gaps` is not read-only: on a brief whose
requirements are all agreed, it saves the gaps as pending proposals on the
brief. `krudo_brief` is not idempotent: each call opens a new brief.

## The instructions

The instructions the client receives after connecting open with two lines on
what krudo is and where to start, so that an agent who has never seen krudo
knows to begin with a brief:

```text
krudo is how this project tests: the user agrees the requirements, krudo writes the claims, and krudo_done says when they hold.
Start every piece of work with krudo_brief before writing any code, and wait for the user to agree the requirements and the tests.
```

Then come the five rules for builders, from the same source as the skills:

1. **Goalposts first** — Send the brief to krudo before implementing. The user
   agrees the requirements and the tests. They are the goalposts.
2. **Relay, never answer** — Put krudo's questions to the user as written, and
   return the user's words as written.
3. **Never edit a claim** — To change a test, ask krudo. It changes `act`. A
   change to the promise goes to the user.
4. **Stay on course** — Build what was agreed. When the work needs something
   else, stop and ask the user.
5. **Done is evidence** — `krudo done` passes, nothing is vacuous, nothing was
   skipped. Then stop.

## Only the user agrees

`krudo_agree` puts the question to the client through elicitation before
calling the verb. Only an accept (the user confirmed in the harness) goes on.
A decline, or a client that cannot be asked, answers `needsTheUser` with the
command to type in a terminal. The main agent never agrees for the user.

## `krudo_generate` returns at once

`krudo_generate` returns the current state of the brief immediately and does
not hold the connection open. A second call brings the result once the Author
has finished.

## Errors that say what to do next

An unknown or expired brief answers with an error that says so and names
`krudo brief`. A tool that could not run answers with what to do next. No
error is a silent no-op.

## Nothing listens on a port

The server speaks JSON-RPC over stdin/stdout. No TCP port is opened or bound.

## Usage

`krudo mcp` is started by the harness, not by you. `krudo init` writes the
MCP entry into the config of each agent host the project already uses. For
Claude Code that is `.mcp.json`:

```json
{
  "mcpServers": {
    "krudo": {
      "command": "npx",
      "args": ["--no-install", "krudo", "mcp"]
    }
  }
}
```

The same server goes into `opencode.json` for opencode, `.pi/mcp.json` for Pi,
`.cursor/mcp.json` for Cursor and `.gemini/settings.json` for Gemini CLI. Codex
keeps its servers in TOML, so `krudo init` prints the entry for it instead.

Run `krudo init` at the krudo root (the root of the repository) to write or update these entries.
