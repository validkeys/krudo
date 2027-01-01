import type { Context, Layer } from 'effect'

// ---------------------------------------------------------------------------
// krudo.config.ts shape
// ---------------------------------------------------------------------------

/** One runner binding: which runner owns which executor tags and what layer provides them. */
export interface RunnerBinding {
  /**
   * The runner that will execute these registrations.
   * `'vitest'` or `'playwright'` today; extensible for future runners.
   */
  readonly runner: 'vitest' | 'playwright'
  /**
   * The executor tags whose registrations this runner owns.
   * When a requirement is registered under one of these tags, it runs via this runner.
   */
  readonly tags: ReadonlyArray<Context.Key<any, any>>
  /**
   * The layer graph that provides the executor handles listed in `tags`.
   * Passed as the `executors` option to `register()` in the generated shim.
   */
  readonly executors: Layer.Layer<any, any, any>
}

/**
 * Binds one application tag to its self-contained live layer and optional env mappings.
 * The layer must be `Layer<A, any, never>` — no external requirements may be leaked
 * into the runner process via this binding. Inter-service dependencies are expressed
 * through the Effect layer graph inside the layer itself.
 */
export interface ServiceBinding<A> {
  /** The application tag, created by `application()`. */
  readonly tag: Context.Key<any, A>
  /**
   * A self-contained layer that starts and stops this application.
   * Must have no requirements (`Layer<A, any, never>`).
   */
  readonly layer: Layer.Layer<A, any, never>
  /**
   * Optional env variable mappings. Each key is the env var name; the value is
   * a function that extracts the string to write from the acquired service value.
   * Values are written to `process.env` before runners start; child processes inherit them.
   */
  readonly env?: Partial<Record<string, (value: A) => string>>
}

// ---------------------------------------------------------------------------
// Agent configuration types
// ---------------------------------------------------------------------------

/**
 * The agent names. Used to key the agents field of KrudoConfig.
 * Analyst, Critic, the Planner, the Reviewer and the Explainer are judgment
 * roles; Author, Healer, Referee and the Summarizer are routine.
 */
export type AgentName =
  | 'analyst'
  | 'critic'
  | 'author'
  | 'healer'
  | 'referee'
  | 'planner'
  | 'summarizer'
  | 'reviewer'
  | 'explainer'
  | 'orchestrator'

/**
 * When an agent trigger fires: on save, commit, stop (Claude Code hooks), or
 * on a schedule. Unset defaults: free checks run at commit and stop; paid agents
 * run only when asked.
 */
export type Trigger = 'save' | 'commit' | 'stop' | 'schedule'

/**
 * How an agent's question is asked.
 * `'model'` (the default) calls the model provider directly. `'headless-agent'`
 * hands the question to a coding agent on this machine instead, and takes its
 * reply as the proposal; the schema and the gate still check the answer.
 */
export type AgentRunner = 'model' | 'headless-agent'

/**
 * When an agent runs in a project.
 * `on` lists the triggers; `every` gives the schedule interval in minutes.
 */
export interface AgentTriggers {
  /** The triggers that fire this agent. */
  readonly on: ReadonlyArray<Trigger>
  /**
   * For the `schedule` trigger: how often to run, in minutes.
   * For example, `30` means every 30 minutes.
   */
  readonly every?: number
  /**
   * How this agent's question is asked. Unset: `'model'`, the model provider
   * called directly. `'headless-agent'` runs a coding agent on this machine
   * and takes its reply as the proposal.
   */
  readonly runner?: AgentRunner
  /**
   * For the `'headless-agent'` runner: the command to run, through the shell.
   * `{promptFile}` is replaced by the path of a file holding the question, so
   * a prompt with quotes survives. Unset:
   * `opencode run "$(cat {promptFile})"`.
   */
  readonly command?: string
}

/**
 * Loosens one krudo rule for this project, with a reason.
 * The spec says a loosened rule must be named in a report with its reason.
 * Unset: all nine rules apply.
 */
export interface RuleOverride {
  /**
   * The id of the rule to loosen, e.g. `'t2'` or `'b3'`.
   * See `RuleId` in `@krudo/agents`.
   */
  readonly rule: string
  /** Why this rule is loosened for this project. Shown in every report. */
  readonly reason: string
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

/**
 * The slots a skill can be bound to: each is a kind of question a role
 * answers. A project names a skill for a slot in `skills`, and the skill's
 * body is appended to the instructions of the role that answers that slot.
 */
export type SkillSlot = 'review' | 'design' | 'planner' | 'summarize' | 'explain'

/** A skill bound to a slot, by name. An unset slot adds nothing to a role's instructions. */
export type SkillBindings = Partial<Record<SkillSlot, string>>

// ---------------------------------------------------------------------------
// The languages krudo reads imports in
// ---------------------------------------------------------------------------

/** A language krudo reads imports in, named as `designs.languages` takes it. */
export type ArchitectureLanguage = 'go' | 'ts' | 'js' | 'python' | 'java' | 'kotlin'

/** Every language krudo reads, in the order a coverage line lists them. */
export const architectureLanguages: ReadonlyArray<ArchitectureLanguage> = ['go', 'ts', 'js', 'python', 'java', 'kotlin']

// ---------------------------------------------------------------------------
// The sources of type-aware evidence
// ---------------------------------------------------------------------------

/**
 * An external MCP server krudo asks for what needs a type checker: who calls
 * a symbol, what implements an interface (F10). Exactly one of `command` and
 * `url`: a command is started and stopped by krudo, as it starts the memory
 * server; a url is a server krudo expects to be running.
 */
export interface EvidenceSource {
  /** The command krudo starts, and stops when it is done. */
  readonly command?: string | undefined
  /** The arguments of the command. */
  readonly args?: ReadonlyArray<string> | undefined
  /** The Streamable HTTP endpoint of a server that is already running. */
  readonly url?: string | undefined
  /**
   * The name of the environment variable that holds the bearer token of a
   * url source, read from the environment at connection time: the secret
   * itself never enters krudo.config.ts. A url source only; a command
   * source that names one is refused. Example: `'AGENT_LSP_TOKEN'`, what
   * agent-lsp's HTTP mode reads.
   */
  readonly tokenEnv?: string | undefined
}

/** The sources a repository can configure: agent-lsp (real language servers) and codebase-memory (an approximated graph). */
export type EvidenceSourceName = 'agentLsp' | 'codebaseMemory'

/** The sources of a repository, by name. Both optional: neither is needed to open a design or a change. */
export type EvidenceSources = Partial<Record<EvidenceSourceName, EvidenceSource>>

/**
 * What `designs.sources` accepts: the sources named explicitly, or
 * `'auto'` to detect them from the project — a `tsconfig.json` configures
 * a TypeScript language server, a `go.mod` configures gopls, and an
 * available `codebase-memory-mcp` configures the graph.
 */
export type DesignSources = EvidenceSources | 'auto'

/** Every source krudo knows, in the order of precedence: the language server before the graph (F3). */
export const evidenceSourceNames: ReadonlyArray<EvidenceSourceName> = ['agentLsp', 'codebaseMemory']

// ---------------------------------------------------------------------------
// KrudoConfig
// ---------------------------------------------------------------------------

/**
 * The shape of a `krudo.config.ts` default export.
 * Pass to `defineConfig` for type-checking.
 *
 * @example
 * ```ts
 * export default defineConfig({
 *   services: [{ tag: Postgres, layer: Postgres.Live, env: { KRUDO_DATABASE_URL: (pg) => pg.connectionString } }],
 *   runners: [
 *     { runner: 'vitest', tags: [App, Api], executors: apiEnv },
 *     { runner: 'playwright', tags: [Web], executors: webEnv },
 *   ],
 *   agents: {
 *     referee: { on: ['commit', 'stop'] },
 *   },
 *   ruleOverrides: [{ rule: 't2', reason: 'All calls go through the seam layer' }],
 * })
 * ```
 */
export interface KrudoConfig {
  /** Application services to start once before any runner fires. */
  readonly services?: ReadonlyArray<ServiceBinding<any>>
  /**
   * Runner bindings: which runners own which executor tags. Absent in a
   * project that uses krudo for its architecture alone: `krudo run` then has
   * nothing to run and says so.
   */
  readonly runners?: ReadonlyArray<RunnerBinding> | undefined
  /**
   * Per-agent trigger configuration. Unset agents run only when explicitly
   * invoked; free checks (guard) run at commit and stop by default.
   */
  readonly agents?: Partial<Record<AgentName, AgentTriggers>>
  /**
   * Rules loosened for this project. Each entry names a rule and gives a
   * reason; the reason appears in every report that covers that rule.
   */
  readonly ruleOverrides?: ReadonlyArray<RuleOverride>
  /**
   * The code map: what every role but the Author reads of the code. It lists
   * the source files of the krudo root with what each exports, and the routes,
   * pages and commands they declare. On by default, up to thirty thousand
   * characters. `false` turns it off; an object sizes it with `maxChars`.
   */
  readonly codeMap?: false | { readonly maxChars?: number }
  /**
   * Skills bound to role slots, by name. The body of a bound skill is
   * appended to the instructions of the role that answers the slot. A skill
   * resolves from `krudo/skills/`, `.agents/skills/`, `.claude/skills/`, the
   * built-ins, then `~/.config/krudo/skills/`; `krudo skill lint` checks it.
   */
  readonly skills?: SkillBindings
  /**
   * What the architecture checks read. `languages` narrows them to the
   * languages this repository counts; a file of another language is out of
   * scope for `krudo rule lint`, not unverified. Unset: every language krudo
   * reads, found by file extension.
   */
  readonly designs?: {
    readonly languages?: ReadonlyArray<ArchitectureLanguage>
    /**
     * Where type-aware evidence comes from: `agentLsp` (real language servers,
     * preferred) and `codebaseMemory` (an approximated graph). Each is a
     * `command` krudo starts or a `url` krudo expects running — the explicit
     * form — or the shorthand `'auto'`, which detects the sources from the
     * project structure so a user need not know the adapter, command or args.
     * Unset: a question that needs a source is `unverified`, never clean.
     */
    readonly sources?: DesignSources
    /**
     * Where the roster's agent files live, relative to the krudo root
     * (absolute also taken). Unset: `krudo/agents`.
     */
    readonly roster?: string
  }
}

/**
 * Defines the configuration for a `krudo.config.ts`.
 * Returns the config unchanged; the type annotation is the value here.
 *
 * @example
 * ```ts
 * import { defineConfig } from '@krudo/core'
 * import { App, Api } from './krudo/executors/app.js'
 * import { Web } from './krudo/executors/web.js'
 * import { apiEnv, webEnv } from './krudo/env.js'
 *
 * export default defineConfig({
 *   runners: [
 *     { runner: 'vitest',     tags: [App, Api], executors: apiEnv },
 *     { runner: 'playwright', tags: [Web],      executors: webEnv },
 *   ],
 *   agents: {
 *     referee: { on: ['commit', 'stop'] },
 *   },
 *   ruleOverrides: [{ rule: 't2', reason: 'All calls go through the seam layer' }],
 * })
 * ```
 */
export const defineConfig = (config: KrudoConfig): KrudoConfig => config
