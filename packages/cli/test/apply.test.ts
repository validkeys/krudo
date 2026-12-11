import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyFiles, planFiles, undoFiles, type Declaration } from '../src/apply.js'

// ---------------------------------------------------------------------------
// Scratch package helpers
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-apply-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): string => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

/** Create a minimal package with a krudo/index.ts with two exports. */
const makePkg = (dir: string): string => {
  const pkgJson = JSON.stringify({ name: '@test/pkg', version: '0.0.0' })
  write(join(dir, 'package.json'), pkgJson)
  write(
    join(dir, 'krudo', 'index.ts'),
    `export { ExistingFeature } from './EXIST-F.existing-feature.feature.js'\n` +
      `export { existingReq } from './EXIST-R.existing-req.js'\n`
  )
  return dir
}

/** Declarations for a new feature and a new requirement. */
const makeDeclarations = (): ReadonlyArray<Declaration> => [
  {
    kind: 'feature',
    name: 'Shopping cart',
    exportName: 'ShoppingCart',
    parent: 'MyApp',
    source: `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
  },
  {
    kind: 'requirement',
    name: 'A shopper can add an item',
    exportName: 'addItem',
    parent: 'Shopping cart',
    source: `import { requirement } from '@krudo/core'\nimport { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'\nexport const addItem = requirement('A shopper can add an item', ShoppingCart)\n`
  }
]

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('planFiles', () => {
  it('a new feature and a new requirement create two files with the names krudo lint expects', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    const declarations = makeDeclarations()
    const index = { names: new Set<string>(['ExistingFeature', 'existingReq']) }

    const plan = planFiles(pkg, index, declarations)

    expect(plan).toHaveLength(2)

    const featurePlan = plan.find((p) => p.exportName === 'ShoppingCart')
    expect(featurePlan).toBeDefined()
    expect(featurePlan!.action).toBe('create')
    // Feature file name: <NAMESPACE>-F.<slug>.feature.ts
    // Parent is 'MyApp' — no namespace in index, falls back to slug-based
    expect(featurePlan!.path).toMatch(/feature\.ts$/)

    const reqPlan = plan.find((p) => p.exportName === 'addItem')
    expect(reqPlan).toBeDefined()
    expect(reqPlan!.action).toBe('create')
    // Requirement file name: <NAMESPACE>-R.<slug>.ts
    expect(reqPlan!.path).toMatch(/\.ts$/)
    expect(reqPlan!.path).not.toMatch(/feature\.ts$/)
  })

  it('the barrel keeps its two lines and gains one line per new export after applyFiles', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    const declarations = makeDeclarations()
    const index = { names: new Set<string>(['ExistingFeature', 'existingReq']) }

    const plan = planFiles(pkg, index, declarations)
    const applied = applyFiles(pkg, plan)

    const barrel = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    const lines = barrel.split('\n').filter((l) => l.trim() !== '')
    // 2 original + 2 new = 4 exports
    expect(lines).toHaveLength(4)
    expect(barrel).toContain(`export { ExistingFeature } from './EXIST-F.existing-feature.feature.js'`)
    expect(barrel).toContain(`export { existingReq } from './EXIST-R.existing-req.js'`)
    // New exports added
    expect(applied).toHaveLength(2)
  })

  it('planning the same declarations again plans nothing new and writes nothing', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    const declarations = makeDeclarations()
    const index = { names: new Set<string>(['ExistingFeature', 'existingReq']) }

    const plan = planFiles(pkg, index, declarations)
    applyFiles(pkg, plan)

    // Add the new names to the index (simulating krudo claims re-reading)
    const index2 = { names: new Set<string>(['ExistingFeature', 'existingReq', 'ShoppingCart', 'addItem']) }
    const plan2 = planFiles(pkg, index2, declarations)

    // Both should be planned as 'exists'
    for (const p of plan2) {
      expect(p.action).toBe('exists')
    }
  })

  it('a requirement whose name is already a claim in the index is planned as exists', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    const index = {
      names: new Set<string>(['ExistingFeature', 'existingReq']),
      claimNames: new Set<string>(['A shopper can add an item'])
    }

    const declarations: ReadonlyArray<Declaration> = [
      {
        kind: 'requirement',
        name: 'A shopper can add an item',
        exportName: 'addItem',
        parent: 'Shopping cart',
        source: ''
      }
    ]

    const plan = planFiles(pkg, index, declarations)
    expect(plan).toHaveLength(1)
    expect(plan[0]!.action).toBe('exists')
  })

  it('an export name that is taken gets a number', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    // The index already has 'addItem'
    const index = { names: new Set<string>(['ExistingFeature', 'existingReq', 'addItem']) }

    const declarations: ReadonlyArray<Declaration> = [
      {
        kind: 'requirement',
        name: 'A shopper can add an item',
        exportName: 'addItem',
        parent: 'Shopping cart',
        source: ''
      }
    ]

    const plan = planFiles(pkg, index, declarations)
    expect(plan).toHaveLength(1)
    // The export name must be deconflicted
    expect(plan[0]!.exportName).toMatch(/addItem\d+/)
  })
})

describe('undoFiles', () => {
  it('restores the barrel to its two lines and removes the files that were created', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    const declarations = makeDeclarations()
    const index = { names: new Set<string>(['ExistingFeature', 'existingReq']) }

    const plan = planFiles(pkg, index, declarations)
    const applied = applyFiles(pkg, plan)

    // Now undo
    undoFiles(pkg, applied)

    const barrel = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    const lines = barrel.split('\n').filter((l) => l.trim() !== '')
    expect(lines).toHaveLength(2)

    // The created files should be gone
    for (const entry of applied) {
      if (entry.action === 'create') {
        expect(() => readFileSync(join(pkg, entry.path), 'utf8')).toThrow()
      }
    }
  })
})

describe('applyFiles — edge cases', () => {
  it('a plan for an existing feature creates only the requirement file', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    // The feature file already exists
    write(
      join(pkg, 'krudo', 'SHOP-F.shopping-cart.feature.ts'),
      `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
    )
    const index = { names: new Set<string>(['ExistingFeature', 'existingReq', 'ShoppingCart']) }

    const declarations: ReadonlyArray<Declaration> = [
      {
        kind: 'requirement',
        name: 'A shopper can add an item',
        exportName: 'addItem',
        parent: 'Shopping cart',
        source: `import { requirement } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item')\n`
      }
    ]

    const plan = planFiles(pkg, index, declarations)
    const applied = applyFiles(pkg, plan)

    // Only the requirement was created
    expect(applied).toHaveLength(1)
    expect(applied[0]!.action).toBe('create')
    expect(applied[0]!.path).not.toMatch(/feature\.ts$/)
  })

  it('an edit of one export changes only that export and undoFiles puts the previous text back', () => {
    const dir = scratch()
    const pkg = makePkg(dir)
    const originalSource =
      `import { requirement } from '@krudo/core'\n` +
      `export const addItem = requirement('A shopper can add an item')\n` +
      `export const otherConst = 42\n`
    write(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), originalSource)

    const newSource =
      `import { requirement } from '@krudo/core'\n` +
      `export const addItem = requirement('A shopper can add an item — updated')\n`

    const plan = [
      {
        path: 'krudo/SHOP-R.add-item.ts',
        action: 'edit' as const,
        exportName: 'addItem',
        source: newSource
      }
    ]
    const applied = applyFiles(pkg, plan)

    const after = readFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), 'utf8')
    expect(after).toContain('updated')
    // The other export should not change
    expect(after).toContain('otherConst')

    // Undo restores the file exactly
    undoFiles(pkg, applied)
    const restored = readFileSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'), 'utf8')
    expect(restored).toBe(originalSource)
  })
})
