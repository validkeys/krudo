/**
 * A rule id for the builders' rules (b1–b6).
 */
export type BuilderRuleId = 'b1' | 'b2' | 'b3' | 'b4' | 'b5' | 'b6'

/**
 * A rule id for the test-writing rules (t1–t4).
 */
export type TestRuleId = 't1' | 't2' | 't3' | 't4'

/** All rule identifiers. */
export type RuleId = BuilderRuleId | TestRuleId

/** A single rule with its id, bold title and body text. */
export interface Rule {
  /** Stable identifier — used to reference a rule by name in krudo.config.ts. */
  readonly id: RuleId
  /**
   * The bold lead of the rule, as it appears in the spec.
   * For builder rules this is the first bolded clause.
   */
  readonly title: string
  /** The rest of the rule after the bold title. */
  readonly text: string
}

/**
 * The five rules for builders.
 * Text is taken word for word from section 7 of the spec ("Out of the box").
 * Skills and the MCP server instructions render these; never copy them elsewhere.
 */
export const builderRules: ReadonlyArray<Rule> = [
  {
    id: 'b1',
    title: 'Goalposts first',
    text: 'Send the brief to krudo before implementing. The user agrees the requirements and the tests. They are the goalposts.'
  },
  {
    id: 'b2',
    title: 'Relay, never answer',
    text: "Put krudo's questions to the user as written, and return the user's words as written."
  },
  {
    id: 'b3',
    title: 'Never edit a claim',
    text: 'To change a test, ask krudo. It changes `act`. A change to the promise goes to the user.'
  },
  {
    id: 'b4',
    title: 'Stay on course',
    text: 'Build what was agreed. When the work needs something else, stop and ask the user.'
  },
  {
    id: 'b5',
    title: 'Done is evidence',
    text: '`krudo done` passes, nothing is vacuous, nothing was skipped. Then stop.'
  },
  {
    id: 'b6',
    title: 'Browser claims use data-testid selectors',
    text: 'Find them by reading the application template source. Use `[data-testid="..."]` in observe blocks, not bare id or CSS class selectors.'
  }
]

/**
 * The four rules for writing tests.
 * Text is taken word for word from section 7 of the spec ("Out of the box").
 * For t1 the entire statement is the title; the text is an empty string.
 */
export const testRules: ReadonlyArray<Rule> = [
  {
    id: 't1',
    title: '`act` is mechanics. `observe` is the promise.',
    text: ''
  },
  {
    id: 't2',
    title: 'Prove it end to end.',
    text: 'Use the outermost boundary. Declare and justify every stub.'
  },
  {
    id: 't3',
    title: 'Few, deep claims.',
    text: 'One per business outcome. Variations are data. A unit test is scaffolding.'
  },
  {
    id: 't4',
    title: 'The dictionary is the product.',
    text: 'Every feature has context, a fulfilled claim and a constrained one. Claims say what the system cannot do, too.'
  }
]

/**
 * All ten rules indexed by id, for fast lookup by name.
 */
export const ruleById: Readonly<Record<RuleId, Rule>> = Object.fromEntries(
  [...builderRules, ...testRules].map((r) => [r.id, r])
) as Readonly<Record<RuleId, Rule>>

/**
 * Renders a list of rules as numbered Markdown lines.
 * Each line is: `<n>. **<title>** <text>` (trailing space omitted when text is empty).
 *
 * @param rules  The rules to render.
 * @param without  Rule ids to skip. The remaining rules are renumbered from 1.
 */
export const renderRules = (rules: ReadonlyArray<Rule>, without?: ReadonlyArray<RuleId>): string => {
  const filtered = without ? rules.filter((r) => !without.includes(r.id)) : rules
  return filtered
    .map((r, i) => {
      const body = r.text ? ` ${r.text}` : ''
      return `${i + 1}. **${r.title}**${body}`
    })
    .join('\n')
}
