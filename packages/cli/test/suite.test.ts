import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configPath, readConfig } from '@krudo/ai'

describe('the suite and the machine', () => {
  it('no test reaches a model configured on the machine: the suite reads its own, empty config folder', () => {
    expect(configPath()).not.toBe(join(homedir(), '.config', 'krudo', 'config.json'))
    expect(readConfig()).toEqual({})
  })
})
