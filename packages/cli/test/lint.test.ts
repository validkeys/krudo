import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { slug } from '@krudo/core'
import { afterEach, describe, vi } from 'vitest'
import {
  type Claim,
  type DomainExport,
  type FeatureExport,
  index,
  type Index,
  type SystemExport
} from '../src/claims.js'
import { main } from '../src/index.js'
import { assess, format, lintVerb, type Report } from '../src/lint.js'
import { resolveWorkspace } from '../src/workspace.js'

const fixtures = join(import.meta.dirname, 'fixtures')
const workspace = join(fixtures, 'workspace')
const noContext = 'no context — describe the business background with context() or contextFromFile()'

const claim = (name: string, feature: string, dir: string, patch: Partial<Claim> = {}): Claim => ({
  id: [
    [patch.system, patch.domain, feature]
      .filter((s): s is string => s !== undefined)
      .map(slug)
      .join('.'),
    slug(name)
  ].join('.'),
  name,
  feature,
  domain: undefined,
  system: undefined,
  export: name,
  file: `${dir}/features/${slug(feature)}.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  givens: [],
  registrationCount: 1,
  executors: [],
  meta: { outcome: 'fulfilled' },
  context: undefined,
  ...patch
})

const featureExport = (
  name: string,
  dir: string,
  file = `${dir}/features/${slug(name)}.feature.ts`
): FeatureExport => ({
  id: slug(name),
  name,
  domain: undefined,
  system: undefined,
  export: name,
  file,
  package: dir.split('/').at(-1)!,
  dir,
  context: 'What this feature is for.'
})

/** A node whose helper gives it context, with none. */
const withoutContext = <T extends { readonly context: string | undefined }>(node: T): T => ({
  ...node,
  context: undefined
})

const systemExport = (name: string, dir: string): SystemExport => ({
  id: slug(name),
  name,
  export: name,
  file: `${dir}/features/${slug(name)}.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  context: undefined
})

const domainExport = (name: string, dir: string, system: string): DomainExport => ({
  id: `${slug(system)}.${slug(name)}`,
  name,
  system,
  export: name,
  file: `${dir}/features/${slug(name)}.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  context: undefined
})

/** A workspace with nothing to report: both outcomes covered, every claim with an executor, its feature with context. */
const complete: Index = {
  root: '/repo',
  claims: [
    claim('I can add a product', 'Cart', 'packages/shop'),
    claim('I cannot add an out-of-stock product', 'Cart', 'packages/shop', { meta: { outcome: 'constrained' } })
  ],
  // Exported from another file than its claims, which must not make it look empty.
  features: [featureExport('Cart', 'packages/shop', 'packages/shop/features/index.feature.ts')],
  errors: [],
  systems: [],
  domains: []
}

const rules = (report: Report): ReadonlyArray<string> => report.results.map((result) => result.rule)

describe('the rules', () => {
  it.effect('nothing is reported when every feature covers both outcomes and every claim has an executor', () =>
    Effect.sync(() => {
      expect(assess(complete)).toEqual({ results: [], warnings: 0, errors: 0 })
    })
  )

  it.effect('a requirement without an outcome is warned about where it is declared, and its feature for neither', () =>
    Effect.sync(() => {
      const report = assess({
        ...complete,
        claims: [claim('I can add a product', 'Cart', 'packages/shop', { meta: {} })]
      })
      expect(report.results).toEqual([
        {
          rule: 'missing-outcome',
          severity: 'warn',
          id: 'cart.i-can-add-a-product',
          file: 'packages/shop/features/cart.feature.ts',
          message: 'outcome not set — is this fulfilled or constrained?'
        },
        expect.objectContaining({ rule: 'no-constrained', id: 'cart' }),
        expect.objectContaining({ rule: 'no-fulfilled', id: 'cart' })
      ])
      expect(report).toMatchObject({ warnings: 3, errors: 0 })
    })
  )

  it.effect('a feature is told which paths it does not cover: constrained, fulfilled or both', () =>
    Effect.sync(() => {
      const none = { meta: {} }
      const constrained = { meta: { outcome: 'constrained' as const } }
      const two = (first: Partial<Claim>, second: Partial<Claim>) => [
        claim('I can add a product', 'Cart', 'packages/shop', first),
        claim('I can remove a product', 'Cart', 'packages/shop', second)
      ]
      const covers = (claims: ReadonlyArray<Claim>) =>
        rules(assess({ ...complete, claims })).filter((rule) => rule !== 'missing-outcome')
      expect(covers(two({}, constrained))).toEqual([])
      expect(covers(two({}, none))).toEqual(['no-constrained'])
      expect(covers(two(none, none))).toEqual(['no-constrained', 'no-fulfilled'])
      expect(covers(two(constrained, constrained))).toEqual(['no-fulfilled'])
      expect(assess({ ...complete, claims: two(none, none) }).results[2]).toMatchObject({
        rule: 'no-constrained',
        severity: 'warn',
        id: 'cart',
        file: 'packages/shop/features/cart.feature.ts'
      })
    })
  )

  it.effect('features of the same name in two packages, or under two domains, are judged apart', () =>
    Effect.sync(() => {
      const report = assess({
        ...complete,
        claims: [
          ...complete.claims,
          claim('I can add a gift card', 'Cart', 'packages/api'),
          claim('I can change my password', 'Settings', 'packages/shop', { domain: 'Account' }),
          claim('I can change the theme', 'Settings', 'packages/shop', {
            domain: 'Admin',
            meta: { outcome: 'constrained' }
          })
        ],
        features: []
      })
      expect(report.results.map((result) => [result.rule, result.id, result.file])).toEqual([
        ['no-constrained', 'cart', 'packages/api/features/cart.feature.ts'],
        ['no-constrained', 'account.settings', 'packages/shop/features/settings.feature.ts'],
        ['no-fulfilled', 'admin.settings', 'packages/shop/features/settings.feature.ts']
      ])
    })
  )

  it.effect('an exported feature with no claims is empty, wherever its claims would have been declared', () =>
    Effect.sync(() => {
      const report = assess({
        ...complete,
        features: [...complete.features, featureExport('Wishlist', 'packages/shop')]
      })
      expect(report.results).toEqual([
        {
          rule: 'empty-feature',
          severity: 'warn',
          id: 'wishlist',
          file: 'packages/shop/features/wishlist.feature.ts',
          message: 'no requirements — add one, or remove the feature'
        }
      ])
    })
  )

  it.effect(
    'a system, domain or feature with no context is warned about, once per path; a requirement is not asked',
    () =>
      Effect.sync(() => {
        const report = assess({
          ...complete,
          systems: [systemExport('Shop', 'packages/shop')],
          domains: [domainExport('Checkout', 'packages/shop', 'Shop')],
          // Exported from two files, the feature is one to report, where it is first declared.
          features: [
            withoutContext(featureExport('Cart', 'packages/shop')),
            withoutContext(featureExport('Cart', 'packages/shop', 'packages/shop/features/again.feature.ts'))
          ]
        })
        expect(report.results).toEqual([
          {
            rule: 'no-context',
            severity: 'warn',
            id: 'shop',
            file: 'packages/shop/features/shop.feature.ts',
            message: noContext
          },
          {
            rule: 'no-context',
            severity: 'warn',
            id: 'shop.checkout',
            file: 'packages/shop/features/checkout.feature.ts',
            message: noContext
          },
          {
            rule: 'no-context',
            severity: 'warn',
            id: 'cart',
            file: 'packages/shop/features/cart.feature.ts',
            message: noContext
          }
        ])
        expect(report).toMatchObject({ warnings: 3, errors: 0 })
      })
  )

  it.effect('a feature exported from several files has context if any of them gives it one', () =>
    Effect.sync(() => {
      const report = assess({
        ...complete,
        features: [
          withoutContext(featureExport('Cart', 'packages/shop')),
          featureExport('Cart', 'packages/shop', 'packages/shop/features/again.feature.ts')
        ]
      })
      expect(report.results).toEqual([])
    })
  )

  it.effect('a claim no executor is piped onto is warned about', () =>
    Effect.sync(() => {
      const bare = claim('I can add a product', 'Cart', 'packages/shop', { registrationCount: 0 })
      const { results } = assess({ ...complete, claims: [bare, complete.claims[1]!] })
      expect(results).toEqual([
        {
          rule: 'no-executor',
          severity: 'warn',
          id: 'cart.i-can-add-a-product',
          file: 'packages/shop/features/cart.feature.ts',
          message: 'no executor piped onto it in this file — never run as declared'
        }
      ])
    })
  )

  it.effect('two requirements with one id are an error that names where each is declared', () =>
    Effect.sync(() => {
      const report = assess({
        ...complete,
        claims: [
          ...complete.claims,
          claim('I can add a product', 'Cart', 'packages/api'),
          claim('I cannot add a gift card', 'Cart', 'packages/api', { meta: { outcome: 'constrained' } })
        ]
      })
      expect(report.results).toEqual([
        {
          rule: 'duplicate-id',
          severity: 'error',
          id: 'cart.i-can-add-a-product',
          file: 'packages/shop/features/cart.feature.ts',
          message: 'also declared in packages/api/features/cart.feature.ts'
        }
      ])
      expect(report).toMatchObject({ warnings: 0, errors: 1 })
    })
  )

  it.effect('results come rule by rule, in the order the help lists them', () =>
    Effect.sync(() => {
      const report = assess({
        ...complete,
        claims: [
          claim('I can add a product', 'Cart', 'packages/shop', { registrationCount: 0, meta: {} }),
          claim('I can add a product', 'Cart', 'packages/api')
        ],
        features: [featureExport('Cart', 'packages/shop'), withoutContext(featureExport('Wishlist', 'packages/shop'))]
      })
      expect(rules(report)).toEqual([
        'missing-outcome',
        'no-constrained',
        'no-fulfilled',
        'no-constrained',
        'empty-feature',
        'no-context',
        'no-executor',
        'duplicate-id'
      ])
      expect(report).toMatchObject({ warnings: 7, errors: 1 })
    })
  )

  it.effect('the shop fixture is warned about every rule it breaks, none of which is an error', () =>
    Effect.gen(function* () {
      const w = yield* resolveWorkspace({ start: workspace, root: join(workspace, 'packages/shop') })
      const report = assess(yield* index(w))
      expect(rules(report)).toEqual([
        'missing-outcome',
        'missing-outcome',
        'missing-outcome',
        'no-constrained',
        'no-fulfilled',
        'no-constrained',
        'no-fulfilled',
        'no-executor',
        'no-executor',
        'no-executor'
      ])
      expect(report).toMatchObject({ warnings: 10, errors: 0 })
    })
  )
})

describe('output', () => {
  it.effect('text is a block per result, then the counts', () =>
    Effect.sync(() => {
      const at = 'packages/shop/features/cart.feature.ts'
      const report: Report = {
        results: [
          {
            rule: 'missing-outcome',
            severity: 'warn',
            id: 'cart.i-can-add-a-product',
            file: at,
            message: 'outcome not set — is this fulfilled or constrained?'
          },
          {
            rule: 'duplicate-id',
            severity: 'error',
            id: 'cart.i-can-add-a-product',
            file: at,
            message: 'also declared in packages/api/features/cart.feature.ts'
          }
        ],
        warnings: 1,
        errors: 1
      }
      expect(format(report)).toBe(
        [
          '  WARN  cart.i-can-add-a-product',
          `        ${at}`,
          '        outcome not set — is this fulfilled or constrained?',
          '',
          '  ERROR cart.i-can-add-a-product',
          `        ${at}`,
          '        also declared in packages/api/features/cart.feature.ts',
          '',
          '1 warning, 1 error'
        ].join('\n')
      )
      expect(format({ results: [], warnings: 0, errors: 0 })).toBe('0 warnings, 0 errors')
    })
  )

  it.effect('JSON is the results, then the counts', () =>
    Effect.sync(() => {
      const parsed = JSON.parse(JSON.stringify(assess(complete))) as Report
      expect(Object.keys(parsed)).toEqual(['results', 'warnings', 'errors'])
      const bare = assess({
        ...complete,
        claims: [claim('I can add a product', 'Cart', 'packages/shop', { meta: {} })]
      })
      expect(Object.keys((JSON.parse(JSON.stringify(bare)) as Report).results[0] ?? {})).toEqual([
        'rule',
        'severity',
        'id',
        'file',
        'message'
      ])
    })
  )
})

describe('the command', () => {
  let stdout: string
  let stderr: string

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    stdout = ''
    stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderr += String(text)
      return true
    })
    return main(args, cwd)
  }

  afterEach(() => vi.restoreAllMocks())

  it('exits 0 with only warnings, which go to stdout', async () => {
    expect(await run(['claim', 'lint', '--root', join(fixtures, 'single')], workspace)).toBe(0)
    // Ink renders without leading indent; details have 6-space indent; long lines wrap
    expect(stdout).toContain('WARN  i-can-sign-in')
    expect(stdout).toContain('features/sign-in.feature.ts')
    expect(stdout).toContain('no requirements — add one, or remove the feature')
    expect(stdout).toContain('2 warnings, 0 errors')
    expect(stderr).toBe('')
  })

  it('exits 1 on an error, which goes to stdout', async () => {
    expect(await run(['claim', 'lint', '--root', join(fixtures, 'duplicates')], workspace)).toBe(1)
    expect(stdout).toContain('ERROR cart.i-can-add-a-product')
    expect(stdout).toContain('also declared in features/checkout.feature.ts')
    expect(stdout).toContain('3 warnings, 1 error')
    expect(stderr).toBe('')
  })

  it('exits 1 when a feature file could not be loaded, and says so on stderr', async () => {
    expect(await run(['claim', 'lint', '--root', join(workspace, 'packages/shop')], workspace)).toBe(1)
    expect(stdout).toContain('10 warnings, 0 errors')
    expect(stdout).not.toContain('could not load')
    expect(stderr).toContain('could not load features/broken.feature.ts')
  })

  it('prints the report as JSON with --json', async () => {
    expect(await run(['claim', 'lint', '--json', '--root', join(fixtures, 'duplicates')], workspace)).toBe(1)
    expect(JSON.parse(stdout)).toEqual({
      results: [
        {
          rule: 'empty-feature',
          severity: 'warn',
          id: 'wishlist',
          file: 'features/cart.feature.ts',
          message: 'no requirements — add one, or remove the feature'
        },
        {
          rule: 'no-context',
          severity: 'warn',
          id: 'cart',
          file: 'features/cart.feature.ts',
          message: noContext
        },
        {
          rule: 'no-context',
          severity: 'warn',
          id: 'wishlist',
          file: 'features/cart.feature.ts',
          message: noContext
        },
        {
          rule: 'duplicate-id',
          severity: 'error',
          id: 'cart.i-can-add-a-product',
          file: 'features/cart.feature.ts',
          message: 'also declared in features/checkout.feature.ts'
        }
      ],
      warnings: 3,
      errors: 1
    })
    expect(stderr).toBe('')
  })

  it('takes at most one package', async () => {
    expect(await run(['claim', 'lint', 'a', 'b'], workspace)).toBe(2)
    expect(stderr).toContain('lint takes at most one package')
  })
})

describe('the real binary', () => {
  it('lints the example through the TypeScript loader', () => {
    const result = spawnSync(
      'node',
      [
        join(fixtures, '../../bin/krudo.mjs'),
        'claim',
        'lint',
        '--root',
        join(import.meta.dirname, '../../../examples/cart')
      ],
      { encoding: 'utf8' }
    )
    // The example has all outcomes set; partial-removal is a new feature still awaiting constrained claims.
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    // No errors (0 errors); there may be a warning for the new partial-removal feature
    expect(result.stdout).not.toMatch(/^ERROR\b/m)
    expect(result.stdout).toMatch(/\d+ warning|0 warnings/)
  })
})

// ---------------------------------------------------------------------------
// missing-application-declaration rule
// ---------------------------------------------------------------------------

describe('missing-application-declaration rule', () => {
  const dir = 'pkg'

  const featureWithExecutors = (name: string, applications?: ReadonlyArray<string>): FeatureExport => ({
    ...featureExport(name, dir),
    applications
  })

  const claimWithExecutors = (featureName: string): Claim => ({
    ...claim('I can search', featureName, dir),
    executors: ['api'],
    registrationCount: 1
  })

  it.effect('fires when config has services and feature has no applications', () =>
    Effect.sync(() => {
      const feature = featureWithExecutors('Search')
      const c = claimWithExecutors('Search')
      const report = assess({ claims: [c], features: [feature], systems: [], domains: [] }, { servicesCount: 1 })
      const rule = report.results.find((r) => r.rule === 'missing-application-declaration')
      expect(rule).toBeDefined()
      expect(rule?.severity).toBe('warn')
      expect(rule?.message).toContain('1 service(s)')
    })
  )

  it.effect('does not fire when feature has applications declared', () =>
    Effect.sync(() => {
      const feature = featureWithExecutors('Search', ['postgres'])
      const c = claimWithExecutors('Search')
      const report = assess({ claims: [c], features: [feature], systems: [], domains: [] }, { servicesCount: 1 })
      const rule = report.results.find((r) => r.rule === 'missing-application-declaration')
      expect(rule).toBeUndefined()
    })
  )

  it.effect('does not fire when config has no services', () =>
    Effect.sync(() => {
      const feature = featureWithExecutors('Search')
      const c = claimWithExecutors('Search')
      // No servicesCount passed, defaults to 0
      const report = assess({ claims: [c], features: [feature], systems: [], domains: [] })
      const rule = report.results.find((r) => r.rule === 'missing-application-declaration')
      expect(rule).toBeUndefined()
    })
  )

  it.effect('does not fire when feature has no executors', () =>
    Effect.sync(() => {
      const feature = featureWithExecutors('Search')
      // No executors — registrationCount is 0
      const c = { ...claim('I can search', 'Search', dir), registrationCount: 0, executors: [] }
      const report = assess({ claims: [c], features: [feature], systems: [], domains: [] }, { servicesCount: 1 })
      const rule = report.results.find((r) => r.rule === 'missing-application-declaration')
      expect(rule).toBeUndefined()
    })
  )
})

// ---------------------------------------------------------------------------
// lintVerb: the verb layer
// ---------------------------------------------------------------------------

describe('lintVerb', () => {
  let stdout: string
  // stderr is captured by the spy but not asserted in this describe block
  let _stderr: string

  const runCmd = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    stdout = ''
    _stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      _stderr += String(text)
      return true
    })
    return main(args, cwd)
  }

  afterEach(() => vi.restoreAllMocks())

  it('--json prints JSON that deep-equals the result of lintVerb.run', async () => {
    const args = ['--root', join(fixtures, 'duplicates'), '--json']
    const exitCode = await runCmd(['claim', 'lint', ...args], workspace)
    const verbResult = await lintVerb.run(args, workspace)
    expect(JSON.parse(stdout)).toEqual(verbResult.result)
    expect(exitCode).toBe(verbResult.exit)
  })

  it('the command exits with the exit of the verb', async () => {
    // duplicates fixture has an error — both should exit 1
    const args = ['--root', join(fixtures, 'duplicates')]
    const exitCode = await runCmd(['claim', 'lint', ...args], workspace)
    const verbResult = await lintVerb.run(args, workspace)
    expect(exitCode).toBe(verbResult.exit)
    expect(exitCode).toBe(1)
  })

  it('a warning alone still exits 0', async () => {
    const args = ['--root', join(fixtures, 'single')]
    const exitCode = await runCmd(['claim', 'lint', ...args], workspace)
    const verbResult = await lintVerb.run(args, workspace)
    expect(exitCode).toBe(0)
    expect(verbResult.exit).toBe(0)
  })

  it('an error exits 1 and the reason is in the result', async () => {
    const args = ['--root', join(fixtures, 'duplicates'), '--json']
    await runCmd(['claim', 'lint', ...args], workspace)
    const verbResult = await lintVerb.run(args, workspace)
    expect(verbResult.exit).toBe(1)
    expect(verbResult.result.errors).toBeGreaterThan(0)
  })
})
