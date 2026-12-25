# @krudo/ai

AI provider configuration, credential management, and the one call a role makes.

## What it holds

- `providers.ts` — the five supported provider slugs and their display metadata
- `config.ts` — the global AI config (`~/.config/krudo/config.json`): stored model and decision model
- `keychain.ts` — OS keychain credential management, one key per provider
- `model.ts` — `complete`, `ask`, `modelLayer`, `modelFor`, `modelName` and `ModelError`
- `decision.ts` — `decide`: the one question put to the decision model

## Which library calls the providers and why

All five providers are called through **Effect's own AI packages** (`@effect/ai-*` at 4.2.1). These run on the same version of Effect that this repository uses (4.2.1), so no second copy of Effect is added to the workspace.

## The one call a role makes

A role calls `ask(options)`. It reads the stored model, builds the provider layer, and runs `complete`. Under Vitest (`VITEST` set), when `KRUDO_MODEL_REPLAY` names a file, the answer comes from that file instead — no provider is called and no key is needed. Outside test runs, `KRUDO_MODEL_REPLAY` is ignored.

`complete` calls `generateObject` on the Effect `LanguageModel` service with the instructions and the prompt combined, and the output schema. The decoded value is returned.

Every role generates with the default model. The decision model only decides.

## The one question the decision model is asked

`decide(options)` asks one question of the `'decision'` model (which falls back to the default model) and returns a `Decision`: a verdict from the labels given, the files it named, and what only the user can supply. It is asked two ways, in this order:

- **The structured question**, which works with every provider: one `generateObject` call whose prompt is the situation.
- **OpenRouter's decisions endpoint**, used only when that call fails because the model only decides, and only when the stored decision model is OpenRouter's. The verdict and each file that may be named become `classify` decisions in one call. The endpoint returns no free text, so `missing` is empty on this path.

Under Vitest, `KRUDO_DECISION_REPLAY` answers `decide` from a file, the way `KRUDO_MODEL_REPLAY` answers `ask`.

## Bedrock and the AWS environment

Amazon Bedrock reads its region and credentials from the environment (`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`). The stored key (from `krudo setup config ai:register amazon-bedrock`) is used as the bearer key for direct API access.

## Google

Google is reached through `@effect/ai-openai-compat`, using Google AI Studio's OpenAI-compatible address. **This row is unverified** — no real Google key was available during development. A real key is needed to confirm it works.

## API

- `ModelError` — a tagged error with a `message`; every failure from the model layer is this type
- `complete(options)` — one structured call on the `LanguageModel` service in context; returns the decoded value
- `ask(options)` — the entry point a role calls; handles replay and model building
- `modelName(name)` — returns the stored model for `'default'` or `'decision'`; throws with the fix command when none is set
- `modelLayer(model, key)` — builds the `LanguageModel` layer for a `provider/model-id` string
- `modelFor(name)` — reads config + keychain and builds the layer; fails with ModelError when missing
- `decide(options)` — asks the decision model one question and returns the verdict, the files named and what is missing; any failure is a ModelError
