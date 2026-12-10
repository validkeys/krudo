---
name: interview-me
description: Use when you have a list of questions, clarifications, or decisions to get from the user. Instructs the agent to work through them one at a time in plain English, presenting clear options with a highlighted recommendation for each.
---

# Interview Me

Use this skill whenever you have gathered a set of questions, gaps, or decisions that need user input before you can proceed.

## How to run the interview

1. Collect every open question into an internal list before starting.
2. Work through them **one at a time** — never ask more than one question per message.
3. For each question:
   - State the issue in one or two plain-English sentences. No jargon, no preamble.
   - List 2–4 concrete options.
   - Mark your recommendation clearly (e.g. **"Recommended"**).
   - Wait for the user's answer before moving on.
4. After the user answers, acknowledge it in a single sentence, then move to the next question.
5. When all questions are answered, give a one-paragraph summary of every decision made and confirm you are ready to proceed.

## Format for each question

```
[Short plain-English statement of what you need to know and why it matters]

Options:
  A) [Option] — [one-line explanation]  ← Recommended
  B) [Option] — [one-line explanation]
  C) [Option] — [one-line explanation]
```

## Rules

- One question per message. Never bundle two questions together.
- Keep the issue statement to 1–2 sentences. If you need more, the question is too broad — split it.
- Always provide at least two options. Never ask an open-ended question without options.
- Always mark exactly one option as the recommendation.
- Use plain English. Avoid acronyms, technical terms, or internal names unless the user introduced them first.
- Do not explain your reasoning at length unless the user asks. The recommendation label is enough.
- If the user's answer is ambiguous, restate what you understood and ask them to confirm before continuing.
