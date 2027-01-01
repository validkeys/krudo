import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { healDeps, makeHeal, type HealDeps, type HealResult } from '../src/heal.js'
import { open as openBrief, save as saveBrief, read as readBrief } from '../src/briefstore.js'
import type { Brief } from '../src/briefstore.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  delete process.env['KRUDO_MODEL_REPLAY']
  delete process.env['KRUDO_SESSION']
  delete process.env['KRUDO_EVIDENCE']
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-heal-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Replay helpers
// ---------------------------------------------------------------------------

const writeReplay = (dir: string, answers: Array<unknown>): string => {
  const replayFile = join(dir, 'replay.json')
  writeFileSync(replayFile, JSON.stringify({ answers }))
  try {
    rmSync(`${replayFile}.cursor`)
  } catch {
    // cursor doesn't exist yet, that's fine
  }
  process.env['KRUDO_MODEL_REPLAY'] = replayFile
  return replayFile
}

// ---------------------------------------------------------------------------
// Package helpers
// ---------------------------------------------------------------------------

const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'index.ts'), `export {}\n`)
  return dir
}

/**
 * A minimal claim file with one executor. The act has an old button label that
 * the test scenario pretends has changed.
 */
const CLAIM_OLD_ACT = `page.getByRole('button', { name: 'Add to basket' }).click()`
const CLAIM_NEW_ACT = `page.getByRole('button', { name: 'Add to cart' }).click()`
const CLAIM_OBSERVE = `assert.text(page.getByRole('status'), 'Added to cart')`

const makeClaimFile = (pkg: string, act = CLAIM_OLD_ACT): string => {
  const claimDir = join(pkg, 'krudo')
  const claimPath = join(claimDir, 'TEST-R.add-item.ts')
  writeFileSync(
    claimPath,
    `import { requirement, executor } from '@krudo/core'
import { Web } from '../executors/web.js'
import { Cart } from './features.js'

export const addItem = requirement('A shopper can add an item', Cart).pipe(
  executor(Web, {
    act: ${act},
    observe: ${CLAIM_OBSERVE}
  })
)
`
  )
  return claimPath
}

/** Writes a frozen brief with the claim. */
const makeFrozenBrief = (pkg: string): Brief => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'frozen',
    requirements: [
      {
        n: 1,
        name: 'A shopper can add an item',
        outcome: 'Item appears in the cart',
        givens: [],
        placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
        behaviour: 'new',
        covers: [],
        agreed: true
      }
    ]
  }
  saveBrief(pkg, brief)
  return brief
}

/** Evidence showing a failed run at the Web boundary. */
const makeFailedEvidence = (root: string, code = 'TEST-R.add-item'): void => {
  const evidenceDir = join(root, 'krudo', 'evidence')
  mkdirSync(evidenceDir, { recursive: true })
  const latest = {
    at: new Date().toISOString(),
    root,
    records: [
      {
        id: 'test-pkg.a-shopper-can-add-an-item',
        code,
        boundary: 'Web',
        vacuous: false,
        status: 'failed',
        error: "Expected button with name 'Add to basket' but got timeout"
      }
    ],
    known: { 'test-pkg.a-shopper-can-add-an-item': ['Web'] }
  }
  writeFileSync(join(evidenceDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n')
}

/** Evidence showing a passed run at the Web boundary. */
const makePassedEvidence = (root: string, code = 'TEST-R.add-item'): void => {
  const evidenceDir = join(root, 'krudo', 'evidence')
  mkdirSync(evidenceDir, { recursive: true })
  const latest = {
    at: new Date().toISOString(),
    root,
    records: [
      {
        id: 'test-pkg.a-shopper-can-add-an-item',
        code,
        boundary: 'Web',
        vacuous: false,
        status: 'passed'
      },
      {
        id: 'test-pkg.a-shopper-can-add-an-item',
        code,
        boundary: 'Web',
        vacuous: true,
        status: 'passed'
      }
    ],
    known: { 'test-pkg.a-shopper-can-add-an-item': ['Web'] }
  }
  writeFileSync(join(evidenceDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n')
}

// ---------------------------------------------------------------------------
// Two executors at one boundary
//
// Two registrations sharing the boundary `Cli` (two classes, one key). The acts
// differ, so which act the healer replaces tells which slot it targeted.
// ---------------------------------------------------------------------------

const ACT_A = `panel('first').press()`
const ACT_B = `panel('second').press()`
const NEW_ACT = `panel('new').press()`
const OBS = `check('the panel shows the receipt')`

const makeTwoCliClaimFile = (pkg: string): string => {
  const claimDir = join(pkg, 'krudo')
  const claimPath = join(claimDir, 'TEST-R.add-item.ts')
  writeFileSync(
    claimPath,
    `import { Context, Effect } from 'effect'
import { executor, feature, requirement } from '@krudo/core'

class Cli extends Context.Service<Cli, { readonly out: string }>()('Cli') {}
class CliTwo extends Context.Service<CliTwo, { readonly out: string }>()('Cli') {}

export const Cart = feature('Cart')

export const addItem = requirement('A shopper can add an item', Cart).pipe(
  executor(Cli, {
    act: ${ACT_A},
    observe: ${OBS}
  }),
  executor(CliTwo, {
    act: ${ACT_B},
    observe: ${OBS}
  })
)
`
  )
  return claimPath
}

/** Hand-writes the latest evidence: one record per executor slot at the Cli boundary. */
const makeTwoSlotEvidence = (root: string, slot0: 'passed' | 'failed', slot1: 'passed' | 'failed'): void => {
  const evidenceDir = join(root, 'krudo', 'evidence')
  mkdirSync(evidenceDir, { recursive: true })
  const record = (executorIndex: number, status: 'passed' | 'failed') => ({
    id: 'test-pkg.a-shopper-can-add-an-item',
    code: 'TEST-R.add-item',
    boundary: 'Cli',
    executorIndex,
    vacuous: false,
    status,
    ...(status === 'failed'
      ? { error: `Expected the panel to show the receipt but got timeout (slot ${executorIndex})` }
      : {})
  })
  const latest = {
    at: new Date().toISOString(),
    root,
    records: [record(0, slot0), record(1, slot1)],
    known: { 'test-pkg.a-shopper-can-add-an-item': ['Cli#0', 'Cli#1'] }
  }
  writeFileSync(join(evidenceDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n')
}

/** One rerun record at one executor slot of the Cli boundary. */
const rerunRecord = (
  executorIndex: number,
  passed: boolean,
  vacuous = false
): {
  code: string
  boundary: string
  executorIndex: number
  passed: boolean
  vacuous: boolean
  status: 'passed' | 'failed'
} => ({
  code: 'TEST-R.add-item',
  boundary: 'Cli',
  executorIndex,
  passed,
  vacuous,
  status: passed ? 'passed' : 'failed'
})

/** Fake deps whose rerun shows the given records, slot by slot. */
const depsWithRerun = (records: ReadonlyArray<ReturnType<typeof rerunRecord>>): HealDeps => ({
  runClaims: async () => records
})

// ---------------------------------------------------------------------------
// Fake deps
// ---------------------------------------------------------------------------

/**
 * Returns fake deps whose runClaims does the given thing.
 * - 'pass': evidence says the main run passed and vacuity run passed (not vacuous) → accepted
 * - 'fail': main run still fails → not accepted
 * - 'vacuous': main run passes, vacuity run fails (IS vacuous) → not accepted
 */
const makeFakeDeps = (rerunBehaviour: 'pass' | 'fail' | 'vacuous', rerunCallCount?: { count: number }) => ({
  runClaims: async (
    codes: ReadonlyArray<string>
  ): Promise<
    ReadonlyArray<{
      code: string
      boundary: string
      passed: boolean
      vacuous: boolean
      status: 'passed' | 'failed'
    }>
  > => {
    if (rerunCallCount) rerunCallCount.count++
    const code = codes[0] ?? 'TEST-R.add-item'
    if (rerunBehaviour === 'pass') {
      return [
        { code, boundary: 'Web', passed: true, vacuous: false, status: 'passed' as const },
        { code, boundary: 'Web', passed: true, vacuous: true, status: 'passed' as const }
      ]
    } else if (rerunBehaviour === 'fail') {
      return [{ code, boundary: 'Web', passed: false, vacuous: false, status: 'failed' as const }]
    } else {
      // vacuous: main passes, vacuity run fails (the check says it IS vacuous)
      return [
        { code, boundary: 'Web', passed: true, vacuous: false, status: 'passed' as const },
        { code, boundary: 'Web', passed: false, vacuous: true, status: 'failed' as const }
      ]
    }
  }
})

// ---------------------------------------------------------------------------
// Capture helpers
// ---------------------------------------------------------------------------

let stdout = ''
let stderr = ''

const capture = (): void => {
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
}

const run = async (
  args: ReadonlyArray<string>,
  cwd: string,
  deps: HealDeps = makeFakeDeps('pass')
): Promise<number> => {
  capture()
  const heal = makeHeal(deps)
  return heal.cmd.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo heal', () => {
  it('a Healer change with fake evidence that passes is accepted: file has the new act, all observes are unchanged, result holds the diff', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeFailedEvidence(pkg)
    makeClaimFile(pkg)

    // Replay: the Healer proposes changing the button label.
    writeReplay(pkg, [
      {
        kind: 'change',
        act: CLAIM_NEW_ACT,
        reason: 'The button label changed from "Add to basket" to "Add to cart"'
      }
    ])

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(true)
    expect(result.diff.before).toContain(CLAIM_OLD_ACT)
    expect(result.diff.after).toContain(CLAIM_NEW_ACT)

    // The file now has the new act.
    const claimPath = join(pkg, 'krudo', 'TEST-R.add-item.ts')
    const content = readFileSync(claimPath, 'utf8')
    expect(content).toContain(CLAIM_NEW_ACT)
    // The observe is unchanged.
    expect(content).toContain(CLAIM_OBSERVE)
    // The old act is gone.
    expect(content).not.toContain(CLAIM_OLD_ACT)
  })

  it('a change that also edits an observe is refused and the file is unchanged', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeFailedEvidence(pkg)
    makeClaimFile(pkg)

    // Replay: the Healer proposes changing both act AND observe.
    // The gate on HealerChange won't catch this — it's the fingerprint check in heal.ts that does.
    writeReplay(pkg, [
      {
        kind: 'change',
        act: `${CLAIM_NEW_ACT}\n${CLAIM_OBSERVE} // added observe`,
        reason: 'Changed both'
      }
    ])

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg, makeFakeDeps('pass'))
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(false)

    // The file is unchanged.
    const claimPath = join(pkg, 'krudo', 'TEST-R.add-item.ts')
    const content = readFileSync(claimPath, 'utf8')
    expect(content).toContain(CLAIM_OLD_ACT)
  })

  it('a change whose rerun still fails is refused and the file is restored', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeFailedEvidence(pkg)
    makeClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: CLAIM_NEW_ACT,
        reason: 'Changed act but still fails'
      }
    ])

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg, makeFakeDeps('fail'))
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(false)

    // File is restored.
    const claimPath = join(pkg, 'krudo', 'TEST-R.add-item.ts')
    const content = readFileSync(claimPath, 'utf8')
    expect(content).toContain(CLAIM_OLD_ACT)
  })

  it('a rerun that passes but whose vacuity check fails is refused (vacuous pass)', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeFailedEvidence(pkg)
    makeClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: CLAIM_NEW_ACT,
        reason: 'Changed act but observe is vacuous'
      }
    ])

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg, makeFakeDeps('vacuous'))
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(false)
    // File is restored.
    const content = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')
    expect(content).toContain(CLAIM_OLD_ACT)
  })

  it('with no failed registration in the evidence the exit is 1 and the message names krudo run', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makePassedEvidence(pkg)
    makeClaimFile(pkg)

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr).toContain('krudo run')
  })

  it('an error is printed once, on stderr, and nothing goes to stdout in text mode', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makePassedEvidence(pkg)
    makeClaimFile(pkg)

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web'], pkg)
    expect(exit).toBe(1)
    expect(stdout).toBe('')
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('no failed evidence')
  })

  it('with the real re-run and no runner in the package, the change is not confirmed, the file is put back, and it does not say the test still fails', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeFailedEvidence(pkg)
    makeClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: CLAIM_NEW_ACT,
        reason: 'The button label changed from "Add to basket" to "Add to cart"'
      }
    ])

    const heal = makeHeal(healDeps)
    capture()
    const exit = await heal.cmd.main([brief.id, 'TEST-R.add-item', '--executor', 'Web'], pkg)
    expect(exit).toBe(1)
    expect(readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')).toContain(CLAIM_OLD_ACT)
    expect(stderr).toContain('could not confirm the change')
    expect(stderr).not.toContain('still fails')
  }, 30_000)

  it('on a brief that is not frozen the exit is 1 with the state', async () => {
    const pkg = makePackage()
    let brief = openBrief(pkg, 'test brief', new Date())
    brief = { ...brief, state: 'agreed' }
    saveBrief(pkg, brief)

    makeClaimFile(pkg)

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr).toMatch(/frozen|agreed|state/i)
  })

  it('a Healer refusal adds one pending change request, writes no claim file, exits 1, and the result names krudo agree change 1', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeFailedEvidence(pkg)
    makeClaimFile(pkg)

    // Replay: the Healer refuses and states a new requirement.
    writeReplay(pkg, [
      {
        kind: 'refusal',
        refusalKind: 'new-requirement',
        newRequirement: 'A shopper can add an item using the new checkout button',
        reason: 'The checkout flow has been redesigned; act cannot be fixed without changing the promise'
      }
    ])

    const originalContent = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')

    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'Web', '--json'], pkg)
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(false)

    // The brief now has one pending change request.
    const updatedBrief = readBrief(pkg, brief.id)
    expect(updatedBrief).toBeDefined()
    const changeRequests = updatedBrief!.changeRequests as Array<{ n: number; status: string; newRequirement: string }>
    expect(changeRequests).toHaveLength(1)
    expect(changeRequests[0]!.n).toBe(1)
    expect(changeRequests[0]!.status).toBe('pending')
    expect(changeRequests[0]!.newRequirement).toContain('new checkout button')

    // No claim file was changed.
    const contentAfter = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')
    expect(contentAfter).toBe(originalContent)

    // The result names the approve command.
    expect(stderr + stdout).toContain(`krudo brief agree ${brief.id} change 1`)
  })

  // -------------------------------------------------------------------------
  // Two executors at one boundary: slot-aware heal
  // -------------------------------------------------------------------------

  it('two Cli executors both failed and no --executor: the first failed slot is healed, with a warning naming the slot on stderr', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeTwoSlotEvidence(pkg, 'failed', 'failed')
    makeTwoCliClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: NEW_ACT,
        reason: 'The first panel label changed'
      }
    ])

    // The rerun shows slot 0 passing; slot 1 still fails and must not matter.
    const deps = depsWithRerun([rerunRecord(0, true), rerunRecord(0, true, true), rerunRecord(1, false)])
    const exit = await run([brief.id, 'TEST-R.add-item', '--json'], pkg, deps)
    expect(exit).toBe(0)

    // The ambiguity warning goes to stderr (diagnostics), never into the JSON on stdout.
    expect(stderr).toContain('share boundary "Cli"')
    expect(stderr).toContain('slot 0')
    expect(stderr).toContain('--executor')

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(true)

    // The first executor's act was replaced; the second's is untouched.
    const content = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')
    expect(content).toContain(NEW_ACT)
    expect(content).toContain(ACT_B)
    expect(content.indexOf(NEW_ACT)).toBeLessThan(content.indexOf(ACT_B))
  })

  it('a rerun where the healed slot still fails is refused, even though the other executor passes', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeTwoSlotEvidence(pkg, 'failed', 'failed')
    makeTwoCliClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: NEW_ACT,
        reason: 'Tried the new label'
      }
    ])

    // Slot 0 (the healed slot) still fails; slot 1 passes. The other executor's
    // record must not satisfy the pass verdict.
    const deps = depsWithRerun([rerunRecord(0, false), rerunRecord(1, true)])
    const exit = await run([brief.id, 'TEST-R.add-item', '--json'], pkg, deps)
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(false)

    // File is restored.
    const content = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')
    expect(content).toContain(ACT_A)
    expect(content).not.toContain(NEW_ACT)
  })

  it('--executor still resolves by tag for the second executor, and the confirmation judges that slot', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeTwoSlotEvidence(pkg, 'passed', 'failed')
    makeTwoCliClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: NEW_ACT,
        reason: 'The second panel label changed'
      }
    ])

    // Slot 1 (the targeted one) passes on the rerun; slot 0 fails and must not matter.
    const deps = depsWithRerun([rerunRecord(0, false), rerunRecord(1, true), rerunRecord(1, true, true)])
    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'CliTwo', '--json'], pkg, deps)
    expect(exit).toBe(0)

    // One failed slot is no ambiguity: no warning.
    expect(stderr).not.toContain('share boundary')

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(true)

    // The second executor's act was replaced; the first's is untouched.
    const content = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')
    expect(content).toContain(ACT_A)
    expect(content).toContain(NEW_ACT)
    expect(content.indexOf(ACT_A)).toBeLessThan(content.indexOf(NEW_ACT))
  })

  it('--executor on a claim with both slots failed heals the named slot and emits no ambiguity warning', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    makeTwoSlotEvidence(pkg, 'failed', 'failed')
    makeTwoCliClaimFile(pkg)

    writeReplay(pkg, [
      {
        kind: 'change',
        act: NEW_ACT,
        reason: 'The second panel label changed'
      }
    ])

    // Slot 1 (the one --executor names) passes on the rerun; slot 0 still fails
    // but must not matter — the user disambiguated.
    const deps = depsWithRerun([rerunRecord(0, false), rerunRecord(1, true), rerunRecord(1, true, true)])
    const exit = await run([brief.id, 'TEST-R.add-item', '--executor', 'CliTwo', '--json'], pkg, deps)
    expect(exit).toBe(0)

    // The user already disambiguated: the warning must not claim slot 0.
    expect(stderr).not.toContain('share boundary')

    const result = JSON.parse(stdout) as HealResult
    expect(result.accepted).toBe(true)

    // The second executor's act was replaced; the first's is untouched.
    const content = readFileSync(join(pkg, 'krudo', 'TEST-R.add-item.ts'), 'utf8')
    expect(content).toContain(ACT_A)
    expect(content).toContain(NEW_ACT)
    expect(content.indexOf(ACT_A)).toBeLessThan(content.indexOf(NEW_ACT))
  })
})
