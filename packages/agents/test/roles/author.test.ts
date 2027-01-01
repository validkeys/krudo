import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import { author, renderAuthorInput, type AuthorInput, type AuthorOutput } from '../../src/roles/author.js'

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
    config: undefined,
    compilerOptions: undefined
  },
  existingClaimFiles: [],
  featureFileExports: new Map(),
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

it('a file with await inside a non-async generator is refused with the parse error', () => {
  const output: AuthorOutput = {
    files: [
      {
        path: 'krudo/SHOP-R.remove-item.ts',
        exportName: 'removeItem',
        what: 'requirement',
        requirementNumber: 1,
        source: `import { Effect } from 'effect'\nimport { requirement, executor } from '@krudo/core'\nimport { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'\nexport const removeItem = requirement('A shopper can remove an item', ShoppingCart).pipe(\n  executor(Api, {\n    act: Effect.gen(function* () {\n      await page.goto('/cart')\n      return page\n    }),\n    observe: () => Effect.void\n  })\n)\n`
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, makeInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/does not parse/)
})

it('a file that parses cleanly is not refused for parsing', () => {
  const reasons = author.gate(goodOutput, makeInput())
  expect(reasons.join(' ')).not.toMatch(/does not parse/)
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

it('a path this run wrote is refused with the this-run wording, not the already-exists one', () => {
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-R.add-item.ts'],
    runWrittenFiles: ['krudo/SHOP-R.add-item.ts']
  })
  const output: AuthorOutput = {
    files: [goodOutput.files[1]!],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/written by an earlier attempt/)
  expect(reasons.join(' ')).toContain('leave it out')
  expect(reasons.join(' ')).not.toContain('already exists as a claim file')
})

it("a path left by a previous refused call gets the previous-attempt wording, not this-run's", () => {
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-R.add-item.ts'],
    runWrittenFiles: [],
    previousFiles: [{ path: 'krudo/SHOP-R.add-item.ts', source: 'export const addItem = requirement("x")' }]
  })
  const output: AuthorOutput = {
    files: [goodOutput.files[1]!],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/previous attempt's output/)
  expect(reasons.join(' ')).toContain('leave it out')
  expect(reasons.join(' ')).not.toMatch(/written by an earlier attempt/)
  expect(reasons.join(' ')).not.toContain('already exists as a claim file')
})

it("a path from before the run keeps today's already-exists wording", () => {
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-R.add-item.ts'],
    runWrittenFiles: ['krudo/SHOP-R.some-other-file.ts']
  })
  const output: AuthorOutput = {
    files: [goodOutput.files[1]!],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('already exists as a claim file')
  expect(reasons.join(' ')).toContain('The Author may not create it unless it was given to rewrite')
})

it('runWrittenFiles absent behaves exactly as today', () => {
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-R.add-item.ts'],
    runWrittenFiles: undefined
  })
  const output: AuthorOutput = {
    files: [goodOutput.files[1]!],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('already exists as a claim file')
})

it('a requirement file at a path owned by another requirement is refused with the owner named', () => {
  const input = makeInput({
    pathOwner: new Map([['krudo/SHOP-R.add-item-6.ts', 6]])
  })
  const output: AuthorOutput = {
    files: [{ ...goodOutput.files[1]!, path: 'krudo/SHOP-R.add-item-6.ts' }],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('belongs to requirement 6')
})

it('a requirement file at a path its own number owns is not ownership-refused', () => {
  const input = makeInput({
    pathOwner: new Map([['krudo/SHOP-R.add-item-6.ts', 6]])
  })
  const output: AuthorOutput = {
    files: [{ ...goodOutput.files[1]!, path: 'krudo/SHOP-R.add-item-6.ts', requirementNumber: 6 }],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.join(' ')).not.toMatch(/belongs to requirement/)
})

it('a feature file at a mapped path is never ownership-checked', () => {
  const input = makeInput({
    pathOwner: new Map([['krudo/SHOP-F.shopping-cart.feature.ts', 6]])
  })
  const output: AuthorOutput = {
    files: [goodOutput.files[0]!],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.join(' ')).not.toMatch(/belongs to requirement/)
})

it('pathOwner absent means no ownership refusals', () => {
  const reasons = author.gate(goodOutput, makeInput())
  expect(reasons.join(' ')).not.toMatch(/belongs to requirement/)
})

// ---------------------------------------------------------------------------
// renderAuthorInput — the patterns must reach the prompt
// ---------------------------------------------------------------------------

it('every pattern the input carries is rendered into the prompt', () => {
  const input = makeInput({
    patterns: {
      handles: 'export class Api extends Context.Service',
      factories: 'export const createUser = (name: string)',
      exampleClaim: 'export const addItem = requirement(...).pipe(executor(Api, ...))',
      config: 'defineConfig({ runners: [...] })',
      compilerOptions: undefined
    }
  })
  const rendered = renderAuthorInput(input, new Map())
  expect(rendered).toContain('export class Api extends Context.Service')
  expect(rendered).toContain('export const createUser = (name: string)')
  expect(rendered).toContain('executor(Api, ...)')
  expect(rendered).toContain('defineConfig({ runners: [...] })')
  // The patterns are the project's own code: the prompt must say to follow, not change.
  expect(rendered).toContain('follow it, do not change it')
})

it('pattern parts that are undefined are left out of the prompt', () => {
  const input = makeInput({
    patterns: {
      handles: 'export class Api',
      factories: undefined,
      exampleClaim: undefined,
      config: undefined,
      compilerOptions: undefined
    }
  })
  const rendered = renderAuthorInput(input, new Map())
  expect(rendered).toContain('export class Api')
  expect(rendered).not.toContain('Factories')
  expect(rendered).not.toContain('Example claim')
  expect(rendered).not.toContain('Runner config')
})

it('the compiler strictness text is rendered when the package sets a tracked strictness flag', () => {
  const input = makeInput({
    patterns: {
      handles: undefined,
      factories: undefined,
      exampleClaim: undefined,
      config: undefined,
      compilerOptions: '"strict": true, "noUncheckedIndexedAccess": true'
    }
  })
  const rendered = renderAuthorInput(input, new Map())
  expect(rendered).toContain("## Compiler strictness (from the package's tsconfig)")
  expect(rendered).toContain('"strict": true, "noUncheckedIndexedAccess": true')
})

it('the compiler strictness section is left out when the package sets no tracked strictness flag', () => {
  const input = makeInput({
    patterns: {
      handles: 'export class Api',
      factories: undefined,
      exampleClaim: undefined,
      config: undefined,
      compilerOptions: undefined
    }
  })
  const rendered = renderAuthorInput(input, new Map())
  expect(rendered).not.toContain('Compiler strictness')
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

// ---------------------------------------------------------------------------
// renderAuthorInput — annotation rendering for .feature.ts files
// ---------------------------------------------------------------------------

it('renderAuthorInput annotates .feature.ts files when exportAnnotations is given', () => {
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-F.shopping-cart.feature.ts', 'krudo/SHOP-R.existing-claim.ts']
  })
  const annotations = new Map([
    [
      'krudo/SHOP-F.shopping-cart.feature.ts',
      'ShoppingCart (class — Context.Tag), ShoppingCartFeature (const — Feature)'
    ]
  ])
  const rendered = renderAuthorInput(input, annotations)
  expect(rendered).toContain('krudo/SHOP-F.shopping-cart.feature.ts')
  expect(rendered).toContain('exports: ShoppingCart (class — Context.Tag), ShoppingCartFeature (const — Feature)')
  expect(rendered).toContain('krudo/SHOP-R.existing-claim.ts')
  // The un-annotated file must not have an exports: line after it
  const lines = rendered.split('\n')
  const claimLineIdx = lines.findIndex((l) => l.includes('SHOP-R.existing-claim.ts'))
  expect(claimLineIdx).toBeGreaterThan(-1)
  const nextLine = lines[claimLineIdx + 1] ?? ''
  expect(nextLine).not.toContain('exports:')
})

it('renderAuthorInput renders bare paths when exportAnnotations has no entry for the file', () => {
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-F.shopping-cart.feature.ts']
  })
  const rendered = renderAuthorInput(input, new Map())
  expect(rendered).toContain('krudo/SHOP-F.shopping-cart.feature.ts')
  expect(rendered).not.toContain('exports:')
})

it('renderAuthorInput annotates rewriteFiles entries when exportAnnotations is given', () => {
  const input = makeInput({
    rewriteFiles: ['krudo/SHOP-F.shopping-cart.feature.ts'],
    existingClaimFiles: ['krudo/SHOP-F.shopping-cart.feature.ts']
  })
  const annotations = new Map([
    [
      'krudo/SHOP-F.shopping-cart.feature.ts',
      'ShoppingCart (class — Context.Tag), ShoppingCartFeature (const — Feature)'
    ]
  ])
  const rendered = renderAuthorInput(input, annotations)
  // The rewriteFiles section must also show the exports line
  const lines = rendered.split('\n')
  const rewriteLineIdx = lines.findIndex((l) => l.includes('Files you may rewrite'))
  expect(rewriteLineIdx).toBeGreaterThan(-1)
  const rewriteSection = lines.slice(rewriteLineIdx).join('\n')
  expect(rewriteSection).toContain('krudo/SHOP-F.shopping-cart.feature.ts')
  expect(rewriteSection).toContain('exports: ShoppingCart (class — Context.Tag), ShoppingCartFeature (const — Feature)')
})

// ---------------------------------------------------------------------------
// Gate — Context.Tag class detection
// ---------------------------------------------------------------------------

it('gate refuses when requirement() receives a Context.Tag class as its second argument', () => {
  const featureExports = new Map([
    [
      'krudo/SHOP-F.shopping-cart.feature.ts',
      [
        { name: 'ShoppingCart', isClass: true },
        { name: 'ShoppingCartFeature', isClass: false }
      ] as const
    ]
  ])
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-F.shopping-cart.feature.ts'],
    featureFileExports: featureExports
  })
  const output: AuthorOutput = {
    files: [
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: [
          "import { requirement, executor } from '@krudo/core'",
          "import { ShoppingCart } from './SHOP-F.shopping-cart.feature.js'",
          "import { Effect } from 'effect'",
          "export const addItem = requirement('A shopper can add an item', ShoppingCart).pipe(",
          '  executor(Api, {',
          '    act: () => Effect.succeed(undefined),',
          '    observe: () => Effect.succeed(undefined)',
          '  })',
          ')'
        ].join('\n')
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toContain('ShoppingCart')
  expect(reasons.join(' ')).toMatch(/class.*Context\.Tag|Context\.Tag.*class/)
})

it('gate passes when requirement() receives the correct Feature const', () => {
  const featureExports = new Map([
    [
      'krudo/SHOP-F.shopping-cart.feature.ts',
      [
        { name: 'ShoppingCart', isClass: true },
        { name: 'ShoppingCartFeature', isClass: false }
      ] as const
    ]
  ])
  const input = makeInput({
    existingClaimFiles: ['krudo/SHOP-F.shopping-cart.feature.ts'],
    featureFileExports: featureExports
  })
  const output: AuthorOutput = {
    files: [
      {
        path: 'krudo/SHOP-R.add-item.ts',
        exportName: 'addItem',
        what: 'requirement',
        requirementNumber: 1,
        source: [
          "import { requirement, executor } from '@krudo/core'",
          "import { ShoppingCartFeature } from './SHOP-F.shopping-cart.feature.js'",
          "import { Effect } from 'effect'",
          "export const addItem = requirement('A shopper can add an item', ShoppingCartFeature).pipe(",
          '  executor(Api, {',
          '    act: () => Effect.succeed(undefined),',
          '    observe: () => Effect.succeed(undefined)',
          '  })',
          ')'
        ].join('\n')
      }
    ],
    notes: []
  }
  const reasons = author.gate(output, input)
  expect(reasons.filter((r) => r.includes('Context.Tag') || r.includes('class'))).toHaveLength(0)
})
