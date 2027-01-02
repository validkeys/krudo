// Public surface — exports added as modules are built.
export type { Tool, VocabToolSpec } from './tools.js'
export { checkRegistry, checkTool, legacyTools, tools, vocabTool, vocabTools, verbAnswer } from './tools.js'
export { contract, verbs, type Verb, type VerbContract, type CallsModel, type ToolName } from './vocab.js'
export type { VerbAnswer, ToolError, BriefsAnswer } from './answers.js'
export {
  claimsAnswer,
  briefAnswer,
  briefsAnswer,
  answerAnswer,
  agreeAnswer,
  generateAnswer,
  healAnswer,
  reviewAnswer,
  gapsAnswer,
  doneAnswer,
  servedNext,
  unknownBrief,
  needsTheUser,
  notReady
} from './answers.js'
export type { ServeOptions, CallContext, ServedPrompt } from './server.js'
export { serveMcp } from './server.js'
