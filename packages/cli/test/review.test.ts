import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'
import { referee, type runRole } from '@krudo/agents'
import { makeReview, reviewVerb, type ReviewResult } from '../src/review.js'
import { open as openBrief, save as saveBrief } from '../src/briefstore.js'
import type { Brief } from '../src/briefstore.js'
import { writeLock, LOCK_VERSION, fingerprint, readLock } from '../src/lock.js'
import { readClaimSource } from '../src/source.js'

// These tests recall project memory, which runs git and opens the memory store
// as processes: about a second each when the machine is idle, more under the
// full suite, past the default limit of five.
vi.setConfig({ testTimeout: 30_000 })

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  delete process.env['KRUDO_MODEL_REPLAY']
  delete process.env['KRUDO_SESSION']
  delete process.env['KRUDO_MEMORY_HOME']
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mem-'))
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-review-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Replay helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Package helpers
// ---------------------------------------------------------------------------

const CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
class F { static _tag = 'F'; static slug = 'f' }
const ft = F as any
class App { static key = 'App'; static _tag = 'App' }
const appTag = App as any
export const r = requirement('I can do it', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () { return yield* appTag }),
    observe: (result) => Effect.gen(function* () {
      const { assert } = yield* appTag
      yield* assert.deepEqual(result, { ok: true })
    })
  })
)
`

const makePackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)
  return dir
}

// A second requirement exported from the same claim file.
const SECOND_CLAIM = `export const r2 = requirement('I can also do it', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () { return yield* appTag }),
    observe: (result) => Effect.gen(function* () {
      const { assert } = yield* appTag
      yield* assert.deepEqual(result, { ok: true })
    })
  })
)
`
const TWO_CLAIM_TEXT = CLAIM_TEXT + SECOND_CLAIM

// A second, distinct claim file for a sibling brief.
const OTHER_CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
class F { static _tag = 'F'; static slug = 'f' }
const ft = F as any
class App { static key = 'App'; static _tag = 'App' }
const appTag = App as any
export const s = requirement('I can be deferred', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () { return yield* appTag }),
    observe: (result) => Effect.gen(function* () {
      const { assert } = yield* appTag
      yield* assert.deepEqual(result, { ok: true })
    })
  })
)
`

const makeTwoClaimPackage = (name = '@test/pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), TWO_CLAIM_TEXT)
  return dir
}

const makeFrozenBrief = (pkg: string): Brief => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'frozen',
    requirements: [
      {
        n: 1,
        name: 'I can do it',
        outcome: 'It is done',
        givens: [],
        placement: { feature: 'Shopping', existing: false, reason: 'r' },
        behaviour: 'new',
        covers: [],
        agreed: true
      }
    ]
  }
  saveBrief(pkg, brief)
  return brief
}

/** A frozen brief that also placed claim files (brief.applied), saved. */
const makeFrozenBriefWithApplied = (pkg: string, applied: ReadonlyArray<string>): Brief => {
  const brief = makeFrozenBrief(pkg)
  const withApplied = { ...brief, applied }
  saveBrief(pkg, withApplied)
  return withApplied
}

/** Evidence showing the claim passed, so review has no drift fact to ask about. */
const makePassedEvidence = (pkg: string): void => {
  const evidenceDir = join(pkg, 'krudo', 'evidence')
  mkdirSync(evidenceDir, { recursive: true })
  const latest = {
    at: new Date().toISOString(),
    root: pkg,
    records: [{ id: 'I can do it', boundary: 'terminal', vacuous: false, status: 'passed' }],
    known: {}
  }
  writeFileSync(join(evidenceDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n')
}

/** Agree one claim of one claim file (merge a lock entry keyed by its export id). */
const agreeOneClaim = (pkg: string, text: string, exportId: string, file: string): void => {
  const claimPath = join(pkg, 'krudo', file)
  const src = readClaimSource(claimPath, text)
  if (!('claims' in src)) return
  const claimSrc = src.claims.find((c) => c.export === exportId)
  if (claimSrc === undefined) return
  const fp = fingerprint(
    { id: exportId, name: claimSrc.name, givens: claimSrc.givens, executors: claimSrc.executors.map((e) => e.tag) },
    claimSrc
  )
  const existing = readLock(pkg)
  writeLock(pkg, {
    version: LOCK_VERSION,
    claims: {
      ...existing?.claims,
      [exportId]: {
        id: exportId,
        file: join('krudo', file),
        hash: fp.hash,
        name: fp.name,
        givens: fp.givens,
        registrations: fp.registrations,
        observes: fp.observes,
        agreed: { by: 'alice', at: new Date().toISOString(), through: 'terminal' },
        history: [],
        notProven: []
      }
    }
  })
}

/** Agree the claim file (write a lock entry). */
const agreeClaimFile = (pkg: string): void => {
  agreeOneClaim(pkg, CLAIM_TEXT, 'r', 'r.ts')
}

// ---------------------------------------------------------------------------
// Fake deps (the model seam)
// ---------------------------------------------------------------------------

const makeNoDeps = () => ({
  gitChanged: () => [] as ReadonlyArray<string>,
  runRole: undefined as any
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

const run = async (args: ReadonlyArray<string>, cwd: string, deps = makeNoDeps()): Promise<number> => {
  capture()
  const review = makeReview(deps)
  return review.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo review', () => {
  it('with nothing changed, onCourse is true, there are no fouls and no rails, no model is asked, and the exit is 0', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    // A claim with passed evidence raises no drift fact, so no Referee.
    makePassedEvidence(pkg)

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.onCourse).toBe(true)
    expect(result.fouls).toHaveLength(0)
    expect(result.rails).toHaveLength(0)
  })

  it('after an observe of the agreed claim is edited, there is a foul and the exit is 1', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)

    // Change the observe.
    const changedClaim = CLAIM_TEXT.replace('ok: true', 'ok: false')
    writeFileSync(join(pkg, 'krudo', 'r.ts'), changedClaim)

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.fouls.length).toBeGreaterThan(0)
  })

  it('with no model set and one fact, rails is empty and stderr names krudo config', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)

    // Isolate HOME so no real ~/.config/krudo/config.json is loaded.
    vi.stubEnv('HOME', scratch())
    try {
      // Provide changed files via fake deps.
      const deps = {
        gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>,
        runRole: undefined as any
      }

      const _exit = await run([brief.id, '--json'], pkg, deps)
      // onCourse may be true (no against/untouched), exit may be 0.
      // The key assertion: with a fact but no model, rails is empty and stderr mentions krudo config.
      const result = JSON.parse(stdout) as ReviewResult
      expect(result.rails).toHaveLength(0)
      expect(stderr).toContain('krudo setup config')
      // With HOME stubbed, the real runRole's model port fails and returns a
      // refused proposal, so this drives the no-valid-output branch.
      expect(result.refereeSkipped).toBeTruthy()
      // The text output says the guard rails were not checked, and why.
      await run([brief.id], pkg, deps)
      expect(stdout).toContain('Guard rails: not checked')
      expect(stderr).toContain('krudo setup config')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('when the Referee runs but answers nothing usable, the result says so', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)

    // A scripted role runner that refuses: the model answered nothing usable.
    const deps = {
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>,
      runRole: ((_role: unknown, _input: unknown, _prompt: string) =>
        Effect.succeed({
          status: 'refused' as const,
          output: undefined,
          reasons: [],
          attempts: 1,
          cause: 'model'
        } as any)) as unknown as typeof runRole
    }

    const _exit = await run([brief.id, '--json'], pkg, deps)

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.refereeSkipped).toBe('the Referee ran but produced no valid output')
    expect(result.rails).toHaveLength(0)
    // The Referee never spoke, so on course is what the fouls alone decide.
    expect(result.onCourse).toBe(true)
  })

  it('the Referee is asked with the drift facts, the changed files and the fouls', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    makePassedEvidence(pkg)

    let capturedPrompt = ''
    const scriptedRunRole: typeof runRole = (_role, _input, prompt) => {
      capturedPrompt = prompt
      // The generic Proposal<O> cannot be built concretely here; the stub's
      // output shape is what the Referee gate reads (makeNoDeps precedent).
      return Effect.succeed({
        status: 'proposed' as const,
        output: { onCourse: true, rails: [], outsideWork: [], approvalRequest: undefined },
        reasons: [],
        attempts: 1
      } as any)
    }

    const exit = await run([brief.id, '--json'], pkg, {
      runRole: scriptedRunRole,
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>
    })
    expect(exit).toBe(0)

    expect(capturedPrompt).toContain('src/app.ts')
    expect(capturedPrompt).toContain('<!-- DATA: changed files since the brief was opened -->')
    expect(capturedPrompt).toContain('<!-- DATA: fouls found by the kernel -->')
    expect(capturedPrompt).toContain('<!-- DATA: drift facts -->')
    expect(capturedPrompt).toContain(
      'd1 [changed]: 1 file changed since this brief opened: src/app.ts; of these, 0 are claim files whose agreement is recorded in the lock'
    )
    expect(capturedPrompt).not.toContain('I can do it')
  })

  it('with no brief, the exit is 1 and the message names krudo brief once', async () => {
    const pkg = makePackage()

    const exit = await run(['b_nonexistent00', '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('krudo brief')
  })

  it('with no open brief in text mode, prints the message once on stderr and nothing on stdout', async () => {
    const pkg = makePackage()

    const exit = await run([], pkg)
    expect(exit).toBe(1)
    expect(stdout).toBe('')
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('no open brief')
  })

  it('the skill bound to the review slot is in the prompt the Referee is handed, right after its instructions (S5)', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    mkdirSync(join(pkg, 'krudo', 'skills', 'ship-it'), { recursive: true })
    writeFileSync(
      join(pkg, 'krudo', 'skills', 'ship-it', 'SKILL.md'),
      '---\nname: ship-it\ndescription: Use before a release.\n---\n\n## Before a release\n\nShip only what is green.\n'
    )
    writeFileSync(join(pkg, 'krudo.config.ts'), `export default { runners: [], skills: { review: 'ship-it' } }\n`)
    process.env['KRUDO_SKILLS_HOME'] = join(pkg, 'no-user-skills')

    // A scripted role runner: it records the prompt it is handed and answers nothing.
    let prompt = ''
    const deps = {
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>,
      runRole: (async (_role: unknown, _input: unknown, basePrompt: string) => {
        prompt = basePrompt
        return { status: 'refused' as const, output: undefined, reasons: [], attempts: 1 }
      }) as unknown as typeof runRole
    }

    await run([brief.id, '--json'], pkg, deps)

    expect(
      prompt.startsWith(
        `${referee.instructions}\n\n### Skill: ship-it\n\n## Before a release\n\nShip only what is green.`
      )
    ).toBe(true)
  })

  it('the verb returns the whole result and prints nothing', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    // A claim with passed evidence raises no drift fact, so no Referee.
    makePassedEvidence(pkg)

    capture()
    const result = await reviewVerb.run([brief.id], pkg)
    // The MCP door runs the verb in its own process, where stdout is the protocol channel.
    expect(stdout).toBe('')
    expect(result.exit).toBe(0)
    expect(result.result.brief).toBe(brief.id)
    expect(result.result.onCourse).toBe(true)
    expect(result.result.report).toContain(brief.id)
  })

  it('a locked second claim of a multi-claim file suppresses outside for its file and raises no false claim-removed foul', async () => {
    const pkg = makeTwoClaimPackage()
    const brief = makeFrozenBrief(pkg)
    // Only the second claim of the file is agreed.
    agreeOneClaim(pkg, TWO_CLAIM_TEXT, 'r2', 'r.ts')

    const deps = {
      gitChanged: () => ['krudo/r.ts'] as ReadonlyArray<string>,
      runRole: undefined as any
    }

    await run([brief.id, '--json'], pkg, deps)

    const result = JSON.parse(stdout) as ReviewResult
    // The file holds a locked claim, so changing it is agreed work, not outside work.
    expect(result.facts.some((f) => f.kind === 'outside')).toBe(false)
    // The locked second claim is in the dictionary, so the lock cannot call it removed.
    expect(result.fouls.some((f) => f.rule === 'claim-removed')).toBe(false)
    // And it matches the lock, so it draws no foul of its own either.
    expect(result.fouls.some((f) => f.id === 'r2')).toBe(false)
  })

  it('a claim locked under a sibling brief gives no outside fact, whichever brief is reviewed', async () => {
    const pkg = makePackage()
    writeFileSync(join(pkg, 'krudo', 's.ts'), OTHER_CLAIM_TEXT)
    const briefA = makeFrozenBrief(pkg)
    agreeOneClaim(pkg, CLAIM_TEXT, 'r', 'r.ts')
    agreeOneClaim(pkg, OTHER_CLAIM_TEXT, 's', 's.ts')
    // A sibling brief, still open, whose claim is the second file.
    const briefB = openBrief(pkg, 'Let a shopper defer an item', new Date())
    saveBrief(pkg, briefB)

    const deps = {
      gitChanged: () => ['krudo/r.ts', 'krudo/s.ts'] as ReadonlyArray<string>,
      runRole: undefined as any
    }

    await run([briefA.id, '--json'], pkg, deps)
    const resultA = JSON.parse(stdout) as ReviewResult
    expect(resultA.facts.some((f) => f.kind === 'outside')).toBe(false)

    await run([briefB.id, '--json'], pkg, deps)
    const resultB = JSON.parse(stdout) as ReviewResult
    expect(resultB.facts.some((f) => f.kind === 'outside')).toBe(false)
  })

  it('with no lock written, a changed claim file still yields an outside drift fact', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    // No lock: nothing is agreed anywhere.
    const deps = {
      gitChanged: () => ['krudo/r.ts'] as ReadonlyArray<string>,
      runRole: undefined as any
    }

    await run([brief.id, '--json'], pkg, deps)

    const result = JSON.parse(stdout) as ReviewResult
    const outside = result.facts.filter((f) => f.kind === 'outside')
    expect(outside).toHaveLength(1)
    expect(outside[0]!.sentence).toContain('krudo/r.ts')
  })

  it('an applied but unagreed claim file rails deterministically with no model on a clean tree', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBriefWithApplied(pkg, ['krudo/r.ts'])
    // Passed evidence keeps the agreed claim from raising an untouched fact,
    // so the placed fact is the only one and no model is woken.
    makePassedEvidence(pkg)

    // A scripted runner that fails the test if the Referee is ever called:
    // placed facts alone must never wake the model.
    const deps = {
      gitChanged: () => [] as ReadonlyArray<string>,
      runRole: ((_role: unknown, _input: unknown, _prompt: string) => {
        throw new Error('the Referee must not be called for placed facts alone')
      }) as unknown as typeof runRole
    }

    const exit = await run([brief.id, '--json'], pkg, deps)
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.onCourse).toBe(false)
    const placed = result.facts.filter((f) => f.kind === 'placed')
    expect(placed).toHaveLength(1)
    // Exactly one rail, carrying the placed fact's own sentence unchanged.
    expect(result.rails).toHaveLength(1)
    expect(result.rails[0]!.fact).toBe(placed[0]!.id)
    expect(result.rails[0]!.advice).toBe(placed[0]!.sentence)
    expect(result.rails[0]!.advice).toContain('krudo brief agree')
    expect(result.rails[0]!.reason).toContain('no model decides this')
    // The Referee was skipped by need, not by accident.
    expect(result.refereeSkipped).toBeUndefined()

    // The text section prints the rail under 'Guard rails:'.
    await run([brief.id], pkg, deps)
    expect(stdout).toContain('Guard rails:')
    expect(stdout).toContain('krudo brief agree')
  })

  it('an applied file gone from the claim files rails naming generate, archive and delete', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBriefWithApplied(pkg, ['krudo/GONE-R.removed.ts'])
    makePassedEvidence(pkg)

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as ReviewResult
    const placed = result.facts.filter((f) => f.kind === 'placed')
    expect(placed).toHaveLength(1)
    expect(result.rails).toHaveLength(1)
    expect(result.rails[0]!.fact).toBe(placed[0]!.id)
    expect(result.rails[0]!.advice).toContain('krudo brief generate')
    expect(result.rails[0]!.advice).toContain('archive')
    expect(result.rails[0]!.advice).toContain('delete')
  })

  it('an applied and locked claim file raises no placed fact and stays on course', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBriefWithApplied(pkg, ['krudo/r.ts'])
    agreeClaimFile(pkg)
    makePassedEvidence(pkg)

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.onCourse).toBe(true)
    expect(result.facts.some((f) => f.kind === 'placed')).toBe(false)
    expect(result.rails).toHaveLength(0)
  })

  it('with other changes present, the Referee still runs beside the placed rails', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBriefWithApplied(pkg, ['krudo/r.ts'])
    makePassedEvidence(pkg)

    const scriptedRunRole: typeof runRole = (_role, _input, _prompt) =>
      Effect.succeed({
        status: 'proposed' as const,
        output: {
          onCourse: true,
          rails: [{ factId: 'd2', advice: 'the src change is routine', reason: 'no agreed claim touched' }],
          outsideWork: [],
          approvalRequest: undefined
        },
        reasons: [],
        attempts: 1
      } as any)

    const exit = await run([brief.id, '--json'], pkg, {
      runRole: scriptedRunRole,
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>
    })
    // The Referee says on course, but a placed rail keeps the work off course.
    expect(exit).toBe(1)

    const result = JSON.parse(stdout) as ReviewResult
    const placed = result.facts.filter((f) => f.kind === 'placed')
    expect(placed).toHaveLength(1)
    // Both the placed rail and the Referee's rail are kept.
    expect(result.rails).toHaveLength(2)
    expect(result.rails.map((r) => r.fact)).toContain(placed[0]!.id)
    expect(result.rails.some((r) => r.advice === 'the src change is routine')).toBe(true)
  })

  it('the Referee prompt lists the locked and placed files in one DATA block', async () => {
    const pkg = makePackage()
    writeFileSync(join(pkg, 'krudo', 's.ts'), OTHER_CLAIM_TEXT)
    const brief = makeFrozenBriefWithApplied(pkg, ['krudo/r.ts'])
    // The lock agrees s.ts, the brief placed r.ts: both must reach the prompt.
    agreeOneClaim(pkg, OTHER_CLAIM_TEXT, 's', 's.ts')
    makePassedEvidence(pkg)

    let capturedPrompt = ''
    const scriptedRunRole: typeof runRole = (_role, _input, prompt) => {
      capturedPrompt = prompt
      return Effect.succeed({
        status: 'proposed' as const,
        output: { onCourse: true, rails: [], outsideWork: [], approvalRequest: undefined },
        reasons: [],
        attempts: 1
      } as any)
    }

    await run([brief.id, '--json'], pkg, {
      runRole: scriptedRunRole,
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>
    })

    expect(capturedPrompt).toContain('<!-- DATA: files locked or placed by a brief -->')
    expect(capturedPrompt).toContain('krudo/s.ts')
    expect(capturedPrompt).toContain('krudo/r.ts')
  })

  it('a gate-refused run surfaces the gate reasons and never the no-model message', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)

    const reason =
      'outsideWork names "krudo/r.ts" which is locked or placed by a brief — never advise removing or deferring it.'
    const deps = {
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>,
      runRole: ((_role: unknown, _input: unknown, _prompt: string) =>
        Effect.succeed({
          status: 'refused' as const,
          output: undefined,
          reasons: [reason],
          attempts: 1,
          cause: 'gate'
        } as any)) as unknown as typeof runRole
    }

    await run([brief.id, '--json'], pkg, deps)

    expect(stderr).toContain(reason)
    expect(stderr).not.toContain('no model set')
    const result = JSON.parse(stdout) as ReviewResult
    expect(result.refereeSkipped).toBeDefined()
    expect(result.refereeSkipped).not.toContain('no model')
  })

  it('a Referee rail that names a locked path is dropped, and its siblings survive', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    makePassedEvidence(pkg)

    const scriptedRunRole: typeof runRole = (_role, _input, _prompt) =>
      Effect.succeed({
        status: 'proposed' as const,
        output: {
          onCourse: true,
          rails: [
            { factId: 'd1', advice: 'krudo/r.ts looks fine — keep it', reason: 'the model likes it' },
            { factId: 'd1', advice: 'the src change is routine', reason: 'no agreed claim touched' }
          ],
          outsideWork: [],
          approvalRequest: undefined
        },
        reasons: [],
        attempts: 1
      } as any)

    const deps = {
      runRole: scriptedRunRole,
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>
    }

    const exit = await run([brief.id, '--json'], pkg, deps)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as ReviewResult
    // Only the ordinary rail survives; the one naming the locked file is gone.
    expect(result.rails).toHaveLength(1)
    expect(result.rails[0]!.advice).toBe('the src change is routine')

    // The dropped rail's text appears nowhere in the text output either.
    await run([brief.id], pkg, deps)
    expect(stdout).not.toContain('looks fine — keep it')
  })

  it('an outsideWork rail is dropped even when only its fact field names the locked path', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    makePassedEvidence(pkg)

    // The gate refuses outsideWork naming a protected path, but a rail that
    // slips past with the path ONLY in its fact field — advice and reason
    // silent about it — must still be dropped: the fact field is where an
    // outsideWork-derived rail carries the path.
    const scriptedRunRole: typeof runRole = (_role, _input, _prompt) =>
      Effect.succeed({
        status: 'proposed' as const,
        output: {
          onCourse: true,
          rails: [],
          outsideWork: [
            { path: 'krudo/r.ts', advice: 'this work is outside the brief', reason: 'no agreed claim matches' }
          ],
          approvalRequest: undefined
        },
        reasons: [],
        attempts: 1
      } as any)

    const deps = {
      runRole: scriptedRunRole,
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>
    }

    const exit = await run([brief.id, '--json'], pkg, deps)

    const result = JSON.parse(stdout) as ReviewResult
    // The outsideWork rail is gone entirely — its fact field is the locked path.
    expect(result.rails).toHaveLength(0)
    // And it appears nowhere in the text output.
    await run([brief.id], pkg, deps)
    expect(stdout).not.toContain('outside the brief')
    expect(exit).toBe(0)
  })

  it('an outsideWork rail naming a locked path is dropped by the post-filter', async () => {
    const pkg = makePackage()
    const brief = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    makePassedEvidence(pkg)

    // The gate would refuse this in production; the post-filter is the backstop.
    const scriptedRunRole: typeof runRole = (_role, _input, _prompt) =>
      Effect.succeed({
        status: 'proposed' as const,
        output: {
          onCourse: true,
          rails: [],
          outsideWork: [{ path: 'krudo/r.ts', advice: 'remove krudo/r.ts', reason: 'not needed' }],
          approvalRequest: undefined
        },
        reasons: [],
        attempts: 1
      } as any)

    await run([brief.id, '--json'], pkg, {
      runRole: scriptedRunRole,
      gitChanged: () => ['src/app.ts'] as ReadonlyArray<string>
    })

    const result = JSON.parse(stdout) as ReviewResult
    expect(result.rails).toHaveLength(0)
    expect(stdout).not.toContain('remove krudo/r.ts')
  })

  // ---------------------------------------------------------------------------
  // Auto-pick: with no id, review judges the most recently agreed brief (m4)
  // ---------------------------------------------------------------------------

  it('with no id, review picks the most recently agreed brief, names it on stderr, and keeps stdout to the report', async () => {
    const pkg = makePackage()
    const agreed = makeFrozenBrief(pkg)
    agreeClaimFile(pkg)
    makePassedEvidence(pkg)
    // A newer never-agreed draft: list() and latest() would name it first.
    const draft = openBrief(pkg, 'A never-agreed draft', new Date(Date.now() + 60_000))
    saveBrief(pkg, draft)

    const exit = await run([], pkg)
    expect(exit).toBe(0)
    // stdout is the report alone, opening with the verdict for the agreed brief.
    expect(stdout.trim()).toContain(`Brief ${agreed.id}: on course`)
    expect(stdout).not.toContain('no brief named')
    // The pick notice rides stderr, naming the picked brief and its state.
    expect(stderr).toBe(`krudo: no brief named — reviewing ${agreed.id} (state frozen, the most recently agreed)\n`)

    // In json mode the result judges the agreed brief, not the draft.
    const jsonExit = await run(['--json'], pkg)
    expect(jsonExit).toBe(0)
    const result = JSON.parse(stdout) as ReviewResult
    expect(result.brief).toBe(agreed.id)
  })

  it('with only never-agreed drafts, the verb refuses with every candidate named and keeps text empty', async () => {
    const pkg = makePackage()
    const draft1 = openBrief(pkg, 'Draft one', new Date())
    saveBrief(pkg, draft1)
    const draft2 = openBrief(pkg, 'Draft two', new Date(Date.now() + 60_000))
    saveBrief(pkg, draft2)

    capture()
    const result = await reviewVerb.run([], pkg)
    expect(result.exit).toBe(1)
    // stdout is the protocol channel for the daemon and the MCP door: no text.
    expect(result.text).toBe('')
    expect(stdout).toBe('')
    // The refusal names every candidate with its state, and the way out.
    const refusal = result.diagnostics.join('\n')
    expect(refusal).toContain('no brief with agreed goalposts to review')
    expect(refusal).toContain(`${draft1.id} (requirements)`)
    expect(refusal).toContain(`${draft2.id} (requirements)`)
    expect(refusal).toContain('name one, or agree a brief first')
  })

  it("with no briefs at all, the json-mode refusal keeps today's no-open-brief message", async () => {
    const pkg = makePackage()

    const exit = await run(['--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr).toContain('no open brief')
    expect(stderr).toContain('krudo brief')
  })

  it('an explicitly named never-agreed brief warns on stderr but runs', async () => {
    const pkg = makePackage()
    const draft = openBrief(pkg, 'An explicit draft', new Date())
    saveBrief(pkg, draft)

    await run([draft.id, '--json'], pkg)

    // The warning names the brief and its state.
    expect(stderr).toBe(`krudo: brief ${draft.id} has no agreed goalposts (state requirements) — reviewing it anyway\n`)
    // The run went ahead against the named draft.
    const result = JSON.parse(stdout) as ReviewResult
    expect(result.brief).toBe(draft.id)
  })

  it('an archived brief named explicitly is refused as today', async () => {
    const pkg = makePackage()
    const archived: Brief = { ...openBrief(pkg, 'Archived', new Date()), archived: true }
    saveBrief(pkg, archived)

    const exit = await run([archived.id], pkg)
    expect(exit).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('is archived')
    expect(stderr).toContain('unarchive')
  })
})
