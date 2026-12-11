# @krudo/agents

The method krudo ships: the rules for builders and the rules for writing tests, from one source.

```ts
import { builderRules, testRules, renderRules, ruleById } from '@krudo/agents'

// Render all five rules for builders as numbered Markdown
const text = renderRules(builderRules)

// Look up a rule by id
const rule = ruleById['b1']
// => { id: 'b1', title: 'Goalposts first', text: 'Send the brief...' }
```

## What it holds

`src/rules.ts` exports the nine rules: five for builders (`b1`–`b5`) and four for writing tests (`t1`–`t4`). Each rule has a stable id, a bold title and body text, taken word for word from section 7 of the spec.

`renderRules(rules, without?)` turns any subset into numbered Markdown lines (`1. **Title** body`). A project that loosens a rule names its id in `krudo.config.ts`; the remaining rules are renumbered.

`src/dictionary.ts` defines `Dictionary`, `DictionaryFeature`, and `DictionaryClaim`: the compact view of what a product does that a role reads. `renderDictionary(dictionary)` turns it into feature-by-feature text, with context before claims.

`src/role.ts` runs a role: `runRole(role, input, prompt, port)` asks the model up to three times, decodes each answer through the role's `Schema`, and runs the `gate`. A refusal is fed back into the next prompt with its reasons. After the last attempt it returns a refused `Proposal`. `runRole` never throws.

The kernel decides, agents suggest. A role's output is a `Proposal` until its gate accepts it.

`src/context.ts` builds the context a role is sent: `buildContext(layers, overrides?)` takes the fixed layers (role, rules, project rules, dictionary, code, brief, memory) and returns one text in that order. A loosened rule is removed from the rules and listed with its reason. Data layers are wrapped in `<!-- DATA -->` markers so a role cannot mistake data for instruction.

## Public surface

`index.ts` re-exports everything: `rules.ts`, `dictionary.ts`, `role.ts` and `context.ts`.
