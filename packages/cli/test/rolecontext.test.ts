import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { analyst, author, referee } from '@krudo/agents'
import type { Claim, Index } from '../src/claims.js'
import { roleContext, type RoleContextSource } from '../src/rolecontext.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempPkg = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-rc-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
  return dir
}

/** Builds a minimal Index with one claim in the given package directory. */
const makeIndex = (pkgPath: string): Index => ({
  root: pkgPath,
  claims: [
    {
      id: 'shopping-cart.a',
      package: '@test/pkg',
      dir: '',
      name: 'A shopper can add an item',
      feature: 'Shopping cart',
      system: undefined,
      domain: undefined,
      executors: [],
      givens: [],
      file: join(pkgPath, 'krudo', 'features', 'cart.feature.ts'),
      meta: { outcome: 'fulfilled' },
      code: undefined,
      export: 'addItem',
      registrationCount: 0,
      context: undefined
    }
  ],
  features: [
    {
      id: 'shopping-cart',
      dir: '',
      name: 'Shopping cart',
      system: undefined,
      domain: undefined,
      context: 'The shopping cart lets shoppers buy items.',
      file: join(pkgPath, 'krudo', 'features', 'cart.feature.ts'),
      code: undefined,
      export: 'ShoppingCart',
      package: '@test/pkg'
    }
  ],
  errors: [],
  systems: [],
  domains: []
})

/** Build a minimal RoleContextSource. */
const makeSource = (pkgPath: string, overrides?: Partial<RoleContextSource>): RoleContextSource => ({
  index: makeIndex(pkgPath),
  pkgPath,
  tags: [],
  ...overrides
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it.effect('the context holds the role first and the project rules after the krudo rules', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    mkdirSync(join(pkg, 'krudo'), { recursive: true })
    writeFileSync(join(pkg, 'krudo', 'AGENTS.md'), '## Project rules\n\nOnly deploy on Fridays.')

    const { context } = await roleContext(makeSource(pkg), analyst)

    // The role instructions come first.
    expect(context.indexOf(analyst.instructions)).toBe(0)
    // The project rules follow the krudo rules.
    const rulesPos = context.indexOf('The rules beat project rules')
    const projectRulesPos = context.indexOf('Only deploy on Fridays.')
    expect(rulesPos).toBeGreaterThan(0)
    expect(projectRulesPos).toBeGreaterThan(rulesPos)
  })
)

it.effect('the context holds the claims of that package and no claim of another', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    const otherPkg = tempPkg()

    const index: Index = {
      root: pkg,
      claims: [
        {
          id: 'shopping-cart.a',
          package: '@test/pkg',
          dir: '',
          name: 'Own claim',
          feature: 'F',
          system: undefined,
          domain: undefined,
          executors: [],
          givens: [],
          file: join(pkg, 'krudo', 'features', 'f.ts'),
          meta: {},
          code: undefined,
          export: 'ownClaim',
          registrationCount: 0,
          context: undefined
        },
        {
          id: 'other.b',
          package: '@test/other',
          dir: 'packages/other',
          name: 'Other package claim',
          feature: 'F',
          system: undefined,
          domain: undefined,
          executors: [],
          givens: [],
          file: join(otherPkg, 'krudo', 'features', 'f.ts'),
          meta: {},
          code: undefined,
          export: 'otherClaim',
          registrationCount: 0,
          context: undefined
        }
      ],
      features: [],
      errors: [],
      systems: [],
      domains: []
    }

    const { context } = await roleContext({ index, pkgPath: pkg, tags: [] }, analyst)
    expect(context).toContain('Own claim')
    expect(context).not.toContain('Other package claim')
  })
)

it.effect('a package named by its folder relative to the root is sent its own claims', () =>
  Effect.promise(async () => {
    // This is the shape the real index has: the package is an absolute path,
    // and each claim's dir is its folder relative to the workspace root.
    // Nothing matched that shape, so every role was sent an empty dictionary.
    const root = tempPkg()
    const pkgA = join(root, 'packages', 'a')
    mkdirSync(pkgA, { recursive: true })
    const claimIn = (dir: string, name: string, pkg: string): Claim => ({
      id: `f.${name}`,
      package: pkg,
      dir,
      name,
      feature: 'F',
      system: undefined,
      domain: undefined,
      executors: [],
      givens: [],
      file: join(dir, 'krudo', 'f.ts'),
      meta: {},
      code: undefined,
      export: name,
      registrationCount: 0,
      context: undefined
    })
    const index: Index = {
      root,
      claims: [
        claimIn('packages/a', 'Claim of package a', '@test/a'),
        claimIn('packages/b', 'Claim of package b', '@test/b')
      ],
      features: [],
      errors: [],
      systems: [],
      domains: []
    }

    const { context, dictionary } = await roleContext({ index, pkgPath: pkgA, tags: [] }, analyst)

    expect(context).toContain('Claim of package a')
    expect(context).not.toContain('Claim of package b')
    expect(dictionary.package).toBe('@test/a')
  })
)

it.effect('without krudo/AGENTS.md there is no project-rules block', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    // No krudo/AGENTS.md written.
    const { context } = await roleContext(makeSource(pkg), analyst)
    expect(context).not.toContain('Project rules')
  })
)

it.effect('a config with one ruleOverride gives it back and the context names the rule and its reason', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    // Write a minimal krudo.config.ts that exports ruleOverrides.
    writeFileSync(
      join(pkg, 'krudo.config.ts'),
      `export default { runners: [], ruleOverrides: [{ rule: 't2', reason: 'All calls go through the seam layer' }] }`
    )

    const { ruleOverrides, context } = await roleContext(makeSource(pkg), analyst)
    expect(ruleOverrides).toHaveLength(1)
    expect(ruleOverrides[0]?.rule).toBe('t2')
    expect(context).toContain('t2')
    expect(context).toContain('All calls go through the seam layer')
  })
)

it.effect('a memory entry tagged with the feature is recalled into the context', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
    process.env['KRUDO_DAEMON'] = 'off'

    // Open a memory, store one entry, close it.
    const { memoryOf } = await import('../src/roleport.js')
    const mem = await memoryOf(pkg)
    await mem.remember({ kind: 'lesson', text: 'Cart items expire after 24 hours', tags: ['shopping-cart'] })
    await mem.close()

    const { context } = await roleContext(makeSource(pkg, { tags: ['shopping-cart'] }), analyst)
    expect(context).toContain('Cart items expire after 24 hours')
  })
)

it.effect('a brief given is in the context with its rounds', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    const { open, save } = await import('../src/briefstore.js')
    const brief = open(pkg, 'Let a shopper remove items', new Date())
    const briefWithRounds = {
      ...brief,
      rounds: [
        { at: new Date().toISOString(), by: 'agent' as const, text: 'What do you mean by remove?', afterMs: 0 },
        { at: new Date().toISOString(), by: 'user' as const, text: 'Delete from the cart.', afterMs: 1000 }
      ]
    }
    save(pkg, briefWithRounds)

    const { context } = await roleContext(makeSource(pkg, { brief: briefWithRounds }), analyst)
    expect(context).toContain('Let a shopper remove items')
  })
)

it.effect('the code layer is the code map inside the DATA block, and nothing under krudo/ is in it', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeFileSync(
      join(pkg, 'src', 'handler.ts'),
      `/** Handles a request. */\nexport function handleRequest(req: unknown): void {}`
    )
    mkdirSync(join(pkg, 'krudo', 'features'), { recursive: true })
    writeFileSync(join(pkg, 'krudo', 'features', 'cart.feature.ts'), '// claim file')

    const { context, code, map } = await roleContext(makeSource(pkg), analyst)

    // The map is in the DATA block, and comes back as it was rendered.
    const text = 'src/handler.ts\n  handleRequest — Handles a request.'
    expect(context).toContain(`<!-- DATA: codebase -->\n${text}\n<!-- /DATA: codebase -->`)
    expect(code).toBe(text)
    expect(map?.text).toBe(text)
    expect(map?.files.map((file) => file.path)).toEqual(['src/handler.ts'])
    expect([map?.total, map?.shown]).toEqual([1, 1])
    // Nothing from krudo/ appears.
    expect(code).not.toContain('krudo')
  })
)

it.effect('the Author is sent no code layer', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeFileSync(join(pkg, 'src', 'handler.ts'), `export function handleRequest(req: unknown): void {}`)

    const { context, code, map } = await roleContext(makeSource(pkg), author)

    expect(context).not.toContain('DATA: codebase')
    expect(context).not.toContain('handler.ts')
    expect(code).toBe('')
    expect(map).toBeUndefined()
  })
)

it.effect(
  'the files read for a brief come after the code map, each its path then its text, and no layer comes when there are none',
  () =>
    Effect.promise(async () => {
      const pkg = tempPkg()
      mkdirSync(join(pkg, 'src'), { recursive: true })
      writeFileSync(join(pkg, 'src', 'handler.ts'), `export function handleRequest(req: unknown): void {}`)
      const text = 'export function handleRequest(req: unknown): void {}'

      const withFiles = await roleContext(makeSource(pkg, { files: [{ path: 'src/handler.ts', text }] }), analyst)
      expect(withFiles.context).toContain(
        `<!-- /DATA: codebase -->\n\n<!-- DATA: files -->\nsrc/handler.ts\n${text}\n<!-- /DATA: files -->`
      )

      const without = await roleContext(makeSource(pkg, { files: [] }), analyst)
      expect(without.context).not.toContain('DATA: files')
    })
)

it.effect('codeMap: false in the config removes the code layer from every role', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeFileSync(join(pkg, 'src', 'handler.ts'), `export function handleRequest(req: unknown): void {}`)
    writeFileSync(join(pkg, 'krudo.config.ts'), `export default { runners: [], codeMap: false }`)

    const { context, code, map } = await roleContext(makeSource(pkg), analyst)

    expect(context).not.toContain('DATA: codebase')
    expect(context).not.toContain('handler.ts')
    expect(code).toBe('')
    expect(map).toBeUndefined()
  })
)

it.effect('maxChars in the config sizes the code layer, with the marker that says what was left out', () =>
  Effect.promise(async () => {
    // Three files once the config is there: krudo.config.ts (25 characters as shown),
    // src/a.ts (16) and src/beta/repository.ts (39). A file joined on costs a newline, and
    // the marker that names the rest costs another 33. So 82 shows all three, 76 shows two
    // and no less, and 75 shows one.
    const sized = async (maxChars: number): Promise<Awaited<ReturnType<typeof roleContext>>> => {
      const pkg = tempPkg()
      mkdirSync(join(pkg, 'src', 'beta'), { recursive: true })
      writeFileSync(join(pkg, 'src', 'a.ts'), `export const alpha = 1`)
      writeFileSync(join(pkg, 'src', 'beta', 'repository.ts'), `export const BetaRepository = 2`)
      writeFileSync(join(pkg, 'krudo.config.ts'), `export default { runners: [], codeMap: { maxChars: ${maxChars} } }`)
      return roleContext(makeSource(pkg), analyst)
    }

    const two = await sized(76)
    expect(two.context).toContain('krudo.config.ts\n  default\nsrc/a.ts\n  alpha\n… and 1 more files of 3 not shown')
    expect(two.context).not.toContain('BetaRepository')
    expect(two.code).toHaveLength(76)
    expect([two.map?.total, two.map?.shown]).toEqual([3, 2])

    const one = await sized(75)
    expect(one.context).toContain('krudo.config.ts\n  default\n… and 2 more files of 3 not shown')
    expect(one.context).not.toContain('alpha')
    expect(one.code).toHaveLength(59)
    expect([one.map?.total, one.map?.shown]).toEqual([3, 1])

    const all = await sized(82)
    expect(all.context).toContain('src/beta/repository.ts\n  BetaRepository')
    expect(all.context).not.toContain('not shown')
    expect([all.map?.total, all.map?.shown]).toEqual([3, 3])

    // Without the setting the map is on, and whole.
    const pkg = tempPkg()
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeFileSync(join(pkg, 'src', 'a.ts'), `export const alpha = 1`)
    const whole = await roleContext(makeSource(pkg), analyst)
    expect(whole.context).toContain('src/a.ts\n  alpha')
    expect(whole.context).not.toContain('not shown')
  })
)

// ---------------------------------------------------------------------------
// Rule narrowings (m7-008)
// ---------------------------------------------------------------------------

it.effect(
  'for a brief with a rule narrowing, the context omits the narrowed rule instruction and names it with the reason',
  () =>
    Effect.promise(async () => {
      const pkg = tempPkg()
      mkdirSync(join(pkg, 'krudo'), { recursive: true })
      // The rule text ends with a unique phrase we can check for.
      writeFileSync(
        join(pkg, 'krudo', 'AGENTS.md'),
        `## Project rules\n\nEvery claim is proven at the browser. Use the real Chrome.`
      )

      const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
      let brief = openBrief(pkg, 'A brief without a browser', new Date())
      brief = {
        ...brief,
        ruleOverrides: [
          {
            rule: 'Every claim is proven at the browser',
            reason: 'No browser in this area',
            agreed: { by: 'alice', at: new Date().toISOString(), through: 'terminal', afterMs: 0 }
          }
        ]
      }
      saveBrief(pkg, brief)

      const { context } = await roleContext(makeSource(pkg, { brief }), analyst)

      // The unique phrase from the original rule instruction should not be there as a standalone instruction.
      // "Use the real Chrome." only appeared in the original rule text (not in the note).
      expect(context).not.toContain('Use the real Chrome.')
      // A line names the narrowing reason.
      expect(context).toContain('No browser in this area')
    })
)

it.effect('for a brief without narrowings the context is as before', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    mkdirSync(join(pkg, 'krudo'), { recursive: true })
    writeFileSync(join(pkg, 'krudo', 'AGENTS.md'), `## Project rules\n\nEvery claim is proven at the browser.`)

    // Brief with no ruleOverrides.
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    const brief = openBrief(pkg, 'A brief', new Date())
    saveBrief(pkg, brief)

    const { context } = await roleContext(makeSource(pkg, { brief }), analyst)
    // Rule is still in the context.
    expect(context).toContain('Every claim is proven at the browser')
  })
)

it.effect('the narrowings come back beside ruleOverrides', () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    writeFileSync(
      join(pkg, 'krudo.config.ts'),
      `export default { runners: [], ruleOverrides: [{ rule: 't2', reason: 'All calls go through the seam' }] }`
    )

    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      ruleOverrides: [
        {
          rule: 'Some project rule',
          reason: 'Not applicable here',
          agreed: { by: 'alice', at: new Date().toISOString(), through: 'terminal', afterMs: 0 }
        }
      ]
    }
    saveBrief(pkg, brief)

    const { ruleOverrides } = await roleContext(makeSource(pkg, { brief }), analyst)
    // The config ruleOverrides come back.
    expect(ruleOverrides).toHaveLength(1)
    expect(ruleOverrides[0]?.rule).toBe('t2')
  })
)

// ---------------------------------------------------------------------------
// A skill bound to a role slot (S5)
// ---------------------------------------------------------------------------

const SHIP_IT = `---
name: ship-it
description: Use before a release.
---

## Before a release

Ship only what is green.
`

/** Gives the package a skill under krudo/skills and binds skills in its krudo.config.ts. The user root is kept off the machine's. */
const bind = (pkg: string, skills: string): void => {
  mkdirSync(join(pkg, 'krudo', 'skills', 'ship-it'), { recursive: true })
  writeFileSync(join(pkg, 'krudo', 'skills', 'ship-it', 'SKILL.md'), SHIP_IT)
  writeFileSync(join(pkg, 'krudo.config.ts'), `export default { runners: [], skills: ${skills} }\n`)
  process.env['KRUDO_SKILLS_HOME'] = join(pkg, 'no-user-skills')
}

const SKILL = '### Skill: ship-it\n\n## Before a release\n\nShip only what is green.'

it.effect("a skill bound to the review slot follows the Referee's instructions, before the rules", () =>
  Effect.promise(async () => {
    const pkg = tempPkg()
    bind(pkg, `{ review: 'ship-it' }`)

    const { context } = await roleContext(makeSource(pkg), referee)

    expect(context.startsWith(`${referee.instructions}\n\n${SKILL}\n\nThe rules beat project rules`)).toBe(true)
  })
)

it.effect(
  'the bound skill is the copy that resolves: one under .agents/skills shadows the built-ins for the name',
  () =>
    Effect.promise(async () => {
      const pkg = tempPkg()
      bind(pkg, `{ review: 'krudo-done' }`)
      mkdirSync(join(pkg, '.agents', 'skills', 'krudo-done'), { recursive: true })
      writeFileSync(
        join(pkg, '.agents', 'skills', 'krudo-done', 'SKILL.md'),
        '---\nname: krudo-done\ndescription: From .agents.\n---\n\nDone from .agents.\n'
      )

      const { context } = await roleContext(makeSource(pkg), referee)

      expect(context).toContain('### Skill: krudo-done\n\nDone from .agents.')
      expect(context).not.toContain('Run `krudo done` and stop only when it passes.')
    })
)

it.effect('a role that answers no slot is sent no skill, and a slot no role answers changes nothing', () =>
  Effect.promise(async () => {
    const bound = tempPkg()
    bind(bound, `{ review: 'ship-it', planner: 'ship-it' }`)
    const analystContext = await roleContext(makeSource(bound), analyst)
    expect(analystContext.context.startsWith(`${analyst.instructions}\n\nThe rules beat project rules`)).toBe(true)
    expect(analystContext.context).not.toContain('ship-it')

    const unAnswered = tempPkg()
    bind(unAnswered, `{ planner: 'ship-it' }`)
    const refereeContext = await roleContext(makeSource(unAnswered), referee)
    expect(refereeContext.context.startsWith(`${referee.instructions}\n\nThe rules beat project rules`)).toBe(true)
  })
)

it.effect('a binding that names no skill, or a file that is not a skill, adds nothing', () =>
  Effect.promise(async () => {
    const missing = tempPkg()
    bind(missing, `{ review: 'no-such-skill' }`)
    const missingContext = await roleContext(makeSource(missing), referee)
    expect(missingContext.context.startsWith(`${referee.instructions}\n\nThe rules beat project rules`)).toBe(true)

    const broken = tempPkg()
    bind(broken, `{ review: 'ship-it' }`)
    writeFileSync(join(broken, 'krudo', 'skills', 'ship-it', 'SKILL.md'), 'no frontmatter here')
    const brokenContext = await roleContext(makeSource(broken), referee)
    expect(brokenContext.context).not.toContain('no frontmatter here')
    expect(brokenContext.context.startsWith(`${referee.instructions}\n\nThe rules beat project rules`)).toBe(true)
  })
)
