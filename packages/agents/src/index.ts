// Public surface — exports added as modules are built.
export type { RuleId, BuilderRuleId, TestRuleId, Rule } from './rules.js'
export { builderRules, testRules, ruleById, renderRules } from './rules.js'
export type { DictionaryClaim, DictionaryFeature, Dictionary } from './dictionary.js'
export { renderDictionary } from './dictionary.js'
export type { RoleName, RoleKind, ModelRequest, ModelPort, Role, Proposal } from './role.js'
export { runRole } from './role.js'
export type { RuleOverride, BriefRound, ContextLayers } from './context.js'
export { buildContext } from './context.js'
export type { AnalystInput, AnalystRequirement, AnalystQuestion, AnalystOutput } from './roles/analyst.js'
export { analyst } from './roles/analyst.js'
export type {
  CriticRequirement,
  CriticInput,
  CriticGap,
  DisguisedUnitTest,
  StubbedBoundary,
  CriticOutput,
  GapKind
} from './roles/critic.js'
export { critic } from './roles/critic.js'
export type { AuthorRequirement, AuthorInput, AuthorPatterns, AuthorOutput, AuthorFile } from './roles/author.js'
export { author } from './roles/author.js'
