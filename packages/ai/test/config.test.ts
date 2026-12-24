import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configPath, readConfig, writeConfig } from '../src/config.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the config file', () => {
  it('KRUDO_CONFIG_HOME names the folder configPath reads from, beside KRUDO_SKILLS_HOME and KRUDO_MEMORY_HOME', () => {
    const home = join(tmpdir(), `krudo-config-home-${process.pid}`)
    vi.stubEnv('KRUDO_CONFIG_HOME', home)
    expect(configPath()).toBe(join(home, 'config.json'))
  })

  it('without KRUDO_CONFIG_HOME, configPath is the user folder', () => {
    vi.stubEnv('KRUDO_CONFIG_HOME', '')
    expect(configPath()).not.toContain(tmpdir())
    expect(configPath().endsWith(join('.config', 'krudo', 'config.json'))).toBe(true)
  })

  it('readConfig reads the file KRUDO_CONFIG_HOME names and never the user folder', async () => {
    const home = join(tmpdir(), `krudo-config-home-${process.pid}`)
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.json'), JSON.stringify({ model: 'test/model-x' }))
    vi.stubEnv('KRUDO_CONFIG_HOME', home)
    expect(readConfig().model).toBe('test/model-x')
  })

  it('writeConfig writes under KRUDO_CONFIG_HOME, and an empty config home means no model', () => {
    const home = join(tmpdir(), `krudo-config-home-${process.pid}-write`)
    vi.stubEnv('KRUDO_CONFIG_HOME', home)
    writeConfig({ model: 'test/model-y' })
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).model).toBe('test/model-y')
    vi.stubEnv('KRUDO_CONFIG_HOME', join(tmpdir(), `krudo-config-home-${process.pid}-empty`))
    expect(readConfig()).toEqual({})
    expect(existsSync(configPath())).toBe(false)
  })
})
