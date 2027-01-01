import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBriefs, type BriefsResult } from '../src/briefs.js'
import { open as openBrief, save as saveBrief, type Brief } from '../src/briefstore.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-briefs-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let stdout = ''
let _stderr = ''

const capture = (): void => {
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
}

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  const briefs = makeBriefs()
  return briefs.cmd.main([...args], cwd)
}

const result = (): BriefsResult => JSON.parse(stdout) as BriefsResult

const makePackage = (): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
  return dir
}

/** Opens a brief with the given state shape and saves it. */
const openBriefWith = (pkg: string, text: string, openedAt: string, mutate: (b: Brief) => Brief): string => {
  let brief = openBrief(pkg, text, new Date(openedAt))
  brief = { ...mutate(brief), openedAt }
  saveBrief(pkg, brief)
  return brief.id
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo briefs', () => {
  it('lists the briefs most recent first, with the command that resumes each', async () => {
    const pkg = makePackage()

    // The older brief: agreed, waiting for generate.
    openBriefWith(pkg, 'An older piece of work', '2026-12-01T10:00:00.000Z', (b) => ({
      ...b,
      state: 'agreed',
      requirements: [
        {
          n: 1,
          name: 'R1',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        },
        {
          n: 2,
          name: 'R2',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ],
      proposals: []
    }))

    // The newer brief: gap-check with one proposal agreed and one pending.
    const newerId = openBriefWith(pkg, 'Remove an item from the cart', '2026-12-16T12:00:00.000Z', (b) => ({
      ...b,
      state: 'gap-check',
      requirements: [
        {
          n: 1,
          name: 'R1',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      proposals: [
        { n: 1, sentence: 'Settled gap', kind: 'other', feature: 'F', why: 'w', status: 'agreed' },
        { n: 2, sentence: 'Open gap', kind: 'other', feature: 'F', why: 'w', status: 'pending' }
      ]
    }))

    const exit = await run(['--json'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.briefs).toHaveLength(2)
    expect(out.briefs[0]!.id).toBe(newerId)
    expect(out.at).toBe('.')

    const newer = out.briefs[0]!
    expect(newer.state).toBe('gap-check')
    expect(newer.text).toBe('Remove an item from the cart')
    expect(newer.pendingGaps).toBe(1)
    expect(newer.requirementsAgreed).toBe(1)
    expect(newer.requirementsTotal).toBe(1)
    expect(newer.next).toBe(`krudo brief agree ${newerId} proposals --pass <n,n>`)
    // The top brief drives the result's next.
    expect(out.next).toBe(newer.next)

    const older = out.briefs[1]!
    expect(older.state).toBe('agreed')
    expect(older.requirementsAgreed).toBe(1)
    expect(older.requirementsTotal).toBe(2)
    expect(older.next).toBe(`krudo brief generate ${older.id}`)
  })

  it('a brief still in requirements points at answering, or agreeing when the last round was the user', async () => {
    const pkg = makePackage()
    const askingId = openBriefWith(pkg, 'New work', '2026-12-15T09:00:00.000Z', (b) => ({
      ...b,
      rounds: [{ at: '2026-12-15T09:01:00.000Z', by: 'agent', text: 'Who can do this?', afterMs: 1000 }]
    }))
    const answeredId = openBriefWith(pkg, 'Newer work', '2026-12-16T09:00:00.000Z', (b) => ({
      ...b,
      rounds: [
        { at: '2026-12-16T09:01:00.000Z', by: 'agent', text: 'Who can do this?', afterMs: 1000 },
        { at: '2026-12-16T09:02:00.000Z', by: 'user', text: 'A signed-in shopper', afterMs: 1000 }
      ]
    }))

    const exit = await run(['--json'], pkg)
    expect(exit).toBe(0)

    const out = result()
    expect(out.briefs[0]!.id).toBe(answeredId)
    expect(out.briefs[0]!.next).toBe(`krudo brief agree ${answeredId} requirements`)
    expect(out.briefs[1]!.id).toBe(askingId)
    expect(out.briefs[1]!.next).toBe(`krudo brief answer ${askingId} "<your words>"`)
  })

  it('every other state names the command that goes on: proposed, frozen, generating, closed', async () => {
    const pkg = makePackage()
    const proposedId = openBriefWith(pkg, 'A', '2026-12-10T09:00:00.000Z', (b) => ({ ...b, state: 'proposed' }))
    const frozenId = openBriefWith(pkg, 'B', '2026-12-11T09:00:00.000Z', (b) => ({ ...b, state: 'frozen' }))
    const generatingId = openBriefWith(pkg, 'C', '2026-12-12T09:00:00.000Z', (b) => ({ ...b, state: 'generating' }))
    const closedId = openBriefWith(pkg, 'D', '2026-12-13T09:00:00.000Z', (b) => ({ ...b, state: 'closed' }))

    const exit = await run(['--json'], pkg)
    expect(exit).toBe(0)

    const byId = new Map(result().briefs.map((b) => [b.id, b]))
    expect(byId.get(proposedId)!.next).toBe(`krudo brief agree ${proposedId} tests`)
    expect(byId.get(frozenId)!.next).toBe('krudo done')
    expect(byId.get(generatingId)!.next).toBe(`krudo brief generate ${generatingId}`)
    expect(byId.get(closedId)!.next).toBe('— closed')
  })

  it('names the package, not a dot, when the package is the krudo root', async () => {
    const pkg = makePackage()
    expect(await run([], pkg)).toBe(0)
    expect(stdout).toContain('Briefs at @test/pkg: none yet.')

    openBriefWith(pkg, 'A', '2026-12-10T09:00:00.000Z', (brief) => ({ ...brief, state: 'proposed' }))
    expect(await run([], pkg)).toBe(0)
    expect(stdout).toContain('Briefs at @test/pkg:')
    expect(stdout).not.toContain('none yet')
  })

  it('a positional names the package whose briefs are listed; a second, or a name that is no package, is refused', async () => {
    const root = scratch()
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'pkgs/*'\n")
    const a = join(root, 'pkgs', 'a')
    const b = join(root, 'pkgs', 'b')
    for (const [dir, name] of [
      [a, '@test/a'],
      [b, '@test/b']
    ] as const) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
      writeFileSync(join(dir, 'krudo.config.ts'), '')
    }
    openBriefWith(a, 'Work in a', '2026-12-15T09:00:00.000Z', (brief) => ({ ...brief, state: 'proposed' }))
    const idB = openBriefWith(b, 'Work in b', '2026-12-16T09:00:00.000Z', (brief) => ({
      ...brief,
      state: 'proposed'
    }))

    // From a, the positional names b: b's briefs are listed, not a's.
    const exit = await run(['@test/b', '--json'], a)
    expect(exit).toBe(0)
    const out = result()
    expect(out.briefs.map((brief) => brief.id)).toEqual([idB])
    // The text names the package that was asked for, and lists b's brief under it.
    await run(['@test/b'], a)
    expect(stdout).toContain('Briefs at @test/b:')
    expect(stdout).toContain('[proposed] Work in b')

    // A package that is named where no workspace exists at all is the
    // environment's absence, not the argument's: exit 1, as without a name.
    const nowhere = scratch()
    expect(await run(['@test/b', '--json'], nowhere)).toBe(1)

    // A name that is no package of the workspace is a usage error.
    expect(await run(['no-such-package', '--json'], a)).toBe(2)

    // A second positional is refused.
    expect(await run(['@test/a', '@test/b', '--json'], a)).toBe(2)
  })

  it('the next step is the first brief that waits, not the newest that is closed or archived', async () => {
    const pkg = makePackage()
    // An older brief in requirements, waiting for the user.
    const waitingId = openBriefWith(pkg, 'Waiting work', '2026-12-01T10:00:00.000Z', (b) => ({
      ...b,
      state: 'requirements',
      rounds: [{ at: '2026-12-01T10:01:00.000Z', by: 'agent', text: 'Who can do this?', afterMs: 1000 }]
    }))

    // A closed newest: the command's next is still the older brief's.
    openBriefWith(pkg, 'Closed work', '2026-12-16T09:00:00.000Z', (b) => ({ ...b, state: 'closed' }))
    let exit = await run(['--json'], pkg)
    expect(exit).toBe(0)
    expect(result().briefs[0]!.next).toBe('— closed')
    expect(result().next).toBe(`krudo brief answer ${waitingId} "<your words>"`)

    // An archived newest behind --all: the same.
    openBriefWith(pkg, 'Archived work', '2026-12-17T09:00:00.000Z', (b) => ({ ...b, archived: true }))
    exit = await run(['--all', '--json'], pkg)
    expect(exit).toBe(0)
    expect(result().next).toBe(`krudo brief answer ${waitingId} "<your words>"`)

    // Every listed brief closed or archived: opening a new one is the honest next step.
    const quietPkg = makePackage()
    openBriefWith(quietPkg, 'Finished work', '2026-12-18T09:00:00.000Z', (b) => ({ ...b, state: 'closed' }))
    exit = await run(['--json'], quietPkg)
    expect(exit).toBe(0)
    expect(result().next).toBe('krudo brief "<what you want>"')
  })

  it('with no briefs, it says none yet and points at krudo brief', async () => {
    const pkg = makePackage()

    const exit = await run([], pkg)
    expect(exit).toBe(0)
    expect(stdout).toContain('none yet')
    expect(stdout).toContain('krudo brief')

    await run(['--json'], pkg)
    expect(result().briefs).toHaveLength(0)
    expect(result().next).toBe('krudo brief "<what you want>"')
  })

  it('the text form shows one block per brief with the next line', async () => {
    const pkg = makePackage()
    openBriefWith(pkg, 'Remove an item from the cart', '2026-12-16T12:00:00.000Z', (b) => ({
      ...b,
      state: 'gap-check',
      proposals: [{ n: 1, sentence: 'An open gap', kind: 'other', feature: 'F', why: 'w', status: 'pending' }]
    }))

    const exit = await run([], pkg)
    expect(exit).toBe(0)
    expect(stdout).toContain('[gap-check] Remove an item from the cart')
    expect(stdout).toMatch(/next: krudo brief agree b_[0-9a-f]{12} proposals --pass <n,n>/)
  })

  it('a refactor brief shows its kind beside the state, in text and JSON, and points at generate', async () => {
    const pkg = makePackage()
    let refactor = openBrief(pkg, 'Rename the cart helper', new Date('2026-12-16T12:00:00.000Z'))
    refactor = { ...refactor, state: 'agreed', kind: 'refactor' }

    capture()
    const briefs = makeBriefs({ list: () => [refactor] })

    let exit = await briefs.cmd.main(['--json'], pkg)
    expect(exit).toBe(0)
    const out = result()
    expect(out.briefs[0]!.kind).toBe('refactor')
    expect(out.briefs[0]!.next).toBe(`krudo brief generate ${refactor.id}`)

    exit = await briefs.cmd.main([], pkg)
    expect(exit).toBe(0)
    expect(stdout).toContain('[agreed, refactor] Rename the cart helper')
  })

  it('a brief without a kind shows no kind word: the listing reads exactly as before', async () => {
    const pkg = makePackage()
    let plain = openBrief(pkg, 'Ordinary work', new Date('2026-12-16T12:00:00.000Z'))
    plain = { ...plain, state: 'agreed' }

    capture()
    const briefs = makeBriefs({ list: () => [plain] })

    let exit = await briefs.cmd.main(['--json'], pkg)
    expect(exit).toBe(0)
    expect(result().briefs[0]!.kind).toBeUndefined()

    exit = await briefs.cmd.main([], pkg)
    expect(exit).toBe(0)
    expect(stdout).toContain(`[agreed] ${plain.text}`)
    expect(stdout).not.toContain('refactor')
  })
})
