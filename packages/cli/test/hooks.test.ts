import { describe, it, expect } from 'vitest'
import { claudeHooks, mergeMcpConfig, mergeOpenCodeConfig, mergeSettings } from '../src/hooks.js'

describe('claudeHooks', () => {
  it('has Stop with a command that names krudo done', () => {
    const hooks = claudeHooks()
    expect(hooks).toHaveProperty('Stop')
    expect(hooks.Stop).toHaveLength(1)
    const group = hooks.Stop![0]!
    expect(group.hooks).toHaveLength(1)
    const cmd = group.hooks[0]!
    expect(cmd.command).toContain('krudo done')
  })

  it('the Stop command ends with the exit mapping (exit 2)', () => {
    const hooks = claudeHooks()
    const cmd = hooks.Stop![0]!.hooks[0]!
    expect(cmd.command).toContain('exit 2')
  })

  it('the Stop command sends verdict to stderr (1>&2)', () => {
    const hooks = claudeHooks()
    const cmd = hooks.Stop![0]!.hooks[0]!
    expect(cmd.command).toContain('1>&2')
  })
})

describe('mergeSettings', () => {
  it('on undefined gives settings with only the hooks key', () => {
    const result = mergeSettings(undefined, claudeHooks())
    expect(result).not.toHaveProperty('reason')
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['hooks'])
  })

  it('an existing key such as model is kept', () => {
    const existing = JSON.stringify({ model: 'claude-opus-4', otherKey: 42 })
    const result = mergeSettings(existing, claudeHooks())
    expect(result).not.toHaveProperty('reason')
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(parsed).toHaveProperty('model', 'claude-opus-4')
    expect(parsed).toHaveProperty('otherKey', 42)
  })

  it("a group that is not krudo's in the same event is kept and krudo's is added after it", () => {
    const nonKrudo = { hooks: [{ type: 'command', command: 'echo done' }] }
    const existing = JSON.stringify({ hooks: { Stop: [nonKrudo] } })
    const result = mergeSettings(existing, claudeHooks())
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as { hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } }
    const stopGroups = parsed.hooks.Stop
    expect(stopGroups.length).toBeGreaterThanOrEqual(2)
    // The non-krudo group is preserved
    const hasNonKrudo = stopGroups.some((g) => g.hooks.some((h) => h.command === 'echo done'))
    expect(hasNonKrudo).toBe(true)
    // The krudo group is added
    const hasKrudo = stopGroups.some((g) => g.hooks.some((h) => h.command.includes('krudo done')))
    expect(hasKrudo).toBe(true)
  })

  it('merging twice gives the same text', () => {
    const result1 = mergeSettings(undefined, claudeHooks())
    const text1 = (result1 as { text: string }).text
    const result2 = mergeSettings(text1, claudeHooks())
    const text2 = (result2 as { text: string }).text
    expect(text2).toBe(text1)
  })

  it('text that is not JSON gives a reason', () => {
    const result = mergeSettings('not json at all', claudeHooks())
    expect(result).toHaveProperty('reason')
  })
})

// ---------------------------------------------------------------------------
// m3-008: PostToolUse and PreToolUse
// ---------------------------------------------------------------------------

describe('claudeHooks m3-008', () => {
  it('has Stop, PostToolUse and PreToolUse', () => {
    const hooks = claudeHooks()
    expect(hooks).toHaveProperty('Stop')
    expect(hooks).toHaveProperty('PostToolUse')
    expect(hooks).toHaveProperty('PreToolUse')
  })

  it('PostToolUse has the Edit|Write matcher and runs lint then guard on save', () => {
    const hooks = claudeHooks()
    const groups = hooks['PostToolUse']!
    expect(groups.length).toBeGreaterThan(0)
    const group = groups[0]!
    expect(group.matcher).toMatch(/Edit|Write/)
    // lint runs first (spec: save hook runs krudo lint and krudo guard)
    expect(group.hooks[0]!.command).toContain('krudo lint')
    expect(group.hooks[1]!.command).toContain('krudo guard --hook save')
  })

  it('PreToolUse has the Bash matcher and the commit command', () => {
    const hooks = claudeHooks()
    const groups = hooks['PreToolUse']!
    expect(groups.length).toBeGreaterThan(0)
    const group = groups[0]!
    expect(group.matcher).toMatch(/Bash/)
    expect(group.hooks[0]!.command).toContain('krudo guard --hook commit')
  })

  it('merging three events into settings that already hold a Stop group keeps theirs and adds krudo once', () => {
    const userStop = { hooks: [{ type: 'command', command: 'my-custom-check' }] }
    const existing = JSON.stringify({ hooks: { Stop: [userStop] } })
    const result = mergeSettings(existing, claudeHooks())
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as { hooks: { Stop: unknown[]; PostToolUse: unknown[]; PreToolUse: unknown[] } }
    // User's Stop is kept.
    const stopGroups = parsed.hooks.Stop
    expect(
      stopGroups.some((g: unknown) => {
        const group = g as { hooks: Array<{ command: string }> }
        return group.hooks.some((h) => h.command === 'my-custom-check')
      })
    ).toBe(true)
    // Krudo's Stop is there too.
    expect(
      stopGroups.some((g: unknown) => {
        const group = g as { hooks: Array<{ command: string }> }
        return group.hooks.some((h) => h.command.includes('krudo done'))
      })
    ).toBe(true)
    // Merging twice gives the same text.
    const result2 = mergeSettings(text, claudeHooks())
    expect((result2 as { text: string }).text).toBe(text)
  })
})

// ---------------------------------------------------------------------------
// m10-010: claudeMcp and mergeMcpConfig
// ---------------------------------------------------------------------------

describe('mergeMcpConfig (m10-010)', () => {
  it('on no file gives a settings file with only krudo', () => {
    const result = mergeMcpConfig(undefined)
    expect(result).not.toHaveProperty('reason')
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as { mcpServers: Record<string, unknown> }
    expect(parsed.mcpServers).toHaveProperty('krudo')
    expect(Object.keys(parsed.mcpServers)).toHaveLength(1)
  })

  it('a server that is already there is kept and krudo is added', () => {
    const existing = JSON.stringify({ mcpServers: { playground: { command: 'node', args: ['server.mjs'] } } })
    const result = mergeMcpConfig(existing)
    expect(result).not.toHaveProperty('reason')
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as { mcpServers: Record<string, unknown> }
    expect(parsed.mcpServers).toHaveProperty('playground')
    expect(parsed.mcpServers).toHaveProperty('krudo')
  })

  it('merging twice gives the same text', () => {
    const result1 = mergeMcpConfig(undefined)
    const text1 = (result1 as { text: string }).text
    const result2 = mergeMcpConfig(text1)
    const text2 = (result2 as { text: string }).text
    expect(text2).toBe(text1)
  })

  it('a file that is not JSON gives a reason', () => {
    const result = mergeMcpConfig('not json at all')
    expect(result).toHaveProperty('reason')
  })

  it('names the file in the reason, for the hosts that share the mcpServers shape', () => {
    const result = mergeMcpConfig('not json at all', '.pi/mcp.json')
    expect(result).toEqual({ reason: 'existing .pi/mcp.json is not valid JSON' })
  })

  it('a short array is written on one line, as a formatter keeps it', () => {
    const text = (mergeMcpConfig(undefined) as { text: string }).text
    expect(text).toContain('"args": ["--no-install", "krudo", "daemon", "mcp"]')
  })
})

// ---------------------------------------------------------------------------
// MCP entry for opencode
// ---------------------------------------------------------------------------

describe('mergeOpenCodeConfig', () => {
  it('on no file gives the opencode schema and only the krudo server', () => {
    const result = mergeOpenCodeConfig(undefined)
    expect(result).not.toHaveProperty('reason')
    const text = (result as { text: string }).text
    const parsed = JSON.parse(text) as { $schema: string; mcp: { servers: Record<string, unknown> } }
    expect(parsed.$schema).toBe('https://opencode.ai/config.json')
    expect(parsed.mcp.servers).toEqual({
      krudo: { type: 'local', command: ['npx', '--no-install', 'krudo', 'daemon', 'mcp'] }
    })
    expect(text).toContain('"$schema": "https://opencode.ai/config.json"')
  })

  it('leaves a file without the schema line to opencode, which adds it itself', () => {
    const result = mergeOpenCodeConfig('{ "model": "some/model" }\n')
    const parsed = JSON.parse((result as { text: string }).text) as Record<string, unknown>
    expect(parsed).not.toHaveProperty('$schema')
  })

  it('keeps the other settings and servers', () => {
    const existing = JSON.stringify({
      model: 'some/model',
      mcp: { timeout: { startup: 1000 }, servers: { context7: { type: 'remote', url: 'https://example.com/mcp' } } }
    })
    const result = mergeOpenCodeConfig(existing)
    expect(result).not.toHaveProperty('reason')
    const parsed = JSON.parse((result as { text: string }).text) as {
      model: string
      mcp: { timeout: unknown; servers: Record<string, unknown> }
    }
    expect(parsed.model).toBe('some/model')
    expect(parsed.mcp.timeout).toEqual({ startup: 1000 })
    expect(parsed.mcp.servers).toHaveProperty('context7')
    expect(parsed.mcp.servers).toHaveProperty('krudo')
  })

  it('a short array is written on one line, as a formatter keeps it', () => {
    const text = (mergeOpenCodeConfig(undefined) as { text: string }).text
    expect(text).toContain('"command": ["npx", "--no-install", "krudo", "daemon", "mcp"]')
  })

  it('merging twice gives the same text', () => {
    const text1 = (mergeOpenCodeConfig(undefined) as { text: string }).text
    const text2 = (mergeOpenCodeConfig(text1) as { text: string }).text
    expect(text2).toBe(text1)
  })

  it('a file that is not JSON gives a reason', () => {
    const result = mergeOpenCodeConfig('not json at all')
    expect(result).toHaveProperty('reason')
  })
})
