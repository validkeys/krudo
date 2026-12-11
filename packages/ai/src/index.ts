// Public surface — exports added as modules are built.
export type { Provider, ProviderMeta } from './providers.js'
export { PROVIDERS, isProvider } from './providers.js'
export type { KrudoConfig } from './config.js'
export { parseModelId, configPath, readConfig, writeConfig } from './config.js'
export { KeychainError, getCredential, setCredential, deleteCredential } from './keychain.js'
export type { ModelName, CompleteOptions } from './model.js'
export { ModelError, complete, ask, modelName, modelLayer, modelFor } from './model.js'
