import type { KrudoConfig, Trigger } from '@krudo/core'

// ---------------------------------------------------------------------------
// TriggersConfig
// ---------------------------------------------------------------------------

/** What agentsFor needs from the config. */
export type TriggersConfig = Pick<KrudoConfig, 'agents'>

// ---------------------------------------------------------------------------
// agentsFor — pure
// ---------------------------------------------------------------------------

/**
 * Returns the names of the agents configured for the given event.
 *
 * For the `schedule` event, an agent is included when its trigger list
 * contains `'schedule'`.  The caller (the session) reads `every` from the
 * config to get the interval.
 *
 * With no config, returns an empty list.
 * Nothing paid runs without a line in krudo.config.ts (decision 5).
 */
export const agentsFor = (config: KrudoConfig | undefined, event: Trigger): ReadonlyArray<string> => {
  if (!config?.agents) return []
  const names: Array<string> = []
  for (const [name, triggers] of Object.entries(config.agents)) {
    if (!triggers) continue
    if (triggers.on.includes(event)) {
      names.push(name)
    }
  }
  return names
}

/**
 * Returns the schedule interval in minutes for the given agent, or undefined
 * when it has no schedule trigger or no interval.
 */
export const scheduleIntervalOf = (config: KrudoConfig | undefined, agentName: string): number | undefined => {
  const triggers = config?.agents?.[agentName as keyof NonNullable<KrudoConfig['agents']>]
  if (!triggers) return undefined
  if (!triggers.on.includes('schedule')) return undefined
  return triggers.every
}
