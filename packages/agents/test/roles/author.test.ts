import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import { author, type AuthorInput, type AuthorOutput } from '../../src/roles/author.js'

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

/** A scripted port that answers from a list in order. */
const makePort = (answers: Array<unknown>): ModelPort => {
  let index = 0
  return {
    ask: () =>
      Effect.sync(() => {
        const answer = answers[index++]
        if (answer instanceof Error) throw answer
        return answer
      })
  }
}

/** A well-formed AuthorOutput with a feature file and a requirement file. */
const goodOutput: AuthorOutput = {
  files: [
    {
      path: 'krudo/SHOP-F.shopping-cart.feature.ts',
      exportName: 'ShoppingCart',
      what: 'feature',
      requirementNumber: undefined,
      source: `import { feature } from '@krudo/core'\nexport const ShoppingCart = feature('Shopping cart')\n`
    },
    {
      path: 'krudo/SHOP-R.add-item.ts',
      exportName: 'addItem',
      what: 'requirement',
      requirementNumber: 1,
      source: `import { requirement, executor } from '@krudo/core'\nimport { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'\nexport const addItem = requirement('A shopper can add an item', ShoppingCart).pipe(\n  executor(Api, {\n    act: () => Effect.succeed(undefined),\n    observe: () => Effect.succeed(undefined)\n  })\n)\n`
    }
  ],
  notes: []
}

/** A minimal AuthorInput. */
const makeInput = (overrides?: Partial<AuthorInput>): AuthorInput => ({
  requirements: [
    {
      n: 1,
      name: 'A shopper can add an item',
      outcome: 'The item appears in the cart',
      behaviour: 'new',
      placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' }
    }
  ],
  rewriteFiles: [],
  requirementNumbers: [1],
  boundaries: ['Api'],
  patterns: {
    handles: 'export class Api ...',
    factories: undefined,
    exampleClaim: undefined,
    config: undefined
  },
  existingClaimFiles: [],
  ...overrides
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a well-formed output passes the gate', () => {
  const reasons = author.gate(goodOutput, makeInput())
  expect(reasons).toHaveLength(0)
})

it('a requirement it was asked to write with no file of its own is refused by its number', () => {
  const output: AuthorOutput = {
    files: [
      // Only a feature file, no requirement file for n=1
      goodOutput.files[0]!
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('1')
})

it('a path outside krudo/ is refused', () => {
  const output: AuthorOutput = {
    files: [
      {
        ...goodOutput.files[1]!,
        path: 'src/some-file.ts'
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/krudo/)
})

it('a path with .. is refused', () => {
  const output: AuthorOutput = {
    files: [
      {
        ...goodOutput.files[1]!,
        path: 'krudo/../src/evil.ts'
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('a path that does not end in .ts is refused', () => {
  const output: AuthorOutput = {
    files: [
      {
        ...goodOutput.files[1]!,
        path: 'krudo/SHOP-R.add-item.js'
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('a source that never declares its exportName is refused', () => {
  const output: AuthorOutput = {
    files: [
      {
        ...goodOutput.files[1]!,
        exportName: 'addItem',
        source: `import { requirement } from '@krudo/core'\nexport const wrongName = requirement('something')\n`
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('addItem')
})

it('a requirement file with no executor is refused', () => {
  const output: AuthorOutput = {
    files: [
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: `import { requirement } from '@krudo/core'\nexport const addItem = requirement('A shopper can add an item')\n`
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/executor/)
})

it('a path that is an existing claim file is refused when it was not given to rewrite', () => {
  const inputWithExisting = makeInput({
    existingClaimFiles: ['krudo/SHOP-R.add-item.ts']
  })
  const output: AuthorOutput = {
    files: [goodOutput.files[1]!],
    notes: []
  }
  const reasons = author.gate(output, inputWithExisting)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('SHOP-R.add-item.ts')
})

it('a path that is an existing claim file is accepted when it was given to rewrite', () => {
  const inputWithRewrite = makeInput({
    existingClaimFiles: ['krudo/SHOP-R.add-item.ts'],
    rewriteFiles: ['krudo/SHOP-R.add-item.ts']
  })
  const reasons = author.gate(goodOutput, inputWithRewrite)
  expect(reasons).toHaveLength(0)
})

// ---------------------------------------------------------------------------
// Schema and runRole tests
// ---------------------------------------------------------------------------

it.effect('runRole with a scripted port proposes on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodOutput])
    const proposal = yield* runRole(author, makeInput(), author.instructions, port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
    expect(proposal.output?.files).toHaveLength(2)
  })
)
