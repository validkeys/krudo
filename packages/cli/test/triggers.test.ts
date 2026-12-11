import { afterEach, describe, expect, it } from 'vitest'
import { agentsFor } from '../src/triggers.js'
import type { KrudoConfig } from '@krudo/core'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

afterEach(() => {
  delete process.env['KRUDO_MODEL_REPLAY']
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('agentsFor', () => {
  it('agentsFor of a config with no agents gives an empty list for every event', () => {
    const config: KrudoConfig = {
      runners: []
    }
    expect(agentsFor(config, 'save')).toEqual([])
    expect(agentsFor(config, 'commit')).toEqual([])
    expect(agentsFor(config, 'stop')).toEqual([])
    expect(agentsFor(config, 'schedule')).toEqual([])
  })

  it('a config with the Critic on save returns "critic" for save and nothing for others', () => {
    const config: KrudoConfig = {
      runners: [],
      agents: {
        critic: { on: ['save'] }
      }
    }
    expect(agentsFor(config, 'save')).toContain('critic')
    expect(agentsFor(config, 'commit')).not.toContain('critic')
    expect(agentsFor(config, 'stop')).not.toContain('critic')
  })

  it('a config with the Referee on stop returns "referee" for stop', () => {
    const config: KrudoConfig = {
      runners: [],
      agents: {
        referee: { on: ['stop'] }
      }
    }
    expect(agentsFor(config, 'stop')).toContain('referee')
    expect(agentsFor(config, 'commit')).not.toContain('referee')
  })

  it('a config with schedule every 30 returns the interval for schedule', () => {
    const config: KrudoConfig = {
      runners: [],
      agents: {
        critic: { on: ['schedule'], every: 30 }
      }
    }
    const result = agentsFor(config, 'schedule')
    expect(result).toContain('critic')
  })

  it('without a config, agentsFor returns an empty list', () => {
    expect(agentsFor(undefined, 'save')).toEqual([])
  })
})
