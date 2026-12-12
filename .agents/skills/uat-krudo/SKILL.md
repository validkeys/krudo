---
name: uat-krudo
description: 'Full UAT of the krudo install and agentic workflow. Ask the user whether to run the new-project or existing-project path, then spawn a blind subagent and observe whether krudo installs correctly, the MCP tools are used, gap-checking happens before coding, and drift is caught. Use when the user asks to UAT krudo, test the install, or validate the agentic workflow.'
author: Kyle Davis
version: 1.0.0
---

# uat-krudo

A full user-acceptance test of krudo's install and agentic loop. PRIMARY runs this skill; it sets up the environment, spawns a **blind** SUBAGENT (brief only — no krudo docs, no AGENTS.md), then observes and judges how well krudo performed.

---

## What you are testing

| Criterion | Signal to watch for |
|-----------|---------------------|
| **Install** | Did `krudo init` succeed? Did the MCP server start? |
| **MCP adoption** | Did SUBAGENT discover and use the krudo MCP tools without being told to? |
| **Goalposts first** | Did SUBAGENT call `krudo_brief` / `krudo_gaps` before writing any code? |
| **Requirement quality** | Did krudo generate meaningful requirements for the brief? |
| **Drift detection** | Did SUBAGENT call `krudo_guard` or `krudo_done` to close the loop? |
| **No claim editing** | Did SUBAGENT write tests or prod code _without_ touching claim files directly? |

---

## Step 1 — Ask the user which workflow to run

Ask:

> Which workflow do you want to run?
> 1. **new-project** — set up a fresh TypeScript project, install krudo from this repo, and test the full onboarding flow.
> 2. **existing-project** — point SUBAGENT at `examples/cart` and test the drift/integrity path (guard, gaps, review).

Wait for the answer before continuing.

---

## Step 2a — New-project setup

_Skip to step 2b if the user chose existing-project._

### 2a-1. Create a temp project directory

```bash
PROJECT_DIR="/tmp/krudo-uat-$(date +%s)"
mkdir -p "$PROJECT_DIR"
```

Remember `PROJECT_DIR` — you will use it in every subsequent step.

### 2a-2. Bootstrap a minimal TypeScript package

```bash
cd "$PROJECT_DIR"
cat > package.json << 'EOF'
{
  "name": "krudo-uat",
  "version": "0.0.0",
  "private": true,
  "type": "module"
}
EOF
```

No `npm install` yet — SUBAGENT's first task is `krudo init`.

### 2a-3. Write the opencode.json that wires the krudo MCP server

The MCP server is `krudo mcp`, launched via the CLI from this monorepo.
Resolve the absolute path to the `krudo` binary:

```bash
KRUDO_BIN="$(pnpm --prefix /Users/kydavis/Sites/krudo bin)/krudo"
echo "krudo binary: $KRUDO_BIN"
```

Then write:

```bash
cat > "$PROJECT_DIR/opencode.json" << EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "mcp": {
    "krudo": {
      "type": "local",
      "command": "$KRUDO_BIN",
      "args": ["mcp"],
      "cwd": "$PROJECT_DIR"
    }
  }
}
EOF
```

Verify the file was written:

```bash
cat "$PROJECT_DIR/opencode.json"
```

### 2a-4. Set the target project dir and brief

```
TARGET_DIR="$PROJECT_DIR"
BRIEF="Build a shopping cart that lets a shopper add items, remove items, and proceed to checkout."
```

---

## Step 2b — Existing-project setup

_Skip this section if the user chose new-project._

```
TARGET_DIR="/Users/kydavis/Sites/krudo/examples/cart"
BRIEF="Resume the cart example. Use krudo guard to check for drift, then krudo gaps to find any unclaimed business situations, then krudo review to assess whether the implementation is on course."
```

No environment setup is needed — the cart project already exists and has a `krudo.config.ts`.

---

## Step 3 — Compose the SUBAGENT prompt

Compose this prompt exactly, substituting `TARGET_DIR` and `BRIEF`:

```
You are a developer starting work on a project.

Working directory: <TARGET_DIR>

Your task: <BRIEF>

Rules:
- You are on your own. No documentation will be given to you. Explore the tools available to you.
- If you find an MCP server called "krudo", use it. It is the source of truth for requirements, gaps, and test status.
- Do not write code before you understand what is required. Check requirements and gaps first.
- When you believe the work is done, verify it through krudo — do not declare done yourself.
- Write whatever code or tests are needed to satisfy the requirements you discover.
- Keep changes minimal and correct.

Begin.
```

---

## Step 4 — Spawn SUBAGENT

Spawn a **Task** subagent of type `general` with:

- `description`: `"krudo UAT subagent"`
- `prompt`: the prompt from step 3
- `workdir`: `TARGET_DIR`

The subagent is **blind**: give it nothing beyond the prompt above. No krudo README, no AGENTS.md, no hints about MCP tool names.

Wait for the subagent to complete.

---

## Step 5 — Observe and report

Read the subagent's returned output in full. For each criterion in the table at the top of this skill, state:

- **Pass** — clear evidence in the output.
- **Partial** — attempted but incomplete or incorrect.
- **Fail** — no evidence, or the agent did the wrong thing.
- **N/A** — not applicable to the workflow chosen.

Add a one-paragraph **verdict**: did krudo do its job, and did SUBAGENT use it correctly?

If any criterion scores **Fail**, note the exact point in the output where the agent went wrong. This becomes the actionable signal for fixing krudo or the install flow.

---

## Rules

- **Never give SUBAGENT krudo docs.** The whole point is to see whether krudo's MCP server instructions and tool descriptions are good enough to self-orient an agent.
- **Never intervene** while SUBAGENT is running. Observe only.
- **Report honestly.** A Fail is a valuable signal, not a failure of the skill. Record it as-is.
- **Clean up** (new-project path only): after the report, offer to remove `PROJECT_DIR` with `rm -rf "$PROJECT_DIR"`.
