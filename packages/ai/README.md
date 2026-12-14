# @krudo/ai

AI provider configuration, credential management, and the one call a role makes.

## What it holds

- `providers.ts` — the five supported provider slugs and their display metadata
- `config.ts` — the global AI config (`~/.config/krudo/config.json`): stored model and decision model
- `keychain.ts` — OS keychain credential management, one key per provider
- `model.ts` — `complete`, `ask`, `modelLayer`, `modelFor`, `modelName` and `ModelError`

## Which library calls the providers and why

All five providers are called through **Effect's own AI packages** (`@effect/ai-*` at 4.2.1). These run on the same version of Effect that this repository uses (4.2.1), so no second copy of Effect is added to the workspace.

## The one call a role makes

A role calls `ask(options)`. It reads the stored model, builds the provider layer, and runs `complete`. Under Vitest (`VITEST` set), when `KRUDO_MODEL_REPLAY` names a file, the answer comes from that file instead — no provider is called and no key is needed. Outside test runs, `KRUDO_MODEL_REPLAY` is ignored.

`complete` calls `generateObject` on the Effect `LanguageModel` service with the instructions and the prompt combined, and the output schema. The decoded value is returned.

## Bedrock and the AWS environment

Amazon Bedrock reads its region and credentials from the environment (`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`). The stored key (from `krudo config ai:register amazon-bedrock`) is used as the bearer key for direct API access.

## Google

Google is reached through `@effect/ai-openai-compat`, using Google AI Studio's OpenAI-compatible address. **This row is unverified** — no real Google key was available during development. A real key is needed to confirm it works.

## API

- `ModelError` — a tagged error with a `message`; every failure from the model layer is this type
- `complete(options)` — one structured call on the `LanguageModel` service in context; returns the decoded value
- `ask(options)` — the entry point a role calls; handles replay and model building
- `modelName(name)` — returns the stored model for `'default'` or `'decision'`; throws with the fix command when none is set
- `modelLayer(model, key)` — builds the `LanguageModel` layer for a `provider/model-id` string
- `modelFor(name)` — reads config + keychain and builds the layer; fails with ModelError when missing
