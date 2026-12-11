import { describe, it, expect } from 'vitest'
import { claudeHooks, mergeSettings } from '../src/hooks.js'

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
