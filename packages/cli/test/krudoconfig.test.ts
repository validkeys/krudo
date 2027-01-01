import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadKrudoConfig } from '../src/krudoconfig.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-kcfg-')))
  dirs.push(dir)
  return dir
}

const writePkgJson = (dir: string): void => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('loadKrudoConfig', () => {
  it('no config gives absent', async () => {
    const dir = scratch()
    writePkgJson(dir)
    const result = await loadKrudoConfig(dir, dir)
    expect(result).toMatchObject({ absent: true })
  })

  it('a krudo.config.ts with runners, agents and ruleOverrides gives all three back and the file', async () => {
    const dir = scratch()
    writePkgJson(dir)
    // Write a plain JS config (no transpilation needed in tests).
    writeFileSync(
      join(dir, 'krudo.config.js'),
      `export default {
  runners: [],
  agents: { referee: { on: ['commit'] } },
  ruleOverrides: [{ rule: 't2', reason: 'justified' }]
};`
    )
    const result = await loadKrudoConfig(dir, dir)
    expect('absent' in result).toBe(false)
    if (!('absent' in result)) {
      expect(result.config.runners).toEqual([])
      expect(result.config.agents?.referee?.on).toContain('commit')
      expect(result.config.ruleOverrides?.[0]?.rule).toBe('t2')
      expect(result.config.ruleOverrides?.[0]?.reason).toBe('justified')
      expect(result.file).toContain('krudo.config.js')
    }
  })

  it('the codeMap setting comes back as written: off, or a size', async () => {
    const off = scratch()
    writePkgJson(off)
    writeFileSync(join(off, 'krudo.config.js'), 'export default { runners: [], codeMap: false };')
    const offResult = await loadKrudoConfig(off, off)
    expect('absent' in offResult).toBe(false)
    if (!('absent' in offResult)) expect(offResult.config.codeMap).toBe(false)

    const sized = scratch()
    writePkgJson(sized)
    writeFileSync(join(sized, 'krudo.config.js'), 'export default { runners: [], codeMap: { maxChars: 5000 } };')
    const sizedResult = await loadKrudoConfig(sized, sized)
    expect('absent' in sizedResult).toBe(false)
    if (!('absent' in sizedResult)) expect(sizedResult.config.codeMap).toEqual({ maxChars: 5000 })
  })

  it('the old array format is refused with the migration message', async () => {
    const dir = scratch()
    writePkgJson(dir)
    writeFileSync(join(dir, 'krudo.config.js'), 'export default [{ runner: "vitest", tags: [], executors: null }];')
    await expect(loadKrudoConfig(dir, dir)).rejects.toThrow('old array config')
  })

  it('a default export that is not a config object is refused', async () => {
    const dir = scratch()
    writePkgJson(dir)
    writeFileSync(join(dir, 'krudo.config.js'), 'export default "not an object";')
    await expect(loadKrudoConfig(dir, dir)).rejects.toThrow('KrudoConfig')
  })

  it('a config that binds no runner loads: a project may use krudo for its architecture alone', async () => {
    const dir = scratch()
    writePkgJson(dir)
    writeFileSync(
      join(dir, 'krudo.config.js'),
      'export default { designs: { sources: { codebaseMemory: { command: "codebase-memory-mcp" } } } };'
    )
    const result = await loadKrudoConfig(dir, dir)
    expect('absent' in result).toBe(false)
    if (!('absent' in result)) {
      expect(result.config.runners).toBeUndefined()
      const sources = result.config.designs?.sources
      expect(typeof sources === 'object' && sources.codebaseMemory?.command).toBe('codebase-memory-mcp')
    }
  })

  it('a config with a syntax error is refused, and the message keeps where the error is', async () => {
    const dir = scratch()
    writePkgJson(dir)
    writeFileSync(join(dir, 'krudo.config.ts'), 'export default { runners: []\n')
    const failure = await loadKrudoConfig(dir, dir).catch((error: unknown) => error as Error)
    expect(failure).toBeInstanceOf(Error)
    // The loader's first line names the failure; the next one says the line and the column.
    expect((failure as Error).message).toMatch(/krudo\.config\.ts:\d+:\d+/)
  })

  it('a config that throws while loading is refused with its message', async () => {
    const dir = scratch()
    writePkgJson(dir)
    writeFileSync(join(dir, 'krudo.config.js'), 'throw new Error("config broken");')
    await expect(loadKrudoConfig(dir, dir)).rejects.toThrow('config broken')
  })
})
