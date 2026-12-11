import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { patternsOf, renderPatterns, type Patterns } from '../src/patterns.js'

// ---------------------------------------------------------------------------
// Scratch package helpers
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-patterns-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// ---------------------------------------------------------------------------
// Tests against examples/cart
// ---------------------------------------------------------------------------

const EXAMPLES_CART = new URL('../../../examples/cart', import.meta.url).pathname

describe('patternsOf — examples/cart', () => {
  it('the handles start with the text of its first executor file by path', async () => {
    const patterns = await patternsOf(EXAMPLES_CART)
    expect(patterns.handles).toBeDefined()
    // The first executor file by path in examples/cart/krudo/executors/ is api.ts.
    // Its content starts with the import of Effect.
    expect(patterns.handles).toContain('export class Api')
  })

  it('factories is the text of env.ts', async () => {
    const patterns = await patternsOf(EXAMPLES_CART)
    expect(patterns.factories).toBeDefined()
    expect(patterns.factories).toContain('createUser')
  })

  it('config is the text of krudo.config.ts', async () => {
    const patterns = await patternsOf(EXAMPLES_CART)
    expect(patterns.config).toBeDefined()
    expect(patterns.config).toContain('defineConfig')
  })
})

// ---------------------------------------------------------------------------
// Tests against scratch packages
// ---------------------------------------------------------------------------

describe('patternsOf — scratch package', () => {
  it('a package with no executors folder gives no handles and no error', async () => {
    const dir = scratch()
    write(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
    write(join(dir, 'krudo', 'index.ts'), `export {}\n`)

    const patterns = await patternsOf(dir)
    expect(patterns.handles).toBeUndefined()
  })

  it('a file of more than eight thousand characters is cut at that length', async () => {
    const dir = scratch()
    write(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
    const longText = 'x'.repeat(9000)
    write(join(dir, 'krudo', 'executors', 'big.ts'), longText)

    const patterns = await patternsOf(dir)
    expect(patterns.handles).toBeDefined()
    expect(patterns.handles!.length).toBeLessThanOrEqual(8000)
  })

  it('nothing under src is ever read', async () => {
    const dir = scratch()
    write(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
    write(join(dir, 'krudo', 'executors', 'handle.ts'), `export class Api {}`)
    write(join(dir, 'src', 'secret.ts'), `export const SECRET_UNIQUE_VALUE_12345 = 'private'`)

    const patterns = await patternsOf(dir)

    // The src content must not appear in any patterns output.
    const rendered = renderPatterns(patterns)
    expect(rendered).not.toContain('SECRET_UNIQUE_VALUE_12345')
    // The handles should contain the executor file content.
    expect(patterns.handles).toContain('export class Api {}')
  })
})

// ---------------------------------------------------------------------------
// renderPatterns
// ---------------------------------------------------------------------------

describe('renderPatterns', () => {
  it('labels every part', () => {
    const patterns: Patterns = {
      handles: 'export class Api {}',
      factories: 'export const createUser = ...',
      exampleClaim: 'export const addItem = ...',
      config: 'defineConfig(...)'
    }
    const rendered = renderPatterns(patterns)
    expect(rendered).toContain('handles')
    expect(rendered).toContain('factories')
    expect(rendered).toContain('exampleClaim')
    expect(rendered).toContain('config')
    // Each part should contain its content.
    expect(rendered).toContain('export class Api {}')
    expect(rendered).toContain('createUser')
  })
})
