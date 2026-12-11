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

## What it holds today

`src/rules.ts` exports the nine rules: five for builders (`b1`–`b5`) and four for writing tests (`t1`–`t4`). Each rule has a stable id, a bold title and body text, taken word for word from section 7 of the spec.

`renderRules(rules, without?)` turns any subset into numbered Markdown lines (`1. **Title** body`). A project that loosens a rule names its id in `krudo.config.ts`; the remaining rules are renumbered.

Skills (in `packages/cli/src/skills.ts`) and the MCP server instructions (in a later milestone) render the builder rules word for word through `renderRules`. The wording is fixed here and nowhere else.

## Coming in later milestones

Roles and their gates arrive in m6: the Analyst, the Critic, the Author, the Healer and the Referee. Each runs inside a brief's context, reads from krudo's state, and proposes output that a gate or the user accepts.

## Public surface

`index.ts` re-exports everything from `rules.ts`: `RuleId`, `Rule`, `builderRules`, `testRules`, `ruleById` and `renderRules`.
