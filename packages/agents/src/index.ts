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
export type { ArchaeologistInput, ArchaeologistRequirement, ArchaeologistOutput } from './roles/archaeologist.js'
export { archaeologist, renderArchaeologistInput } from './roles/archaeologist.js'
export type {
  CriticRequirement,
  CriticProposal,
  CriticInput,
  CriticGap,
  DisguisedUnitTest,
  StubbedBoundary,
  CriticOutput,
  GapKind
} from './roles/critic.js'
export { critic, disguisedTestsInScope, kindOf, renderCriticInput } from './roles/critic.js'
export type { JudgeSentence, JudgeRecord, JudgeInput, GapVerdict, JudgeOutput, Verdict } from './roles/judge.js'
export { judge, verdictFor, renderJudgeInput } from './roles/judge.js'
export type { AuthorRequirement, AuthorInput, AuthorPatterns, AuthorOutput, AuthorFile } from './roles/author.js'
export { author, renderAuthorInput } from './roles/author.js'
export {
  rules,
  renderRulesInput,
  type RulesInput,
  type RulesOutput,
  type RulesPatterns,
  type RulesSection
} from './roles/rules.js'
export type { HealerInput, HealerChange, HealerRefusal, HealerOutput } from './roles/healer.js'
export { healer, renderHealerInput } from './roles/healer.js'
export type { ObserveClassifierInput, ObserveClassifierOutput } from './roles/observeclassifier.js'
export { observeClassifier, renderObserveClassifierInput } from './roles/observeclassifier.js'
export type {
  ReviserInput,
  ReviserOutput,
  GateFailure,
  GateFailureVacuous,
  GateFailureTypecheck,
  GateFailureObserveAssertsNothing
} from './roles/reviser.js'
export { reviser, renderReviserInput } from './roles/reviser.js'
export type { RefereeInput, Rail, OutsideWork, ApprovalRequest, RefereeOutput } from './roles/referee.js'
export { referee, renderRefereeInput } from './roles/referee.js'
export type {
  GatekeeperGap,
  GatekeeperRequirement,
  GatekeeperRound,
  GatekeeperInput,
  GatekeeperRuling,
  GatekeeperOutput
} from './roles/gatekeeper.js'
export { gatekeeper, rulingOf, renderGatekeeperInput } from './roles/gatekeeper.js'
export type {
  VerifierInput,
  VerifierOutput,
  VerifierFinding,
  VerifierVerdict,
  VerifierRequirement
} from './roles/verifier.js'
export { verifier, renderVerifierInput } from './roles/verifier.js'
export type {
  PlannerInput,
  PlannerLayer,
  PlannerPath,
  PlannerTask,
  PlannerPhase,
  PlannerInterface,
  PlannerDecision,
  PlannerRule,
  PlannerOutput,
  DesignReviewInput,
  ReviewFinding,
  DesignReviewOutput
} from './roles/planner.js'
export { planner, designReviewer, renderPlannerInput, renderDesignReviewInput, isRootPath } from './roles/planner.js'
export type {
  OrchestratorAgent,
  OrchestratorInput,
  OrchestratorOutput,
  OrchestratorTask,
  OrchestratorPhase
} from './roles/orchestrator.js'
export { orchestrator, gateAssignment, renderOrchestratorInput } from './roles/orchestrator.js'
export type { ChangeFile, SummarizerInput, SummarizerOutput } from './roles/summarizer.js'
export { summarizer, renderSummarizerInput, renderChangeFiles, citedPaths, isCitedPath } from './roles/summarizer.js'
export type { ChangedLines, ReviewerInput, ReviewerOutput, RuleVerdict } from './roles/reviewer.js'
export { reviewer, renderReviewerInput, renderRanges, lineChanged, evidenceCited } from './roles/reviewer.js'
export type { Quote, ExplainerInput, ExplainerOutput } from './roles/explainer.js'
export { explainer, renderExplainerInput } from './roles/explainer.js'
