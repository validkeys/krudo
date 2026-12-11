import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { scan, testingLayerFiles } from '../src/scan.js'

const repo = join(import.meta.dirname, '../../..')
const exampleKrudo = join(repo, 'examples/cart/krudo')

describe('scan: skipped-test', () => {
  it('it.skip on line 3 gives one finding on line 3', () => {
    const text = `import { it } from 'vitest'\n// test\nit.skip('x', () => {})\n`
    const findings = scan('test.ts', text)
    const f = findings.filter((f) => f.rule === 'skipped-test')
    expect(f).toHaveLength(1)
    expect(f[0]!.line).toBe(3)
  })

  it('xtest and xit are reported as skipped-test', () => {
    const text = `xtest('x', () => {})\nxit('y', () => {})\n`
    const findings = scan('test.ts', text)
    const rules = findings.map((f) => f.rule)
    expect(rules.filter((r) => r === 'skipped-test')).toHaveLength(2)
  })
})

describe('scan: sleep', () => {
  it('Effect.sleep gives a sleep finding', () => {
    const text = `const x = Effect.sleep(100)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'sleep')).toBe(true)
  })

  it('waitForTimeout gives a sleep finding', () => {
    const text = `await page.waitForTimeout(500)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'sleep')).toBe(true)
  })
})

describe('scan: stub', () => {
  it('vi.mock gives a stub finding', () => {
    const text = `vi.mock('./module', () => ({}))\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(true)
  })

  it('a krudo-stub comment on the line above removes the finding', () => {
    const text = `// krudo-stub: this is a real reason\nvi.mock('./module', () => ({}))\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(false)
  })

  it('an empty reason does not suppress the finding', () => {
    const text = `// krudo-stub:\nvi.mock('./module', () => ({}))\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(true)
  })

  it('the same keyword inside a comment is not reported', () => {
    const text = `// vi.mock is not called here\nconst x = 1\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(false)
  })
})

describe('scan: retry', () => {
  it('Effect.retry gives a retry finding', () => {
    const text = `yield* Effect.retry(effect, { times: 3 })\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'retry')).toBe(true)
  })

  it('a retries count gives a retry finding', () => {
    const text = `const opts = { retries: 3 }\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'retry')).toBe(true)
  })
})

describe('scan: implementation-check', () => {
  it('SELECT inside a claim file gives implementation-check', () => {
    const text = `const q = 'SELECT * FROM items'\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'implementation-check')).toBe(true)
  })

  it('a mock assertion gives implementation-check', () => {
    const text = `expect(mock).toHaveBeenCalledWith(1)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'implementation-check')).toBe(true)
  })
})

describe('scan: tautology', () => {
  it('assert.equal(total, total) gives tautology', () => {
    const text = `assert.equal(total, total)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'tautology')).toBe(true)
  })

  it('expect(true) gives tautology', () => {
    const text = `expect(true)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'tautology')).toBe(true)
  })
})

describe('scan: the example cart krudo', () => {
  it('every file of examples/cart/krudo gives no finding', () => {
    const files = testingLayerFiles(join(repo, 'examples/cart'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const findings = scan(file, text)
      if (findings.length > 0) {
        // Show which file has findings for debugging.
        console.log('findings in', file, findings)
      }
      expect(findings, file).toHaveLength(0)
    }
  })
})

describe('testingLayerFiles', () => {
  it('returns the three requirement files, the feature file, env.ts and the three executors, and no src file', () => {
    const files = testingLayerFiles(join(repo, 'examples/cart'))
    // Check that all files are under examples/cart/krudo.
    for (const file of files) {
      expect(file).toContain(exampleKrudo)
    }
    // Should include the three requirement files.
    expect(files.some((f) => f.includes('CART-R.add-to-cart.ts'))).toBe(true)
    expect(files.some((f) => f.includes('CART-R.cannot-add-out-of-stock.ts'))).toBe(true)
    expect(files.some((f) => f.includes('CART-R.must-be-signed-in.ts'))).toBe(true)
    // Should include the feature file.
    expect(files.some((f) => f.includes('CART-F.shopping-cart.feature.ts'))).toBe(true)
    // Should include env.ts.
    expect(files.some((f) => f.endsWith('krudo/env.ts'))).toBe(true)
    // Should include the executors.
    expect(files.some((f) => f.includes('executors/'))).toBe(true)
    // Must NOT include any file under src.
    expect(files.every((f) => !f.includes('/src/'))).toBe(true)
  })
})
