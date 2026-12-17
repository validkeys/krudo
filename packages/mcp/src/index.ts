// Public surface — exports added as modules are built.
export type { Tool } from './tools.js'
export { tools } from './tools.js'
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
  unknownBrief,
  needsTheUser,
  notReady
} from './answers.js'
export type { ServeOptions, CallContext } from './server.js'
export { serveMcp } from './server.js'
