---
name: ticket-triage
description: 'Triage a supplied GitHub issue: read it, search the codebase for relevant context, classify frontend/backend scope, propose a grounded solution, debate it with a subagent, post the solution as a comment, swap the triage label for ready and add solutioned. If the issue lacks enough information, post clarifying questions and add the needs-info label.'
author: Kyle Davis
version: 1.0.0
---

# ticket-triage

Triage one GitHub issue end-to-end: read → search codebase → classify → propose → debate → comment → label (including `solutioned`).

**Repository requirement:** This skill must be run from the `validkeys/krudo` repository. If the current working directory is not that repo, stop and tell the user.

---

## Prerequisites

Requires the `gh` CLI to be authenticated. All GitHub operations use `gh` commands.

---

## Execution steps

Work through these steps in order. Do not skip any step.

### 1. Verify repository

Check that the working directory is the `validkeys/krudo` repository:

```bash
gh repo view --json nameWithOwner --jq .nameWithOwner
```

If the output is not `validkeys/krudo`, stop and tell the user:

> This skill must be run from the validkeys/krudo repository.

### 2. Get the issue number from the user

If the user has not supplied a GitHub issue number (e.g. `42`), stop immediately and ask:

> Which GitHub issue should I triage? (e.g. 42)

Do not proceed until you have a valid issue number.

### 3. Fetch the issue

```bash
gh issue view <NUMBER> --json number,title,body,author,labels,assignees,comments,state
```

Capture: `number`, `title`, `body`, `author` (login), `labels`, `assignees`, `state`, and all `comments`.

If the issue cannot be fetched, report the error and stop.

### 4. Assess clarity — clarify if needed

Before doing any codebase research, decide whether the issue has enough information to determine a solution. An issue is **unclear** if any of the following are true:

- The body is missing, vague, or only one sentence with no reproduction steps
- The expected vs. actual behavior is not described
- The affected area (feature, file, API route) is unspecified
- The issue could be interpreted in multiple incompatible ways

If the issue is unclear, post a clarifying comment and add the `needs-info` label, then stop (do not proceed to labelling with `solutioned`):

```bash
gh issue comment <NUMBER> --body "<comment>"
gh issue edit <NUMBER> --add-label "needs-info" --remove-label "triage"
```

Format the comment as:

```markdown
Hi @<author login>, thanks for filing this!

Before we can move forward, we need a bit more information:

1. <specific question 1>
2. <specific question 2>
   ...

Once we have this, we can get started on a solution.
```

After posting, tell the user:

> Posted clarifying questions on #<NUMBER> and added `needs-info` label. Waiting for reporter response before triaging further.

**Stop here** — do not update labels further or continue to the next steps.

### 5. Search the codebase for relevant context

Use `Bash`, `Read`, and grep to find code directly relevant to the issue. Aim to answer:

- Where in the codebase does this feature or behavior live? (files, directories)
- What functions, components, or types are involved?
- Is there any existing error handling or edge-case logic that relates to the bug/request?

Do at least **two targeted searches** before drafting a proposal. Document what you found — file paths and line numbers where relevant. This context must inform the proposal.

### 6. Classify frontend / backend scope

Analyse the title, body, labels, **and what you found in the codebase** to determine scope:

| Signal                                                                          | Scope                              |
| ------------------------------------------------------------------------------- | ---------------------------------- |
| UI, React, CSS, page, screen, component, layout, design, user-facing code       | **frontend**                       |
| API, endpoint, database, query, migration, service, background job, server code | **backend**                        |
| Both sets of signals present                                                    | **both**                           |
| Ambiguous                                                                       | use judgment; note the uncertainty |

Record the scope (frontend / backend / both) — you will need it for labelling.

### 7. Draft an initial solution proposal

Using the issue context **and** the codebase research from step 5, write a concrete solution:

- **Root cause / motivation** (one paragraph — reference specific files/functions where applicable)
- **Proposed approach** (bullet points — include specific file paths and function/type names from the actual codebase)
- **Trade-offs and risks**
- **Acceptance criteria** (how you know it is done)

Hold this proposal in memory — do not post it yet.

### 8. Adversarial debate

Spawn a subagent using the `Agent` tool with the following prompt (fill in the placeholders):

```
You are a skeptical senior engineer reviewing a proposed solution to a GitHub issue in the validkeys/krudo codebase.
Your job is to find weaknesses, hidden assumptions, and overlooked edge cases.
Be direct and specific — vague objections are not useful.

ISSUE NUMBER: #<number>
ISSUE TITLE: <title>
ISSUE BODY:
<body>

CODEBASE CONTEXT:
<files and findings from research>

PROPOSED SOLUTION:
<proposal>

Critique the solution. For each weakness or gap, suggest a concrete improvement.
Structure your response as:
1. A numbered list of objections (each with a 1-sentence fix suggestion)
2. A revised approach section if the overall strategy needs to change
```

Read the subagent's critique. Revise your proposal to address valid objections.

Repeat the debate (spawn a new subagent with the revised proposal) **up to 3 rounds**, stopping early when:

- The subagent raises no new substantive objections, **or**
- The proposal is unchanged after a round.

### 9. Post the solution as a comment

Format the final proposal using this template:

```markdown
## Proposed Solution

**Classification:** <Bug Fix | Enhancement>
**Scope:** <Frontend | Backend | Full-stack>

### Root cause / motivation

<paragraph — reference specific files/functions>

### Approach

- <specific change — include file path where known>
- ...

### Trade-offs and risks

- <item>

### Acceptance criteria

- [ ] <criterion 1>
- [ ] <criterion 2>

---

_Triaged via ticket-triage — <N> debate round(s)_
```

Post it:

```bash
gh issue comment <NUMBER> --body "<formatted comment>"
```

### 10. Update labels

Compute the new label set from the current labels:

1. Remove `triage` (if present)
2. Add `ready`
3. Add `solutioned`
4. If scope is **frontend** or **both**, add `frontend`
5. If scope is **backend** or **both**, add `backend`

Apply the label update:

```bash
gh issue edit <NUMBER> --remove-label "triage" --add-label "ready,solutioned"
# If frontend scope:
gh issue edit <NUMBER> --add-label "frontend"
# If backend scope:
gh issue edit <NUMBER> --add-label "backend"
```

If a label doesn't exist on the repo yet, create it first:

```bash
gh label create "<name>" --color "<hex>" --description "<description>"
```

Suggested colors: `ready` → `#0e8a16`, `solutioned` → `#1d76db`, `frontend` → `#e4e669`, `backend` → `#f9d0c4`, `needs-info` → `#e4e669`.

### 11. Report to the user

Print a summary:

```
Triaged #<NUMBER>: "<title>"
Scope: <frontend | backend | full-stack>
Labels: removed [triage] → added [ready, solutioned<, frontend><, backend>]
Debate rounds: <N>
```

---

## Rules

- **Must run in the validkeys/krudo repo** — verify before doing anything else.
- **Never proceed without a user-supplied issue number** — do not auto-select.
- **If the issue is unclear, post questions, add `needs-info`, and stop** — do not add `solutioned`, do not propose a solution.
- **All proposals must reference actual code** found in the codebase — no generic suggestions.
- **Never post a solution comment before completing at least one debate round.**
- **Never update labels before posting the comment.**
- **Always preserve existing labels** that are not being explicitly removed or added.
- If a `gh` command fails, report the error and stop rather than continuing in a broken state.
- Do not create branches, commits, or PRs — this skill produces a plan and a comment, not code.
