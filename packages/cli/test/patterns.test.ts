import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { patternsOf, strictnessOf } from '../src/patterns.js'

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
    const all = JSON.stringify(patterns)
    expect(all).not.toContain('SECRET_UNIQUE_VALUE_12345')
    // The handles should contain the executor file content.
    expect(patterns.handles).toContain('export class Api {}')
  })

  // -------------------------------------------------------------------------
  // strictnessOf — the package's compiler strictness over the tsconfig chain
  // -------------------------------------------------------------------------

  describe('strictnessOf', () => {
    it('a flag set directly in the package tsconfig is returned sorted', () => {
      const dir = scratch()
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })
      )
      expect(strictnessOf(dir)).toEqual(['exactOptionalPropertyTypes', 'noUncheckedIndexedAccess'])
    })

    it('a flag is inherited through a relative extends chain', () => {
      const dir = scratch()
      write(join(dir, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
      write(join(dir, 'tsconfig.json'), JSON.stringify({ extends: './tsconfig.base.json' }))
      expect(strictnessOf(dir)).toEqual(['noUncheckedIndexedAccess'])
    })

    it('a flag is inherited through a bare specifier extends', () => {
      const dir = scratch()
      write(
        join(dir, 'node_modules', '@scope', 'configs', 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } })
      )
      write(join(dir, 'tsconfig.json'), JSON.stringify({ extends: '@scope/configs/tsconfig.json' }))
      expect(strictnessOf(dir)).toEqual(['noUncheckedIndexedAccess'])
    })

    it('JSONC comments and trailing commas are read in both child and parent', () => {
      const dir = scratch()
      write(
        join(dir, 'tsconfig.base.json'),
        `{
  // the base config
  "compilerOptions": {
    "noUncheckedIndexedAccess": true, // on, deliberately
  },
}`
      )
      write(
        join(dir, 'tsconfig.json'),
        `{
  // the child config
  "extends": "./tsconfig.base.json", // inherit the base
  "compilerOptions": {
    "exactOptionalPropertyTypes": true,
  },
}`
      )
      expect(strictnessOf(dir)).toEqual(['exactOptionalPropertyTypes', 'noUncheckedIndexedAccess'])
    })

    it('the child wins over the parent for the same flag', () => {
      const dir = scratch()
      write(join(dir, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
      write(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: false } }))
      expect(strictnessOf(dir)).toBeUndefined()
    })

    it('a flag set only in the second entry of an array extends is found', () => {
      const dir = scratch()
      write(join(dir, 'tsconfig.first.json'), JSON.stringify({ compilerOptions: { noImplicitOverride: true } }))
      write(join(dir, 'tsconfig.second.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ extends: ['./tsconfig.first.json', './tsconfig.second.json'] })
      )
      expect(strictnessOf(dir)).toEqual(['noImplicitOverride', 'noUncheckedIndexedAccess'])
    })

    it('an earlier extends entry beats a later one for the same flag', () => {
      const dir = scratch()
      // TypeScript merges an extends array with the earliest entry highest in
      // precedence, so the earlier entry's false turns the flag off.
      write(join(dir, 'tsconfig.first.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: false } }))
      write(join(dir, 'tsconfig.second.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ extends: ['./tsconfig.first.json', './tsconfig.second.json'] })
      )
      expect(strictnessOf(dir)).toBeUndefined()
    })

    it('an unreadable extends parent is skipped and the rest of the chain still counts', () => {
      const dir = scratch()
      write(join(dir, 'tsconfig.missing.json'), JSON.stringify({ extends: './nowhere.json' }))
      write(join(dir, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ extends: ['./tsconfig.missing.json', './tsconfig.base.json'] })
      )
      expect(strictnessOf(dir)).toEqual(['noUncheckedIndexedAccess'])
    })

    it('an extends cycle terminates', () => {
      const dir = scratch()
      write(join(dir, 'tsconfig.base.json'), JSON.stringify({ extends: './tsconfig.json' }))
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ extends: './tsconfig.base.json', compilerOptions: { noUncheckedIndexedAccess: true } })
      )
      expect(strictnessOf(dir)).toEqual(['noUncheckedIndexedAccess'])
    })

    it('a package with no tsconfig returns undefined', () => {
      const dir = scratch()
      write(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
      expect(strictnessOf(dir)).toBeUndefined()
    })

    it('a tsconfig with no curated flag true returns undefined', () => {
      const dir = scratch()
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: false } })
      )
      expect(strictnessOf(dir)).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------------
  // patternsOf — the compiler-strictness block
  // -------------------------------------------------------------------------

  describe('patternsOf — compiler strictness', () => {
    it('a package whose tsconfig sets noUncheckedIndexedAccess gets a block with the flag and the non-null-assertion house rule', async () => {
      const dir = scratch()
      write(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
      write(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })
      )

      const patterns = await patternsOf(dir)
      expect(patterns.compilerOptions).toContain('noUncheckedIndexedAccess')
      expect(patterns.compilerOptions).toContain('exactOptionalPropertyTypes')
      expect(patterns.compilerOptions).toContain('parsed.errors[0]!')
    })

    it('a package with no tsconfig gets compilerOptions undefined', async () => {
      const dir = scratch()
      write(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))

      const patterns = await patternsOf(dir)
      expect(patterns.compilerOptions).toBeUndefined()
    })
  })
})
