import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import {
  type AgentName,
  type AgentTriggers,
  type ArchitectureLanguage,
  type RuleOverride,
  type SkillBindings,
  type SkillSlot,
  type Trigger,
  architectureLanguages,
  defineConfig
} from '../src/index.js'

// ---------------------------------------------------------------------------
// 1. defineConfig accepts agents and ruleOverrides beside runners
// ---------------------------------------------------------------------------

it.effect('defineConfig accepts agents and ruleOverrides', () =>
  Effect.sync(() => {
    const cfg = defineConfig({
      runners: [],
      agents: {
        analyst: { on: ['stop', 'schedule'], every: 60 },
        referee: { on: ['commit'] }
      },
      ruleOverrides: [{ rule: 't2', reason: 'All calls are mocked in a seam test' }]
    })
    expect(cfg.agents?.analyst?.on).toContain('stop')
    expect(cfg.agents?.analyst?.every).toBe(60)
    expect(cfg.ruleOverrides?.[0]?.rule).toBe('t2')
    expect(cfg.ruleOverrides?.[0]?.reason).toBe('All calls are mocked in a seam test')
  })
)

// ---------------------------------------------------------------------------
// 2. A config with runners alone is still valid
// ---------------------------------------------------------------------------

it.effect('defineConfig with runners alone is still valid', () =>
  Effect.sync(() => {
    const cfg = defineConfig({ runners: [] })
    expect(cfg.runners).toEqual([])
    expect(cfg.agents).toBeUndefined()
    expect(cfg.ruleOverrides).toBeUndefined()
    expect(cfg.codeMap).toBeUndefined()
  })
)

// ---------------------------------------------------------------------------
// 3. The code map can be turned off or sized
// ---------------------------------------------------------------------------

it.effect('defineConfig accepts the code map turned off, or sized', () =>
  Effect.sync(() => {
    expect(defineConfig({ runners: [], codeMap: false }).codeMap).toBe(false)
    expect(defineConfig({ runners: [], codeMap: { maxChars: 5000 } }).codeMap).toEqual({ maxChars: 5000 })
  })
)

// ---------------------------------------------------------------------------
// 4. The JSDoc example compiles (copied into the test body)
// ---------------------------------------------------------------------------

it.effect('defineConfig JSDoc example compiles', () =>
  Effect.sync(() => {
    // This replicates the JSDoc example from defineConfig.
    const example = defineConfig({
      runners: [],
      agents: {
        referee: { on: ['commit', 'stop'] }
      },
      ruleOverrides: [{ rule: 'b3', reason: 'AI-managed claim lifecycle' }]
    })
    expect(example).toBeDefined()
  })
)

// ---------------------------------------------------------------------------
// 5. Skills bound to role slots
// ---------------------------------------------------------------------------

it.effect('defineConfig accepts a skill bound to each of the five slots, and leaves them unset otherwise', () =>
  Effect.sync(() => {
    const cfg = defineConfig({
      runners: [],
      skills: {
        review: 'ship-it',
        design: 'krudo-design',
        planner: 'plan-the-phases',
        summarize: 'what-it-does',
        explain: 'why-it-changed'
      }
    })
    expect(cfg.skills).toEqual({
      review: 'ship-it',
      design: 'krudo-design',
      planner: 'plan-the-phases',
      summarize: 'what-it-does',
      explain: 'why-it-changed'
    })
    expect(defineConfig({ runners: [] }).skills).toBeUndefined()
    // A slot is one of the five, and its value is a skill name.
    defineConfig({
      runners: [],
      // @ts-expect-error a slot outside the five is refused
      skills: { build: 'x' }
    })
  })
)

// ---------------------------------------------------------------------------
// 5b. The languages the architecture checks read (§11 `designs.languages`)
// ---------------------------------------------------------------------------

it.effect(
  'defineConfig accepts designs.languages with the six languages krudo reads, and leaves it unset otherwise',
  () =>
    Effect.sync(() => {
      const cfg = defineConfig({ runners: [], designs: { languages: ['go', 'ts'] } })
      expect(cfg.designs?.languages).toEqual(['go', 'ts'])
      expect(defineConfig({ runners: [] }).designs).toBeUndefined()
      // A language is one of the six krudo reads imports in.
      defineConfig({
        runners: [],
        // @ts-expect-error a language krudo does not read is refused
        designs: { languages: ['typescript'] }
      })
      expect(architectureLanguages).toEqual(['go', 'ts', 'js', 'python', 'java', 'kotlin'])
    })
)

// ---------------------------------------------------------------------------
// 5c. The sources of type-aware evidence (§11 `designs.sources`, F10)
// ---------------------------------------------------------------------------

it.effect('defineConfig accepts designs.sources: agent-lsp and codebase-memory, each a command or a url', () =>
  Effect.sync(() => {
    const cfg = defineConfig({
      runners: [],
      designs: {
        sources: {
          agentLsp: { command: 'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] },
          codebaseMemory: { url: 'http://127.0.0.1:8080/mcp' }
        }
      }
    })
    expect(cfg.designs?.sources).toEqual({
      agentLsp: { command: 'agent-lsp', args: ['go:gopls', 'typescript:typescript-language-server,--stdio'] },
      codebaseMemory: { url: 'http://127.0.0.1:8080/mcp' }
    })
    expect(defineConfig({ runners: [], designs: { languages: ['go'] } }).designs?.sources).toBeUndefined()
    defineConfig({
      runners: [],
      // @ts-expect-error a source krudo does not know is refused
      designs: { sources: { sourcetrail: { command: 'sourcetrail' } } }
    })
  })
)

// ---------------------------------------------------------------------------
// 5d. The sources krudo can detect itself (`designs.sources: 'auto'`)
// ---------------------------------------------------------------------------

it.effect("defineConfig accepts designs.sources: 'auto' beside the explicit sources", () =>
  Effect.sync(() => {
    const cfg = defineConfig({ runners: [], designs: { sources: 'auto' } })
    expect(cfg.designs?.sources).toBe('auto')
    // The explicit form is unaffected.
    const explicit = defineConfig({ runners: [], designs: { sources: { agentLsp: { command: 'agent-lsp' } } } })
    expect(explicit.designs?.sources).toEqual({ agentLsp: { command: 'agent-lsp' } })
    // A sources value is the sources by name, or 'auto', never anything else.
    defineConfig({
      runners: [],
      // @ts-expect-error a sources value that is neither the sources by name nor 'auto' is refused
      designs: { sources: 42 }
    })
  })
)

// ---------------------------------------------------------------------------
// 6. Type checks — these would cause TS errors if the types were wrong.
//    Verified by pnpm typecheck, not at runtime.
// ---------------------------------------------------------------------------

const _agentName: AgentName = 'critic'
// The Planner (Architect Command Center slice 5): `agents.planner` routes it to a model or a headless agent.
const _plannerName: AgentName = 'planner'
// The change roles (slice 6): each can be routed to a headless agent the same way.
const _summarizerName: AgentName = 'summarizer'
const _reviewerName: AgentName = 'reviewer'
const _explainerName: AgentName = 'explainer'
const _changeAgents: Partial<Record<AgentName, AgentTriggers>> = {
  summarizer: { on: [], runner: 'headless-agent' },
  reviewer: { on: ['commit'] },
  explainer: { on: [], runner: 'model' }
}
const _trigger: Trigger = 'save'
const _agentTriggers: AgentTriggers = { on: ['save', 'commit'] }
const _ruleOverride: RuleOverride = { rule: 't2', reason: 'justified' }
const _slot: SkillSlot = 'review'
const _skills: SkillBindings = { summarize: 'what-it-does' }
const _language: ArchitectureLanguage = 'kotlin'
// Suppress unused-variable warnings.
void _agentName
void _trigger
void _agentTriggers
void _ruleOverride
void _slot
void _skills
void _language
