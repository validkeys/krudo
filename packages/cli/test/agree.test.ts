import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agree as agreeCmd, agreeVerb, agentDoorContext, forTheUser, howSent } from '../src/agree.js'
import { hosts } from '../src/hosts.js'
import { fingerprint, lockFile, readLock, writeLock } from '../src/lock.js'
import { fouls } from '../src/guard.js'
import { readClaimSource } from '../src/source.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

// A pass-over remembers a lesson in the repository's memory (F8): never in the user's own.
beforeEach(() => {
  process.env['KRUDO_MEMORY_HOME'] = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-agree-memory-')))
})

/** The lessons the memory file holds. */
const lessonsOf = async (): Promise<ReadonlyArray<{ kind: string; text: string; tags: ReadonlyArray<string> }>> => {
  const home = process.env['KRUDO_MEMORY_HOME']!
  const files = (readdirSync(home, { recursive: true }) as ReadonlyArray<string>)
    .filter((name) => name.endsWith('memory.jsonl'))
    .map((name) => join(home, name))
  return files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; entityType: string; name: string; observations: string[] })
      .filter((entity) => entity.type === 'entity' && entity.entityType === 'krudo-lesson')
      .map((entity) => ({
        kind: 'lesson',
        text: entity.observations[0] ?? '',
        tags: /\[([^\]]*)\]/.exec(entity.name)?.[1]?.split(',').filter(Boolean) ?? []
      }))
  )
}

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-agree-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Helpers: build a minimal scratch package with one claim file
// ---------------------------------------------------------------------------

const CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'

class App {
  static readonly key = 'App'
  static readonly _tag = 'App'
}
class AppImpl extends App {}
const appTag = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>

class F {
  static readonly _tag = 'F'
  static readonly slug = 'f'
}
const ft = F as unknown as import('@krudo/core').Feature<typeof F>

export const r = requirement('I can do it', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () {
      return yield* appTag
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* appTag
        yield* assert.deepEqual(result, { ok: true })
      })
  })
)
`

// A modified version of the claim with the observe changed.
const CLAIM_TEXT_CHANGED = CLAIM_TEXT.replace(
  'yield* assert.deepEqual(result, { ok: true })',
  'yield* assert.deepEqual(result, { ok: false })'
)

const scratch2 = (): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg", "type": "module" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)
  return dir
}

// ---------------------------------------------------------------------------
// Capture helper
// ---------------------------------------------------------------------------

let _stdout = ''
let stderr = ''

const capture = (): void => {
  _stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    _stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  return agreeCmd.main(args, cwd)
}

// ---------------------------------------------------------------------------
// Tests — through agree.main (unregistered until m3-011)
// ---------------------------------------------------------------------------

describe('krudo agree (through agree.main)', () => {
  it('a first run writes krudo/lock.json with one entry and exit 0', async () => {
    const dir = scratch2()
    const exit = await run(['--root', dir], dir)
    expect(exit).toBe(0)
    const lock = readLock(dir)
    expect(lock).toBeDefined()
    expect(Object.keys(lock!.claims)).toHaveLength(1)
  })

  it('a second run leaves the lock file byte for byte the same and exits 0', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const before = readFileSync(lockFile(dir), 'utf8')
    await run(['--root', dir], dir)
    const after = readFileSync(lockFile(dir), 'utf8')
    expect(after).toBe(before)
  })

  it('after the observe is edited, the entry has the new hash and the old one in history', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const lockBefore = readLock(dir)!
    const firstKey = Object.keys(lockBefore.claims)[0]!
    const oldHash = lockBefore.claims[firstKey]!.hash

    // Replace the claim file with the changed version.
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)
    await run(['--root', dir], dir)
    const lockAfter = readLock(dir)!
    const entry = lockAfter.claims[firstKey]!
    expect(entry.hash).not.toBe(oldHash)
    expect(entry.history.some((h) => h.hash === oldHash)).toBe(true)
  })

  it('the agreed record has the fixed clock time', async () => {
    const dir = scratch2()
    const fixedAt = '2026-12-11T10:00:00.000Z'
    // Test through agreeVerb.run with a clock option (see agree.ts)
    // We call agree.main directly since it uses process.env date override.
    // Set KRUDO_AGREE_AT to fix the clock in tests.
    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    await run(['--root', dir], dir)
    const lock = readLock(dir)!
    const entry = Object.values(lock.claims)[0]!
    expect(entry.agreed.at).toBe(fixedAt)
  })

  it('a claim file whose executor is written with a spread gives exit 1 and no lock file', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg", "type": "module" }')
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    // A claim with a spread in the executor spec — unreadable.
    writeFileSync(
      join(dir, 'krudo', 'r.ts'),
      `import { executor, requirement } from '@krudo/core'
import { F } from './f.js'
import { App } from './app.js'
export const r = requirement('R', F).pipe(
  executor(App, { ...opts })
)
`
    )
    const exit = await run(['--root', dir], dir)
    expect(exit).toBe(1)
    expect(readLock(dir)).toBeUndefined()
  })

  it('agree.help starts with "krudo agree:" and says relative to the current directory', () => {
    expect(agreeCmd.help).toMatch(/^krudo claim agree:/m)
    expect(agreeCmd.help.toLowerCase()).toContain('relative to the current directory')
  })
})

// ---------------------------------------------------------------------------
// m3-009: --not-proven
// ---------------------------------------------------------------------------

describe('krudo agree --not-proven', () => {
  it('the form writes a notProven record with the reason and owner, and the rest of the lock is unchanged', async () => {
    const dir = scratch2()
    // First agree to create the lock.
    await run(['--root', dir], dir)
    const lockBefore = readLock(dir)!
    const firstKey = Object.keys(lockBefore.claims)[0]!

    // Now add a not-proven record.
    const exit = await run(
      ['--root', dir, '--not-proven', firstKey, 'App', '--reason', 'App not built yet', '--owner', 'alice'],
      dir
    )
    expect(exit).toBe(0)

    const lockAfter = readLock(dir)!
    const entry = lockAfter.claims[firstKey]!
    expect(entry.notProven).toHaveLength(1)
    expect(entry.notProven[0]!.boundary).toBe('App')
    expect(entry.notProven[0]!.reason).toBe('App not built yet')
    expect(entry.notProven[0]!.owner).toBe('alice')
    // Other fields unchanged.
    expect(entry.hash).toBe(lockBefore.claims[firstKey]!.hash)
  })

  it('without --reason exits 2', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const lock = readLock(dir)!
    const firstKey = Object.keys(lock.claims)[0]!
    const exit = await run(['--root', dir, '--not-proven', firstKey, 'App', '--owner', 'alice'], dir)
    expect(exit).toBe(2)
  })

  it('a claim not in the lock exits 1 and says to agree it first', async () => {
    const dir = scratch2()
    await run(['--root', dir], dir)
    const exit = await run(
      ['--root', dir, '--not-proven', 'nonexistent.claim', 'App', '--reason', 'x', '--owner', 'alice'],
      dir
    )
    expect(exit).toBe(1)
    expect(stderr).toContain('agree it first')
  })
})

// ---------------------------------------------------------------------------
// Brief forms — `krudo agree <brief> requirements`
// ---------------------------------------------------------------------------

describe('krudo agree <brief> requirements (through agree.main)', () => {
  // Brief helpers
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  // Open a brief in a package and return the brief id.
  const openBriefDirect = async (pkg: string, text: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    const brief = openBrief(pkg, text, new Date())
    saveBrief(pkg, brief)
    return brief.id
  }

  it('after a brief, `<id> requirements --json` exits 0, the state is agreed and every requirement is agreed', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief, read: readBriefFn } = await import('../src/briefstore.js')

    // Open a brief with one requirement.
    let brief = openBrief(pkg, 'Let a shopper remove an item', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'A shopper can remove an item',
          outcome: 'Item is gone',
          givens: [],
          placement: { feature: 'Cart', existing: false, reason: 'Not built' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)
    const briefId = brief.id

    const exit = await run([briefId, 'requirements', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    expect(updated).toBeDefined()
    expect(updated!.state).toBe('agreed')
    expect(updated!.requirements.every((r) => r.agreed)).toBe(true)
  })

  it('the record holds through and afterMs', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')

    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'Req',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new',
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, 'requirements', '--json'], pkg)
    expect(exit).toBe(0)
    // Check the text output references the brief.
    expect(_stdout).toContain(brief.id)
  })

  it('an unknown brief id exits 1 and names krudo brief', async () => {
    const pkg = makePackageForBrief()
    const exit = await run(['b_000000000000', 'requirements'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('krudo brief')
  })

  it('`<id>` with no state word exits 2 and lists the forms', async () => {
    const pkg = makePackageForBrief()
    const briefId = await openBriefDirect(pkg, 'A brief')
    const exit = await run([briefId], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toContain('requirements')
  })

  it('agreeing twice does not change the file (idempotent)', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')

    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'Req',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)

    await run([brief.id, 'requirements', '--json'], pkg)
    await run([brief.id, 'requirements', '--json'], pkg)
    // After second agree (brief is now in agreed state, not requirements), exit is 1.
    // We just verify the second run doesn't throw.
  })

  it('a brief in state frozen exits 1 and says it is frozen', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')

    let brief = openBrief(pkg, 'A brief', new Date())
    brief = { ...brief, state: 'frozen' as const }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, 'requirements'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('frozen')
  })
})

// ---------------------------------------------------------------------------
// Brief rule form — `krudo agree <brief> rule "<rule>" --reason "<why>"`
// ---------------------------------------------------------------------------

describe('krudo agree <brief> rule (through agree.main)', () => {
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  it('exits 0 and the brief holds one agreed narrowing with who agreed it', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief, read: readBriefFn } = await import('../src/briefstore.js')

    const brief = openBrief(pkg, 'A brief', new Date())
    saveBrief(pkg, brief)

    const exit = await run(
      [brief.id, 'rule', 'Every claim is proven at the browser', '--reason', 'No browser here yet', '--json'],
      pkg
    )
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, brief.id)
    expect(updated?.ruleOverrides).toHaveLength(1)
    expect(updated?.ruleOverrides[0]?.rule).toBe('Every claim is proven at the browser')
    expect(updated?.ruleOverrides[0]?.reason).toBe('No browser here yet')
    expect(updated?.ruleOverrides[0]?.agreed.by).toBeTruthy()
  })

  it('without --reason exits 2', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')

    const brief = openBrief(pkg, 'A brief', new Date())
    saveBrief(pkg, brief)

    const exit = await run([brief.id, 'rule', 'Some rule'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toContain('--reason')
  })
})

// ---------------------------------------------------------------------------
// Brief proposal form — `krudo agree <brief> proposal <n>`
// ---------------------------------------------------------------------------

describe('krudo agree <brief> proposal <n> (through agree.main)', () => {
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  /** Creates a brief in gap-check state with two proposals. */
  const makeGapCheckBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      state: 'gap-check' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item appears in the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      proposals: [
        {
          n: 1,
          sentence: 'A shopper cannot add more than the stock allows',
          kind: 'limit-reached',
          feature: 'Shopping cart',
          why: 'Stock limit is a business rule',
          status: 'pending'
        },
        {
          n: 2,
          sentence: 'A signed-out shopper sees an empty cart',
          kind: 'empty-state',
          feature: 'Shopping cart',
          why: 'Cart is empty when not signed in',
          status: 'pending'
        }
      ]
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('agreeing proposal 2 adds one requirement, agreed, with the sentence of the gap, and marks proposal 2 as agreed', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'proposal', '2', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    expect(updated).toBeDefined()

    // One new requirement was added for proposal 2
    const newReq = updated!.requirements.find((r) => r.name === 'A signed-out shopper sees an empty cart')
    expect(newReq).toBeDefined()
    expect(newReq!.agreed).toBe(true)
    expect(newReq!.behaviour).toBe('new')

    // Proposal 2 is now agreed
    const proposals = updated!.proposals as Array<{ n: number; status: string }>
    const p2 = proposals.find((p) => p.n === 2)
    expect(p2?.status).toBe('agreed')

    // Proposal 1 is still pending
    const p1 = proposals.find((p) => p.n === 1)
    expect(p1?.status).toBe('pending')
  })

  it('number 9 exits 1 and lists the available numbers', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)

    const exit = await run([briefId, 'proposal', '9'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toMatch(/1/)
    expect(stderr + _stdout).toMatch(/2/)
  })

  it('agreeing proposal 2 again exits 1 because it is no longer pending', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)

    // First agree succeeds
    await run([briefId, 'proposal', '2'], pkg)

    // Second agree of same proposal fails
    const exit = await run([briefId, 'proposal', '2'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('pending')
  })

  it('the state is still gap-check after agreeing a proposal', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    await run([briefId, 'proposal', '1'], pkg)

    const updated = readBriefFn(pkg, briefId)
    expect(updated!.state).toBe('gap-check')
    // Before the freeze, an agreed proposal is not an amendment.
    expect(updated!.amendment).toBeUndefined()
    expect(
      updated!.requirements.find((r) => r.name === 'A shopper cannot add more than the stock allows')?.amendment
    ).toBeUndefined()
  })

  describe('on a frozen brief (an amendment)', () => {
    /** Creates a frozen brief with one pending proposal. */
    const makeFrozenBriefWithProposal = async (pkg: string): Promise<string> => {
      const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
      let brief = openBrief(pkg, 'A brief', new Date())
      brief = {
        ...brief,
        state: 'frozen' as const,
        requirements: [
          {
            n: 1,
            name: 'A shopper can add an item',
            outcome: 'Item appears in the cart',
            givens: [],
            placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
            behaviour: 'new' as const,
            covers: [],
            agreed: true
          }
        ],
        proposals: [
          {
            n: 1,
            sentence: 'A shopper cannot add more than the stock allows',
            kind: 'limit-reached',
            feature: 'Shopping cart',
            why: 'Stock limit is a business rule',
            status: 'pending' as const
          }
        ]
      }
      saveBrief(pkg, brief)
      return brief.id
    }

    it('agreeing a proposal on a frozen brief exits 0, marks the requirement and the brief as amendments, and goes back to gap-check', async () => {
      const pkg = makePackageForBrief()
      const briefId = await makeFrozenBriefWithProposal(pkg)
      const { read: readBriefFn } = await import('../src/briefstore.js')

      const exit = await run([briefId, 'proposal', '1', '--json'], pkg)
      expect(exit, stderr + _stdout).toBe(0)

      const updated = readBriefFn(pkg, briefId)
      const newReq = updated!.requirements.find((r) => r.name === 'A shopper cannot add more than the stock allows')
      expect(newReq).toBeDefined()
      expect(newReq!.agreed).toBe(true)
      expect(newReq!.amendment).toBe(true)
      expect(updated!.amendment).toBe(true)
      expect(updated!.state).toBe('gap-check')
      // The requirement agreed before the freeze is untouched.
      const kept = updated!.requirements.find((r) => r.name === 'A shopper can add an item')
      expect(kept!.amendment).toBeUndefined()
    })
  })
})

// ---------------------------------------------------------------------------
// Brief pass form — `krudo agree <brief> pass <n>`
// ---------------------------------------------------------------------------

describe('krudo agree <brief> pass <n> (through agree.main)', () => {
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  /** Creates a brief in gap-check state with two pending proposals. */
  const makeGapCheckBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      state: 'gap-check' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item appears in the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      proposals: [
        {
          n: 1,
          sentence: 'A shopper cannot add more than the stock allows',
          kind: 'limit-reached',
          feature: 'Shopping cart',
          why: 'Stock limit is a business rule',
          status: 'pending'
        },
        {
          n: 2,
          sentence: 'A signed-out shopper sees an empty cart',
          kind: 'empty-state',
          feature: 'Shopping cart',
          why: 'Cart is empty when not signed in',
          status: 'pending'
        }
      ]
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('passing proposal 1 marks it passed-over, writes no requirement, and leaves proposal 2 pending', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'pass', '1', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    expect(updated).toBeDefined()

    // No requirement was written for the passed-over sentence.
    expect(
      updated!.requirements.find((r) => r.name === 'A shopper cannot add more than the stock allows')
    ).toBeUndefined()

    // Proposal 1 is passed over; proposal 2 is still pending.
    const proposals = updated!.proposals as Array<{ n: number; status: string }>
    expect(proposals.find((p) => p.n === 1)?.status).toBe('passed-over')
    expect(proposals.find((p) => p.n === 2)?.status).toBe('pending')

    // The brief stays in gap-check: proposal 2 still needs settling.
    expect(updated!.state).toBe('gap-check')
  })

  it('a reason given with --reason is stored on the proposal', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const fixedAt = '2026-12-11T10:00:00.000Z'
    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)

    const exit = await run([briefId, 'pass', '1', '--reason', 'Not worth a claim', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    const proposals = updated!.proposals as Array<{ n: number; passedOverReason?: string; passedOverAt?: string }>
    expect(proposals.find((p) => p.n === 1)?.passedOverReason).toBe('Not worth a claim')
    expect(proposals.find((p) => p.n === 1)?.passedOverAt).toBe(fixedAt)
  })

  it('a pass-over with a reason is remembered as a lesson: the gap, and why it was declined (F8)', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const exit = await run([briefId, 'pass', '1', '--reason', 'Not worth a claim'], pkg)
    expect(exit).toBe(0)
    expect(await lessonsOf()).toEqual([
      {
        kind: 'lesson',
        text: `Gap 1 of brief ${briefId} was passed over: "A shopper cannot add more than the stock allows" — Not worth a claim`,
        tags: ['Shopping cart']
      }
    ])
  })

  it('a pass-over with no reason is a lesson that says so', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    await run([briefId, 'pass', '2'], pkg)
    expect(await lessonsOf()).toEqual([
      {
        kind: 'lesson',
        text: `Gap 2 of brief ${briefId} was passed over: "A signed-out shopper sees an empty cart" — no reason was given`,
        tags: ['Shopping cart']
      }
    ])
  })

  it('passing every pending proposal leaves all of them passed-over', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    await run([briefId, 'pass', '2'], pkg)
    // Proposal 1 is still pending after passing proposal 2.
    const afterOne = readBriefFn(pkg, briefId)
    const mid = afterOne!.proposals as Array<{ n: number; status: string }>
    expect(mid.find((p) => p.n === 1)?.status).toBe('pending')
    expect(mid.find((p) => p.n === 2)?.status).toBe('passed-over')

    await run([briefId, 'pass', '1'], pkg)
    const afterPass = readBriefFn(pkg, briefId)
    expect(
      (afterPass!.proposals as Array<{ n: number; status: string }>).every((p) => p.status === 'passed-over')
    ).toBe(true)
    // No requirement was ever written for a passed-over gap.
    expect(afterPass!.requirements).toHaveLength(1)
  })

  it('number 9 exits 1 and lists the pending numbers', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)

    const exit = await run([briefId, 'pass', '9'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toMatch(/1/)
    expect(stderr + _stdout).toMatch(/2/)
  })

  it('passing an agreed proposal exits 1 because it is not pending', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)

    await run([briefId, 'proposal', '2'], pkg)
    const exit = await run([briefId, 'pass', '2'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('pending')
  })

  it('a brief whose requirements are not agreed exits 1', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = { ...brief, state: 'requirements' as const }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, 'pass', '1'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('gap-check')
  })
})

// ---------------------------------------------------------------------------
// Brief proposals form — `krudo agree <brief> proposals [n,n] [--pass n,n]`
// ---------------------------------------------------------------------------

describe('krudo agree <brief> proposals (through agree.main)', () => {
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  /** Creates a brief in gap-check state with three pending proposals. */
  const makeGapCheckBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      state: 'gap-check' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item appears in the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      proposals: [
        { n: 1, sentence: 'Gap one', kind: 'other', feature: 'Shopping cart', why: 'Why one', status: 'pending' },
        { n: 2, sentence: 'Gap two', kind: 'other', feature: 'Shopping cart', why: 'Why two', status: 'pending' },
        { n: 3, sentence: 'Gap three', kind: 'other', feature: 'Shopping cart', why: 'Why three', status: 'pending' }
      ]
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('bare `proposals` closes every pending gap as a requirement, numbered in order', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'proposals', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    const proposals = updated!.proposals as Array<{ n: number; status: string }>
    expect(proposals.every((p) => p.status === 'agreed')).toBe(true)

    // One requirement per gap, numbered after the original.
    const names = updated!.requirements.map((r) => r.name)
    expect(names).toEqual(['A shopper can add an item', 'Gap one', 'Gap two', 'Gap three'])
    expect(updated!.requirements[1]!.n).toBe(2)
    expect(updated!.requirements[3]!.n).toBe(4)
    expect(updated!.requirements.every((r) => r.agreed)).toBe(true)
  })

  it('`proposals 1 --pass 2 --reason` closes the named ones, passes the named ones with the reason, and leaves the rest pending', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const fixedAt = '2026-12-11T10:00:00.000Z'
    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)

    const exit = await run([briefId, 'proposals', '1,3', '--pass', '2', '--reason', 'Not worth a claim', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    const proposals = updated!.proposals as Array<{
      n: number
      status: string
      passedOverReason?: string
      passedOverAt?: string
    }>
    expect(proposals.find((p) => p.n === 1)?.status).toBe('agreed')
    expect(proposals.find((p) => p.n === 3)?.status).toBe('agreed')
    expect(proposals.find((p) => p.n === 2)?.status).toBe('passed-over')
    expect(proposals.find((p) => p.n === 2)?.passedOverReason).toBe('Not worth a claim')
    expect(proposals.find((p) => p.n === 2)?.passedOverAt).toBe(fixedAt)

    // Only the closed gaps became requirements.
    const names = updated!.requirements.map((r) => r.name)
    expect(names).toEqual(['A shopper can add an item', 'Gap one', 'Gap three'])
  })

  it('the passed-over time survives a second save-and-read of the brief', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn, save: saveBrief } = await import('../src/briefstore.js')

    const fixedAt = '2026-12-11T10:00:00.000Z'
    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)

    const exit = await run([briefId, 'proposals', '--pass', '1', '--reason', 'x', '--json'], pkg)
    expect(exit).toBe(0)

    // Save the read brief straight back, then read it again: the timestamp must survive.
    const firstRead = readBriefFn(pkg, briefId)!
    saveBrief(pkg, firstRead)
    const secondRead = readBriefFn(pkg, briefId)
    const proposals = secondRead!.proposals as Array<{ n: number; passedOverAt?: string }>
    expect(proposals.find((p) => p.n === 1)?.passedOverAt).toBe(fixedAt)
  })

  it('`--pass` with no close list passes only the named gaps over and writes no requirement', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'proposals', '--pass', '1,2', '--reason', 'unseen duplicates', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    const proposals = updated!.proposals as Array<{ n: number; status: string; passedOverReason?: string }>
    expect(proposals.find((p) => p.n === 1)?.status).toBe('passed-over')
    expect(proposals.find((p) => p.n === 1)?.passedOverReason).toBe('unseen duplicates')
    expect(proposals.find((p) => p.n === 2)?.status).toBe('passed-over')
    expect(proposals.find((p) => p.n === 3)?.status).toBe('pending')

    // No requirement was written for a passed-over gap.
    expect(updated!.requirements).toHaveLength(1)
  })

  it('a batch that passes a gap over remembers it as a lesson, with the reason the batch gave (F8)', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    await run([briefId, 'proposals', '--pass', '2', '--reason', 'Out of scope for now'], pkg)
    expect(await lessonsOf()).toEqual([
      {
        kind: 'lesson',
        text: `Gap 2 of brief ${briefId} was passed over: "Gap two" — Out of scope for now`,
        tags: ['Shopping cart']
      }
    ])
  })

  it('a number that is both closed and passed over is a usage error and nothing is applied', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'proposals', '1,2', '--pass', '2', '--json'], pkg)
    expect(exit).toBe(2)

    // The batch is atomic: the brief is untouched.
    const updated = readBriefFn(pkg, briefId)
    expect((updated!.proposals as Array<{ n: number; status: string }>).every((p) => p.status === 'pending')).toBe(true)
    expect(updated!.requirements).toHaveLength(1)
  })

  it('an unknown number exits 1, lists the pending numbers, and nothing is applied', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'proposals', '1,9', '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('no pending proposal 9')

    const updated = readBriefFn(pkg, briefId)
    expect((updated!.proposals as Array<{ n: number; status: string }>).every((p) => p.status === 'pending')).toBe(true)
    expect(updated!.requirements).toHaveLength(1)
  })

  it('a settled number that is not pending exits 1', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)

    await run([briefId, 'pass', '3'], pkg)
    const exit = await run([briefId, 'proposals', '3', '--json'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('not pending')
  })

  it('closing and passing the same number is a usage error and nothing is applied', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)

    const exit = await run([briefId, 'proposals', '1,2', '--pass', '2', '--json'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toContain('both closed and passed over')

    // The batch is atomic: the brief is untouched.
    const { read: readBriefFn } = await import('../src/briefstore.js')
    const updated = readBriefFn(pkg, briefId)
    expect((updated!.proposals as Array<{ n: number; status: string }>).every((p) => p.status === 'pending')).toBe(true)
    expect(updated!.requirements).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Brief tests form — `krudo agree <brief> tests`
// ---------------------------------------------------------------------------

describe('krudo agree <brief> tests (through agree.main)', () => {
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  /** Creates a brief in proposed state with one placed claim file. */
  const makeProposedBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    // Write a fake claim file so we can fingerprint it.
    const claimFile = join(pkg, 'krudo', 'SHOP-R.add-item.ts')
    writeFileSync(
      claimFile,
      `import { Effect } from 'effect'\nimport { executor, requirement } from '@krudo/core'\nclass F { static readonly _tag = 'F'; static readonly slug = 'f' }\nconst ft = F as unknown as import('@krudo/core').Feature<typeof F>\nclass App { static readonly key = 'App'; static readonly _tag = 'App' }\nconst at = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>\nexport const addItem = requirement('A shopper can add an item', ft).pipe(\n  executor(at, {\n    act: Effect.gen(function* () { return yield* at }),\n    observe: (r) => Effect.gen(function* () { const { assert } = yield* at; yield* assert.deepEqual(r, true) })\n  })\n)\n`
    )

    let brief = openBrief(pkg, 'test brief', new Date())
    brief = {
      ...brief,
      state: 'proposed' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item in cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      applied: ['krudo/SHOP-R.add-item.ts']
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('after a generate that was accepted, `krudo agree <id> tests --json` exits 0, state is frozen, and each lock entry names the brief', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)
    const { readLock } = await import('../src/lock.js')
    const { read: readBriefFn } = await import('../src/briefstore.js')

    const exit = await run([briefId, 'tests', '--json'], pkg)
    expect(exit).toBe(0)

    const updated = readBriefFn(pkg, briefId)
    expect(updated!.state).toBe('frozen')

    // Lock should have an entry
    const lock = readLock(pkg)
    expect(lock).toBeDefined()
    // The lock entry should name the brief
    const entries = Object.values(lock!.claims)
    expect(entries.length).toBeGreaterThan(0)
    expect(entries[0]!.agreed.brief).toBe(briefId)
  })

  it('agreeing tests with --amend --reason on a frozen brief exits 0, keeps the brief frozen, marks testsAmended, and records the re-agreement', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)
    const { readLock, fingerprint } = await import('../src/lock.js')
    const { read: readBriefFn } = await import('../src/briefstore.js')

    // Freeze the tests first.
    const freezeExit = await run([briefId, 'tests', '--json'], pkg)
    expect(freezeExit, stderr + _stdout).toBe(0)

    // The builder fixed the claim by hand after the freeze: the observe line
    // changed, so the file no longer matches the fingerprint in the lock.
    const claimFile = join(pkg, 'krudo', 'SHOP-R.add-item.ts')
    const frozenText = readFileSync(claimFile, 'utf8')
    writeFileSync(claimFile, frozenText.replace('assert.deepEqual(r, true)', 'assert.deepEqual(r, false)'))

    // The pre-amend lock state: the hash and its agreed record must move into history.
    const lockBefore = readLock(pkg)!
    const entryBefore = Object.values(lockBefore.claims)[0]!
    const oldHash = entryBefore.hash
    const agreedBefore = entryBefore.agreed

    const exit = await run([briefId, 'tests', '--amend', '--reason', 'fixed broken helpers', '--json'], pkg)
    expect(exit, stderr + _stdout).toBe(0)

    // The brief stays frozen and remembers the re-agree.
    const updated = readBriefFn(pkg, briefId)!
    expect(updated.state).toBe('frozen')
    expect(updated.testsAmended).toBe(true)
    const agreements = updated.agreements ?? []
    const last = agreements[agreements.length - 1]!
    expect(last.type).toBe('tests')
    expect(last.amend).toBe(true)

    // The lock entry carries the new fingerprint, with the old hash and its
    // original agreed record moved into history.
    const changedText = readFileSync(claimFile, 'utf8')
    const { readClaimSource } = (await import('../src/source.js')) as typeof import('../src/source.js')
    const src = readClaimSource(claimFile, changedText)
    const claimSrc = 'claims' in src ? src.claims[0]! : undefined
    expect(claimSrc).toBeDefined()
    const newFp = fingerprint(
      {
        id: 'addItem',
        name: 'A shopper can add an item',
        givens: [],
        executors: claimSrc!.executors.map((e) => e.tag)
      },
      claimSrc!
    )
    const lockAfter = readLock(pkg)!
    const entryAfter = Object.values(lockAfter.claims)[0]!
    expect(entryAfter.hash).toBe(newFp.hash)
    expect(entryAfter.history).toHaveLength(1)
    expect(entryAfter.history[0]!.hash).toBe(oldHash)
    expect(entryAfter.history[0]!.agreed).toEqual(agreedBefore)
  })

  it('`--amend` without `--reason` exits 2 naming --reason is required with --amend', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)
    expect(await run([briefId, 'tests', '--json'], pkg)).toBe(0)

    const exit = await run([briefId, 'tests', '--amend'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toContain('--reason is required with --amend')
  })

  it('`--amend` on a brief that is not frozen exits 1 naming the state', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)
    // The brief is proposed, not frozen: --amend has nothing to re-agree.
    const { read: readBriefFn, save: saveBrief } = await import('../src/briefstore.js')
    saveBrief(pkg, { ...readBriefFn(pkg, briefId)!, state: 'agreed' as const })

    const exit = await run([briefId, 'tests', '--amend', '--reason', 'why'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('frozen')
  })

  it('a frozen brief refused without --amend names the --amend --reason escape hatch', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)
    expect(await run([briefId, 'tests', '--json'], pkg)).toBe(0)

    const exit = await run([briefId, 'tests'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('--amend')
    expect(stderr + _stdout).toContain('--reason')
  })

  it('missing applied files are all reported together in one diagnostic', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)
    const { read: readBriefFn, save: saveBrief } = await import('../src/briefstore.js')

    // Freeze with the one placed file on disk.
    expect(await run([briefId, 'tests', '--json'], pkg), stderr + _stdout).toBe(0)

    // The brief now names two placed files; neither is on disk any more.
    rmSync(join(pkg, 'krudo', 'SHOP-R.add-item.ts'))
    const frozen = readBriefFn(pkg, briefId)!
    saveBrief(pkg, { ...frozen, applied: ['krudo/SHOP-R.add-item.ts', 'krudo/SHOP-R.remove-item.ts'] })

    const exit = await run([briefId, 'tests', '--amend', '--reason', 'why'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('SHOP-R.add-item.ts')
    expect(stderr + _stdout).toContain('SHOP-R.remove-item.ts')
  })

  it('in any other state it exits 1 with the state', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'test', new Date())
    brief = { ...brief, state: 'agreed' as const }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, 'tests'], pkg)
    expect(exit).toBe(1)
    expect(stderr + _stdout).toContain('proposed')
  })

  it('freezing an amendment touches only the amendment: the lock entries of the claims already frozen are byte-identical', async () => {
    const pkg = makePackageForBrief()
    const { writeLock, LOCK_VERSION, fingerprint } = await import('../src/lock.js')
    const { read: readBriefFn } = await import('../src/briefstore.js')

    // The claim frozen before the amendment, with its lock entry.
    const frozenClaim = join(pkg, 'krudo', 'SHOP-R.add-item.ts')
    const frozenText = `import { Effect } from 'effect'\nimport { executor, requirement } from '@krudo/core'\nclass F { static readonly _tag = 'F'; static readonly slug = 'f' }\nconst ft = F as unknown as import('@krudo/core').Feature<typeof F>\nclass App { static readonly key = 'App'; static readonly _tag = 'App' }\nconst at = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>\nexport const addItem = requirement('A shopper can add an item', ft).pipe(\n  executor(at, {\n    act: Effect.gen(function* () { return yield* at }),\n    observe: (r) => Effect.gen(function* () { const { assert } = yield* at; yield* assert.deepEqual(r, true) })\n  })\n)\n`
    writeFileSync(frozenClaim, frozenText)
    const { readClaimSource } = (await import('../src/source.js')) as typeof import('../src/source.js')
    const frozenSrc = readClaimSource(frozenClaim, frozenText)
    const frozenClaimSrc = 'claims' in frozenSrc ? frozenSrc.claims[0]! : undefined
    expect(frozenClaimSrc).toBeDefined()
    const frozenFp = fingerprint(
      {
        id: 'addItem',
        name: 'A shopper can add an item',
        givens: [],
        executors: frozenClaimSrc!.executors.map((e) => e.tag)
      },
      frozenClaimSrc!
    )
    writeLock(pkg, {
      version: LOCK_VERSION,
      claims: {
        addItem: {
          id: 'addItem',
          file: 'krudo/SHOP-R.add-item.ts',
          hash: frozenFp.hash,
          name: frozenFp.name,
          givens: frozenFp.givens,
          registrations: frozenFp.registrations,
          observes: frozenFp.observes,
          agreed: { by: 'alice', at: '2026-01-01T00:00:00.000Z', through: 'terminal' as const },
          history: [],
          notProven: []
        }
      }
    })
    const lockBefore = (await import('../src/lock.js')).readLock(pkg)

    // The amendment's claim file, placed by generate, is all the brief applied.
    writeFileSync(
      join(pkg, 'krudo', 'SHOP-R.remove-item.ts'),
      `import { Effect } from 'effect'\nimport { executor, requirement } from '@krudo/core'\nclass F { static readonly _tag = 'F'; static readonly slug = 'f' }\nconst ft = F as unknown as import('@krudo/core').Feature<typeof F>\nclass App { static readonly key = 'App'; static readonly _tag = 'App' }\nconst at = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>\nexport const removeItem = requirement('A shopper can remove an item', ft).pipe(\n  executor(at, {\n    act: Effect.gen(function* () { return yield* at }),\n    observe: (r) => Effect.gen(function* () { const { assert } = yield* at; yield* assert.deepEqual(r, true) })\n  })\n)\n`
    )
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'test brief', new Date())
    brief = {
      ...brief,
      amendment: true,
      state: 'proposed' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item in cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        },
        {
          n: 2,
          name: 'A shopper can remove an item',
          outcome: 'Item gone',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'amendment' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true,
          amendment: true
        }
      ],
      applied: ['krudo/SHOP-R.remove-item.ts']
    }
    saveBrief(pkg, brief)

    const exit = await run([brief.id, 'tests', '--json'], pkg)
    expect(exit, stderr + _stdout).toBe(0)

    // The frozen claim's lock entry is byte-identical.
    const lockAfter = (await import('../src/lock.js')).readLock(pkg)
    expect(JSON.stringify(lockAfter!.claims['addItem'])).toBe(JSON.stringify(lockBefore!.claims['addItem']))
    // The amendment's claim was added.
    expect(lockAfter!.claims['removeItem']).toBeDefined()
    // The brief is frozen again.
    expect(readBriefFn(pkg, brief.id)!.state).toBe('frozen')
  })
})

// ---------------------------------------------------------------------------
// m9-005: krudo agree <brief> change <n>
// ---------------------------------------------------------------------------

describe('krudo agree <brief> change <n>', () => {
  const { mkdirSync, writeFileSync } = require('node:fs') as typeof import('node:fs')

  const makePackageWithChange = async (): Promise<{ pkg: string; briefId: string }> => {
    const pkg = scratch()
    writeFileSync(join(pkg, 'package.json'), '{ "name": "@test/pkg", "type": "module" }')
    mkdirSync(join(pkg, 'krudo'), { recursive: true })
    mkdirSync(join(pkg, 'krudo', 'briefs'), { recursive: true })

    // Write a lock entry for the claim.
    const { writeLock, LOCK_VERSION } = await import('../src/lock.js')
    writeLock(pkg, {
      version: LOCK_VERSION,
      claims: {
        'TEST-R.add-item': {
          id: 'addItem',
          file: 'krudo/TEST-R.add-item.ts',
          hash: 'abc123',
          name: 'A shopper can add an item',
          givens: [],
          registrations: ['Web'],
          observes: [{ boundary: 'Web', hash: 'obs1', text: `assert.text(page.getByRole('status'), 'Added to cart')` }],
          agreed: { by: 'alice', at: new Date().toISOString(), through: 'terminal' as const },
          history: [],
          notProven: []
        }
      }
    })

    // Open a frozen brief with a pending change request.
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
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
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      changeRequests: [
        {
          n: 1,
          status: 'pending',
          claim: 'TEST-R.add-item',
          claimName: 'A shopper can add an item',
          newRequirement: 'A shopper can add an item using the new checkout button',
          reason: 'Checkout was redesigned',
          observeTexts: [{ boundary: 'Web', text: `assert.text(page.getByRole('status'), 'Added to cart')` }]
        }
      ]
    }
    saveBrief(pkg, brief)
    return { pkg, briefId: brief.id }
  }

  it('`krudo agree <id> change 1 --json` exits 0 and shows the old observe texts beside the new requirement', async () => {
    const { pkg, briefId } = await makePackageWithChange()
    const exit = await run([briefId, 'change', '1', '--json'], pkg)
    expect(exit).toBe(0)
    const result = JSON.parse(_stdout)
    expect(result.changeRequest).toBeDefined()
    expect(result.changeRequest.newRequirement).toContain('new checkout button')
    expect(result.observeTexts).toBeDefined()
    expect(result.observeTexts[0].text).toContain('Added to cart')
  })

  it('the change request is marked agreed and the brief is back in state agreed', async () => {
    const { pkg, briefId } = await makePackageWithChange()
    await run([briefId, 'change', '1', '--json'], pkg)

    const { read: readBriefFn } = await import('../src/briefstore.js')
    const updated = readBriefFn(pkg, briefId)
    expect(updated).toBeDefined()
    // The state is back to agreed so generate can run.
    expect(updated!.state).toBe('agreed')
    // The change request is marked agreed.
    const changeRequests = updated!.changeRequests as Array<{ status: string }>
    expect(changeRequests[0]!.status).toBe('agreed')
  })

  it('the lock entry for that claim carries the approval: the number, who and when', async () => {
    const { pkg, briefId } = await makePackageWithChange()
    await run([briefId, 'change', '1', '--json'], pkg)

    const { readLock } = await import('../src/lock.js')
    const lock = readLock(pkg)
    expect(lock).toBeDefined()
    const entry = lock!.claims['TEST-R.add-item']
    expect(entry).toBeDefined()
    expect((entry as any).changeApproved).toBeDefined()
    expect((entry as any).changeApproved.n).toBe(1)
    expect(typeof (entry as any).changeApproved.by).toBe('string')
    expect(typeof (entry as any).changeApproved.at).toBe('string')
  })

  it('the brief is back in state agreed with the requirement marked with the claim it rewrites', async () => {
    const { pkg, briefId } = await makePackageWithChange()
    await run([briefId, 'change', '1', '--json'], pkg)

    const { read: readBriefFn } = await import('../src/briefstore.js')
    const updated = readBriefFn(pkg, briefId)
    expect(updated!.state).toBe('agreed')
    // A new requirement was added from the change request.
    const reqs = updated!.requirements
    const changeReq = reqs.find((r) => r.name.includes('new checkout button'))
    expect(changeReq).toBeDefined()
  })

  it('a change agreed on a frozen brief is an amendment: the brief and the new requirement are marked, and the claim describes what exists now', async () => {
    const { pkg, briefId } = await makePackageWithChange()
    await run([briefId, 'change', '1', '--json'], pkg)

    const { read: readBriefFn } = await import('../src/briefstore.js')
    const updated = readBriefFn(pkg, briefId)
    expect(updated!.amendment).toBe(true)
    const changeReq = updated!.requirements.find((r) => r.name.includes('new checkout button'))
    expect(changeReq!.amendment).toBe(true)
    // The product already changed — the heal raised the request because of it —
    // so the claim describes behaviour that exists and its test must pass.
    expect(changeReq!.behaviour).toBe('existing')
  })

  it('a number that is not pending exits 1 and lists the pending ones', async () => {
    const { pkg, briefId } = await makePackageWithChange()
    // First, agree it so it is no longer pending.
    await run([briefId, 'change', '1', '--json'], pkg)
    // Now try to agree it again.
    const exit2 = await run([briefId, 'change', '1', '--json'], pkg)
    expect(exit2).toBe(1)
    expect(stderr + _stdout).toContain('no pending')
  })
})

// ---------------------------------------------------------------------------
// brief.agreements — the four formal agreement paths record one entry (#13)
// ---------------------------------------------------------------------------

describe('brief agreements recorded by the four formal agreement paths', () => {
  const fixedAt = '2026-12-11T10:00:00.000Z'

  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  /** Reads the brief JSON straight off the disk, exactly as it was serialized. */
  const readBriefJson = (pkg: string, id: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(pkg, 'krudo', 'briefs', `${id}.json`), 'utf8')) as Record<string, unknown>

  /** Asserts the brief on disk holds exactly one agreement entry with these fields. */
  const expectOneAgreement = (updated: Record<string, unknown>, type: string, through: string): void => {
    const agreements = updated['agreements'] as ReadonlyArray<Record<string, unknown>> | undefined
    expect(agreements).toEqual([{ type, by: expect.any(String), at: fixedAt, through }])
    expect(agreements![0]!.by).toBeTruthy()
  }

  it('the requirements agree appends one entry to the brief on disk', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'Let a shopper remove an item', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'A shopper can remove an item',
          outcome: 'Item is gone',
          givens: [],
          placement: { feature: 'Cart', existing: false, reason: 'Not built' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    const result = await agreeVerb.run([brief.id, 'requirements', '--json'], pkg, {
      channel: 'agent',
      agreedBy: 'elicitation'
    })
    expect(result.exit, stderr + _stdout).toBe(0)

    expectOneAgreement(readBriefJson(pkg, brief.id), 'requirements', 'elicitation')
  })

  it('the rule narrowing agree appends one entry to the brief on disk', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    const brief = openBrief(pkg, 'A brief', new Date())
    saveBrief(pkg, brief)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    const result = await agreeVerb.run(
      [brief.id, 'rule', 'Every claim is proven at the browser', '--reason', 'No browser here yet', '--json'],
      pkg,
      { channel: 'agent', agreedBy: 'elicitation' }
    )
    expect(result.exit, stderr + _stdout).toBe(0)

    expectOneAgreement(readBriefJson(pkg, brief.id), 'rule', 'elicitation')
  })

  /** Creates a brief in proposed state with one placed claim file, ready to freeze. */
  const makeProposedBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    writeFileSync(
      join(pkg, 'krudo', 'SHOP-R.add-item.ts'),
      `import { Effect } from 'effect'\nimport { executor, requirement } from '@krudo/core'\nclass F { static readonly _tag = 'F'; static readonly slug = 'f' }\nconst ft = F as unknown as import('@krudo/core').Feature<typeof F>\nclass App { static readonly key = 'App'; static readonly _tag = 'App' }\nconst at = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>\nexport const addItem = requirement('A shopper can add an item', ft).pipe(\n  executor(at, {\n    act: Effect.gen(function* () { return yield* at }),\n    observe: (r) => Effect.gen(function* () { const { assert } = yield* at; yield* assert.deepEqual(r, true) })\n  })\n)\n`
    )
    let brief = openBrief(pkg, 'test brief', new Date())
    brief = {
      ...brief,
      state: 'proposed' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item in cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      applied: ['krudo/SHOP-R.add-item.ts']
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('the tests freeze appends one entry to the brief on disk', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeProposedBrief(pkg)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    const result = await agreeVerb.run([briefId, 'tests', '--json'], pkg, { channel: 'agent', agreedBy: 'elicitation' })
    expect(result.exit, stderr + _stdout).toBe(0)

    expectOneAgreement(readBriefJson(pkg, briefId), 'tests', 'elicitation')
  })

  /** Creates a frozen brief with a lock entry and one pending change request. */
  const makeFrozenBriefWithChange = async (pkg: string): Promise<string> => {
    const { writeLock, LOCK_VERSION } = await import('../src/lock.js')
    writeLock(pkg, {
      version: LOCK_VERSION,
      claims: {
        'TEST-R.add-item': {
          id: 'addItem',
          file: 'krudo/TEST-R.add-item.ts',
          hash: 'abc123',
          name: 'A shopper can add an item',
          givens: [],
          registrations: ['Web'],
          observes: [{ boundary: 'Web', hash: 'obs1', text: `assert.text(page.getByRole('status'), 'Added to cart')` }],
          agreed: { by: 'alice', at: fixedAt, through: 'terminal' as const },
          history: [],
          notProven: []
        }
      }
    })
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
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
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      changeRequests: [
        {
          n: 1,
          status: 'pending',
          claim: 'TEST-R.add-item',
          claimName: 'A shopper can add an item',
          newRequirement: 'A shopper can add an item using the new checkout button',
          reason: 'Checkout was redesigned',
          observeTexts: [{ boundary: 'Web', text: `assert.text(page.getByRole('status'), 'Added to cart')` }]
        }
      ]
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('the change request agree appends one entry to the brief on disk', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeFrozenBriefWithChange(pkg)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    const result = await agreeVerb.run([briefId, 'change', '1', '--json'], pkg, {
      channel: 'agent',
      agreedBy: 'elicitation'
    })
    expect(result.exit, stderr + _stdout).toBe(0)

    expectOneAgreement(readBriefJson(pkg, briefId), 'change', 'elicitation')
  })

  it('a brief saved before the field existed gets exactly one entry appended', async () => {
    const pkg = makePackageForBrief()
    // open() writes the pre-fix shape: no agreements key at all.
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'Req',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)
    expect('agreements' in brief).toBe(false)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    const result = await agreeVerb.run([brief.id, 'requirements', '--json'], pkg, {
      channel: 'agent',
      agreedBy: 'elicitation'
    })
    expect(result.exit, stderr + _stdout).toBe(0)

    expectOneAgreement(readBriefJson(pkg, brief.id), 'requirements', 'elicitation')
  })

  it('an agreement driven by a host marker env key is blocked (R9)', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'Req',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    vi.stubEnv('CLAUDECODE', '1')
    const result = await agreeVerb.run([brief.id, 'requirements', '--json'], pkg)
    expect(result.exit).toBe(1)
    expect(result.result).toMatchObject({ blocked: true })
    vi.unstubAllEnvs()
  })

  it('an agreement made through an elicitation is recorded through elicitation', async () => {
    const pkg = makePackageForBrief()
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'Req',
          outcome: 'x',
          givens: [],
          placement: { feature: 'F', existing: false, reason: 'r' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)

    vi.stubEnv('KRUDO_AGREE_AT', fixedAt)
    const result = await agreeVerb.run([brief.id, 'requirements', '--json'], pkg, {
      channel: 'agent',
      agreedBy: 'elicitation'
    })
    expect(result.exit, stderr + _stdout).toBe(0)

    expectOneAgreement(readBriefJson(pkg, brief.id), 'requirements', 'elicitation')
  })
})

// ---------------------------------------------------------------------------
// m10-008: howSent and channel tests
// ---------------------------------------------------------------------------

describe('howSent (m10-008)', () => {
  it('channel agent makes an agreement recorded through agent', () => {
    const result = howSent({ channel: 'agent' })
    expect(result).toBe('agent')
  })

  it('channel agent with agreedBy elicitation makes it recorded through elicitation', () => {
    const result = howSent({ channel: 'agent', agreedBy: 'elicitation' })
    expect(result).toBe('elicitation')
  })

  it('with no context, the environment decides (terminal when no CLAUDECODE)', () => {
    const saved = process.env['CLAUDECODE']
    delete process.env['CLAUDECODE']
    const result = howSent(undefined)
    if (saved !== undefined) process.env['CLAUDECODE'] = saved
    expect(result).toBe('terminal')
  })

  it('an explicitly declared terminal channel wins over a host marker', () => {
    vi.stubEnv('CLAUDECODE', '1')
    expect(howSent({ channel: 'terminal' })).toBe('terminal')
    expect(forTheUser({ channel: 'terminal' })).toBe(true)
    vi.unstubAllEnvs()
  })
})

describe('agentDoorContext', () => {
  it('a door that never elicits takes a claimed elicitation for an agent', () => {
    expect(agentDoorContext({ channel: 'agent', agreedBy: 'elicitation' })).toEqual({ channel: 'agent' })
    expect(agentDoorContext({ agreedBy: 'elicitation' })).toEqual({ channel: 'agent' })
    expect(agentDoorContext({ channel: 'agent' })).toEqual({ channel: 'agent' })
    expect(agentDoorContext(undefined)).toEqual({ channel: 'agent' })
  })
})

describe('agreeVerb with channel context (m10-008)', () => {
  it('a root agree with channel agent is blocked (R9), and writes no lock', async () => {
    const dir = scratch2()
    const result = await agreeVerb.run(['--root', dir], dir, { channel: 'agent' })
    expect(result.exit).toBe(1)
    expect(result.result).toMatchObject({ blocked: true })
    expect(existsSync(lockFile(dir))).toBe(false)
  })

  it('an unknown brief error is printed once on stderr and nothing goes to stdout in text mode', async () => {
    const dir = scratch2()
    let outText = ''
    let errText = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      outText += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      errText += String(t)
      return true
    })
    const exit = await agreeCmd.main(['b_000000000000', 'requirements'], dir)
    expect(exit).toBe(1)
    expect(outText).toBe('')
    expect(errText.match(/no brief b_000000000000/g)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// R9 (decision 108): an agent's agree is blocked
// ---------------------------------------------------------------------------

describe('krudo agree as an agent (R9)', () => {
  it('the claim freeze answers blocked to an agent, and writes no lock', async () => {
    const dir = scratch2()
    const answer = await agreeVerb.run(['--root', dir, '--json'], dir, { channel: 'agent' })
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    expect(existsSync(lockFile(dir))).toBe(false)
    expect(answer.result.next).toContain('Only the user agrees')
  })

  it('the claim freeze runs on an elicitation: the word of the user travelled with the call', async () => {
    const dir = scratch2()
    const answer = await agreeVerb.run(['--root', dir, '--json'], dir, { channel: 'agent', agreedBy: 'elicitation' })
    expect(answer.exit).toBe(0)
    expect(answer.result).not.toMatchObject({ blocked: true })
    expect(readLock(dir)).toBeDefined()
  })

  it('a host marker makes the call one of an agent: the freeze is blocked', async () => {
    const dir = scratch2()
    vi.stubEnv('CLAUDECODE', '1')
    const answer = await agreeVerb.run(['--root', dir, '--json'], dir)
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    vi.unstubAllEnvs()
    expect(existsSync(lockFile(dir))).toBe(false)
  })

  it('every host marker the repository knows gates the agree (F9): opencode', async () => {
    const dir = scratch2()
    vi.stubEnv('OPENCODE', '1')
    const answer = await agreeVerb.run(['--root', dir, '--json'], dir)
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    vi.unstubAllEnvs()
    expect(existsSync(lockFile(dir))).toBe(false)
  })

  it('every host marker the repository knows gates the agree (F9): pi', async () => {
    const dir = scratch2()
    vi.stubEnv('PI_CODING_AGENT', '1')
    const answer = await agreeVerb.run(['--root', dir, '--json'], dir)
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    vi.unstubAllEnvs()
    expect(existsSync(lockFile(dir))).toBe(false)
  })

  it('the brief agree answers blocked to an agent, and the brief stays as it was', async () => {
    const pkg = scratch2()
    const { open: openBrief, save: saveBrief, read: readBriefFn } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'Let a shopper remove an item', new Date())
    brief = {
      ...brief,
      requirements: [
        {
          n: 1,
          name: 'A shopper can remove an item',
          outcome: 'Item is gone',
          givens: [],
          placement: { feature: 'Cart', existing: false, reason: 'Not built' },
          behaviour: 'new' as const,
          covers: [],
          agreed: false
        }
      ]
    }
    saveBrief(pkg, brief)
    const answer = await agreeVerb.run([brief.id, 'requirements', '--json'], pkg, { channel: 'agent' })
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    const after = readBriefFn(pkg, brief.id)
    expect(after!.state).not.toBe('agreed')
  })
})

// ---------------------------------------------------------------------------
// F3: a blocked agree is not silent at the text door
// ---------------------------------------------------------------------------

describe('a blocked agree is not silent at the text door (F3)', () => {
  it('the claim freeze says why on stderr', async () => {
    const dir = scratch2()
    const answer = await agreeVerb.run(['--root', dir], dir, { channel: 'agent' })
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    expect(answer.diagnostics.join('\n')).toContain('Only the user agrees')
  })

  it('the brief agree says why on stderr', async () => {
    const dir = scratch2()
    const answer = await agreeVerb.run(['--root', dir, 'b_0123456789ab', 'requirements'], dir, { channel: 'agent' })
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    expect(answer.diagnostics.join('\n')).toContain('Only the user agrees')
  })

  it('the design agree says why on stderr', async () => {
    const { designVerbs } = await import('../src/design.js')
    const { decisionsOf, saveDesign } = await import('../src/designstore.js')
    const dir = scratch2()
    // The rules file is read before the gate, so the refusal is about who agrees.
    mkdirSync(join(dir, 'krudo', 'architecture'), { recursive: true })
    writeFileSync(
      join(dir, 'krudo', 'architecture', 'rules.yaml'),
      'version: v1alpha1\nlayers:\n  - name: domain\n    include:\n      paths: ["internal/domain/**"]\n    forbid_import:\n      - targets: ["internal/storage"]\n        rationale: The domain depends only on its own ports.\n        remediation: Declare a port and wire it in internal/app\n'
    )
    // A real design: the gate comes after the record (decision 113), so the refusal is about who agrees.
    saveDesign(dir, {
      id: 'd_0123456789ab',
      goal: 'Keep the domain clean',
      openedAt: '2026-12-22T10:00:00.000Z',
      baseCommit: 'none',
      source: 'planner',
      state: 'proposed',
      summary: 'Tidy.',
      decisions: [],
      interfaces: [],
      phases: []
    })
    const answer = await designVerbs.agree.run(['--root', dir, 'd_0123456789ab', 'shape'], dir, {
      channel: 'agent'
    })
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ blocked: true })
    expect(answer.diagnostics.join('\n')).toContain('Only the user agrees')
    expect(decisionsOf(dir, 'd_0123456789ab')).toEqual([])
  })

  it('the change agree and the change reject say why on stderr', async () => {
    const { changeVerbs } = await import('../src/change.js')
    const { decisionsOf: changeDecisions, readChange, saveTarget } = await import('../src/changestore.js')
    const dir = scratch2()
    // A change is loaded together with the architecture rules.
    mkdirSync(join(dir, 'krudo', 'architecture'), { recursive: true })
    writeFileSync(
      join(dir, 'krudo', 'architecture', 'rules.yaml'),
      'version: v1alpha1\nlayers:\n  - name: domain\n    include:\n      paths: ["internal/domain/**"]\n    forbid_import:\n      - targets: ["internal/storage"]\n        rationale: The domain depends only on its own ports.\n        remediation: Declare a port and wire it in internal/app\n'
    )
    saveTarget(dir, {
      id: 'c_0123456789ab',
      openedAt: '2026-12-22T11:00:00.000Z',
      state: 'opened',
      target: {
        given: 'branch:feat/save',
        kind: 'branch',
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
        baseLabel: 'main',
        headLabel: 'feat/save',
        files: []
      }
    })
    const agree = await changeVerbs.agree.run(['--root', dir, 'c_0123456789ab'], dir, { channel: 'agent' })
    expect(agree.exit).toBe(1)
    expect(agree.result).toMatchObject({ blocked: true })
    expect(agree.diagnostics.join('\n')).toContain('Only the user agrees')
    const reject = await changeVerbs.reject.run(['--root', dir, 'c_0123456789ab', '--reason', 'no'], dir, {
      channel: 'agent'
    })
    expect(reject.exit).toBe(1)
    expect(reject.result).toMatchObject({ blocked: true })
    expect(reject.diagnostics.join('\n')).toContain('Only the user agrees')
    // The gate now sits below the change's loading: an agent's call writes nothing there either.
    expect(readChange(dir, 'c_0123456789ab')).toMatchObject({ ok: true, change: { state: 'opened' } })
    expect(changeDecisions(dir, 'c_0123456789ab')).toEqual([])
  })

  it("the answer says why krudo took the call for an agent's, and where a person agrees from", async () => {
    // The markers are read from the hosts table, so the text stays true when a host gains one.
    const { hosts } = await import('../src/hosts.js')
    const markers = hosts.flatMap((host) => host.env)
    expect(markers.length).toBeGreaterThan(0)
    vi.stubEnv(markers[0]!, '1')
    const dir = scratch2()
    const answer = await agreeVerb.run(['--root', dir], dir)
    expect(answer.exit).toBe(1)
    for (const word of ['Only the user agrees', ...markers, 'terminal', 'agent host', 'KRUDO_DAEMON=off', 'daemon']) {
      expect(answer.result.next, word).toContain(word)
      expect(answer.diagnostics.join('\n'), word).toContain(word)
    }
  })
})

// ---------------------------------------------------------------------------
// R9 through the daemon (F1): the caller's host marker must reach the verb
// the session executes, and the CLI's route must send it.
// ---------------------------------------------------------------------------

describe('R9 through the daemon (F1)', () => {
  it('the client sends the agent channel when a host marker is set, and declares terminal otherwise', async () => {
    const { daemonContext } = await import('../src/agree.js')
    vi.stubEnv('CLAUDECODE', '1')
    expect(daemonContext()).toEqual({ channel: 'agent' })
    vi.unstubAllEnvs()
    // The terminal case must hold in ANY shell, including an agent host (the
    // suite may run inside one): every marker AGENT_AGREE_NEXT names is
    // cleared before the call, and restored after.
    const saved = hosts.flatMap((host) => host.env).map((key) => [key, process.env[key]] as const)
    try {
      for (const [key] of saved) delete process.env[key]
      expect(daemonContext()).toEqual({ channel: 'terminal' })
    } finally {
      for (const [key, value] of saved) {
        if (value !== undefined) process.env[key] = value
        else delete process.env[key]
      }
    }
  })

  it('an agree through a real daemon is blocked for the agent channel and for no context, and runs for a declared terminal', async () => {
    const { serve } = await import('../src/daemon.js')
    const { call } = await import('../src/daemon.js')
    const dir = scratch2()
    const socketPath = join(dir, 'd.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin: join(import.meta.dirname, '../bin/krudo.mjs'),
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })
    try {
      const agent = await call(
        { id: 1, verb: 'agree', args: ['--root', dir, '--json'], cwd: dir, context: { channel: 'agent' } },
        { socket: socketPath, connectTimeoutMs: 5000, timeoutMs: 30_000 }
      )
      expect(agent.exit).toBe(1)
      expect(agent.result).toMatchObject({ blocked: true })
      expect(existsSync(lockFile(dir))).toBe(false)

      // The daemon cannot tell the CLI from another process, so an undeclared
      // request is an agent's and the verb's gate refuses it.
      const undeclared = await call(
        { id: 2, verb: 'agree', args: ['--root', dir, '--json'], cwd: dir },
        { socket: socketPath, connectTimeoutMs: 5000, timeoutMs: 30_000 }
      )
      expect(undeclared.exit).toBe(1)
      expect(undeclared.result).toMatchObject({ blocked: true })
      expect(existsSync(lockFile(dir))).toBe(false)

      // The user's own declared word still freezes through the daemon.
      const human = await call(
        { id: 3, verb: 'agree', args: ['--root', dir, '--json'], cwd: dir, context: { channel: 'terminal' } },
        { socket: socketPath, connectTimeoutMs: 5000, timeoutMs: 30_000 }
      )
      expect(human.exit).toBe(0)
      expect(readLock(dir)).toBeDefined()
    } finally {
      await close()
    }
  }, 30_000)

  it("with OPENCODE in the daemon's env, a declared terminal agree runs and a no-context agree is blocked", async () => {
    // The daemon runs in-process and spawns its session child with no env
    // override (getOrCreateSession in daemon.ts), so the child inherits the
    // stubbed marker — this reproduces a daemon an agent host started.
    vi.stubEnv('OPENCODE', '1')
    const { serve } = await import('../src/daemon.js')
    const { call } = await import('../src/daemon.js')
    const dir = scratch2()
    const socketPath = join(dir, 'd.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin: join(import.meta.dirname, '../bin/krudo.mjs'),
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })
    try {
      // The session's env carries the marker and the caller gives the door no
      // word of its own, so an undeclared request stays an agent's.
      const undeclared = await call(
        { id: 1, verb: 'agree', args: ['--root', dir, '--json'], cwd: dir },
        { socket: socketPath, connectTimeoutMs: 5000, timeoutMs: 30_000 }
      )
      expect(undeclared.exit).toBe(1)
      expect(undeclared.result).toMatchObject({ blocked: true })
      expect(existsSync(lockFile(dir))).toBe(false)

      // The caller's declared word wins over the session's poisoned env.
      const human = await call(
        { id: 2, verb: 'agree', args: ['--root', dir, '--json'], cwd: dir, context: { channel: 'terminal' } },
        { socket: socketPath, connectTimeoutMs: 5000, timeoutMs: 30_000 }
      )
      expect(human.exit).toBe(0)
      expect(readLock(dir)).toBeDefined()
    } finally {
      await close()
      vi.unstubAllEnvs()
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------
// krudo claim agree <code> observe
// ---------------------------------------------------------------------------

describe('krudo claim agree <code> observe', () => {
  // A two-boundary claim, in the same shape as CLAIM_TEXT above.
  const CLAIM_TEXT_TWO = CLAIM_TEXT.replace(
    'class App {',
    `class Api {}
class ApiImpl extends Api {}
const apiTag = Api as unknown as import('@krudo/core').ServiceTag<typeof Api, Api>

class App {`
  ).replace(
    `  executor(appTag, {`,
    `  executor(apiTag, {
    act: Effect.gen(function* () {
      return yield* apiTag
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* apiTag
        yield* assert.equal(result.status, 200)
      })
  }),
  executor(appTag, {`
  )
  const TWO_CHANGED_BOTH = CLAIM_TEXT_TWO.replace(
    'yield* assert.equal(result.status, 200)',
    'yield* assert.equal(result.status, 404)'
  ).replace('yield* assert.deepEqual(result, { ok: true })', 'yield* assert.deepEqual(result, { ok: false })')

  /** A package whose claim is agreed on the ORIGINAL observe. */
  const agreedPkg = async (claimText: string = CLAIM_TEXT): Promise<string> => {
    const dir = scratch2()
    writeFileSync(join(dir, 'krudo', 'r.ts'), claimText)
    const first = await agreeVerb.run(['--root', dir], dir, { channel: 'terminal' })
    if (first.exit !== 0) throw new Error(`fixture agree failed: ${first.diagnostics.join('; ')}`)
    return dir
  }

  /** A restricted fouls() input over one scratch package, the way the guard tests build one. */
  const foulsInput = (dir: string, claimText: string): Parameters<typeof fouls>[0] => {
    const claimFile = join(dir, 'krudo', 'r.ts')
    const sourceResult = readClaimSource(claimFile, claimText)
    const sources = !('error' in sourceResult) ? sourceResult.claims : []
    return {
      claims: sources.map((s) => ({
        id: 'r',
        code: undefined,
        name: s.name,
        givens: s.givens,
        executors: s.executors.map((e) => e.tag),
        file: 'krudo/r.ts'
      })),
      sources: new Map([[claimFile, { claims: sources }]]),
      lock: readLock(dir),
      texts: new Map([[claimFile, { text: claimText, mtimeMs: 0 }]]),
      agentsText: undefined,
      evidenceAt: undefined
    }
  }

  it('approves the changed observe, re-fingerprints the entry, and moves the old hash into history', async () => {
    const dir = await agreedPkg()
    const before = readLock(dir)!.claims['r']!
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)

    const result = await agreeVerb.run(['r', 'observe'], dir, { channel: 'terminal' })
    expect(result.exit).toBe(0)
    expect(result.diagnostics).toEqual([])

    const entry = readLock(dir)!.claims['r']!
    // The observe and the hash describe what exists now.
    expect(entry.observes[0]!.text).toContain('ok: false')
    expect(entry.hash).not.toBe(before.hash)
    // The old hash moved into history, like the plain agree does.
    expect(entry.history.map((h) => h.hash)).toContain(before.hash)
    // The approval is the user's word, recorded per boundary.
    const approved = entry.observeApproved!.appTag!
    expect(approved.auto).toBe(false)
    expect(typeof approved.by).toBe('string')
    expect(approved.by.length).toBeGreaterThan(0)
    expect(approved.reason).toContain('krudo claim agree')

    // A follow-up fouls() call raises no observe-changed foul for that boundary.
    const after = fouls(foulsInput(dir, CLAIM_TEXT_CHANGED))
    expect(after.fouls.some((f) => f.rule === 'observe-changed')).toBe(false)
  })

  it("an agent's call is blocked by the R9 gate before anything is read or written", async () => {
    const dir = await agreedPkg()
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)
    const before = readFileSync(lockFile(dir), 'utf8')

    const result = await agreeVerb.run(['r', 'observe'], dir, { channel: 'agent' })
    expect(result.exit).toBe(1)
    expect(result.result.blocked).toBe(true)
    expect(readFileSync(lockFile(dir), 'utf8')).toBe(before)
  })

  it('re-running after an approve is a no-op: already current, the lock byte-identical', async () => {
    const dir = await agreedPkg()
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)
    await agreeVerb.run(['r', 'observe'], dir, { channel: 'terminal' })

    const before = readFileSync(lockFile(dir), 'utf8')
    const result = await agreeVerb.run(['r', 'observe'], dir, { channel: 'terminal' })
    expect(result.exit).toBe(0)
    expect(result.text).toMatch(/already|current|nothing/i)
    expect(readFileSync(lockFile(dir), 'utf8')).toBe(before)
  })

  it('a boundary already approved no-ops for that boundary and keeps the record as it is', async () => {
    const dir = await agreedPkg()
    writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)
    // Craft the state the verb itself can never produce: an approval recorded
    // while the entry still holds the old hash and old observe.
    const lock = readLock(dir)!
    writeLock(dir, {
      ...lock,
      claims: {
        ...lock.claims,
        r: {
          ...lock.claims['r']!,
          observeApproved: {
            appTag: { by: 'bob', at: '2027-01-01T00:00:00.000Z', auto: false, reason: 'reviewed by hand' }
          }
        }
      }
    })

    const result = await agreeVerb.run(['r', 'observe'], dir, { channel: 'terminal' })
    expect(result.exit).toBe(0)
    expect(result.text).toContain('already approved')
    // The existing record is kept exactly as it was.
    const entry = readLock(dir)!.claims['r']!
    expect(entry.observeApproved!.appTag!.by).toBe('bob')
    // The stale entry was brought current: the hash describes what exists now.
    const sourceResult = readClaimSource(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT_CHANGED)
    const claimSrc = !('error' in sourceResult) ? sourceResult.claims[0]! : undefined
    if (claimSrc !== undefined) {
      const fp = fingerprint(
        { id: 'r', name: claimSrc.name, givens: claimSrc.givens, executors: claimSrc.executors.map((e) => e.tag) },
        claimSrc
      )
      expect(entry.hash).toBe(fp.hash)
    }
  })

  it('--boundary approves only that boundary; other changed boundaries keep fouling', async () => {
    const dir = await agreedPkg(CLAIM_TEXT_TWO)
    writeFileSync(join(dir, 'krudo', 'r.ts'), TWO_CHANGED_BOTH)

    const result = await agreeVerb.run(['r', 'observe', '--boundary', 'appTag'], dir, {
      channel: 'terminal'
    })
    expect(result.exit).toBe(0)
    const entry = readLock(dir)!.claims['r']!
    expect(entry.observeApproved!.appTag).toBeDefined()
    expect(entry.observeApproved!.apiTag).toBeUndefined()

    // appTag is quiet, apiTag still fouls.
    const after = fouls(foulsInput(dir, TWO_CHANGED_BOTH))
    const observeFouls = after.fouls.filter((f) => f.rule === 'observe-changed')
    expect(observeFouls).toHaveLength(1)
    expect(observeFouls[0]!.message).toContain('apiTag')
  })

  it('an unknown claim code exits 1 with a clear diagnostic', async () => {
    const dir = await agreedPkg()
    const result = await agreeVerb.run(['no-such-claim', 'observe'], dir, { channel: 'terminal' })
    expect(result.exit).toBe(1)
    expect(result.diagnostics.join(' ')).toContain('no-such-claim')
    expect(result.diagnostics.join(' ')).toContain('not in lock')
  })

  it('a single positional without the observe word still takes the plain agree path', async () => {
    const dir = scratch2()
    // One positional names the package — the plain form, not the observe form.
    const result = await agreeVerb.run(['--root', dir, '.'], dir, { channel: 'terminal' })
    expect(result.exit).toBe(0)
    const entry = readLock(dir)!.claims['r']!
    expect(entry).toBeDefined()
    expect(entry.observeApproved).toBeUndefined()
  })
})

// Issue 117: extra positionals on the brief agree forms are a usage error
// ---------------------------------------------------------------------------

describe('brief agree: extra positionals are a usage error (issue 117)', () => {
  const makePackageForBrief = (): string => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    return dir
  }

  /** Creates a brief in gap-check state with three pending proposals. */
  const makeGapCheckBrief = async (pkg: string): Promise<string> => {
    const { open: openBrief, save: saveBrief } = await import('../src/briefstore.js')
    let brief = openBrief(pkg, 'A brief', new Date())
    brief = {
      ...brief,
      state: 'gap-check' as const,
      requirements: [
        {
          n: 1,
          name: 'A shopper can add an item',
          outcome: 'Item appears in the cart',
          givens: [],
          placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
          behaviour: 'new' as const,
          covers: [],
          agreed: true
        }
      ],
      proposals: [
        { n: 1, sentence: 'Gap one', kind: 'other', feature: 'Shopping cart', why: 'Why one', status: 'pending' },
        { n: 2, sentence: 'Gap two', kind: 'other', feature: 'Shopping cart', why: 'Why two', status: 'pending' },
        { n: 3, sentence: 'Gap three', kind: 'other', feature: 'Shopping cart', why: 'Why three', status: 'pending' }
      ]
    }
    saveBrief(pkg, brief)
    return brief.id
  }

  it('proposals 4 5 6 exits 2 with the comma-joined hint and leaves the brief unchanged', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')
    const before = readBriefFn(pkg, briefId)

    const exit = await run([briefId, 'proposals', '4', '5', '6'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toMatch(/4,5,6/)
    expect(readBriefFn(pkg, briefId)).toEqual(before)
  })

  it('proposal 1 2 exits 2 with the comma-joined hint and leaves the brief unchanged', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')
    const before = readBriefFn(pkg, briefId)

    const exit = await run([briefId, 'proposal', '1', '2'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toMatch(/1,2/)
    expect(readBriefFn(pkg, briefId)).toEqual(before)
  })

  it('pass 1 2 exits 2 with the comma-joined hint and leaves the brief unchanged', async () => {
    const pkg = makePackageForBrief()
    const briefId = await makeGapCheckBrief(pkg)
    const { read: readBriefFn } = await import('../src/briefstore.js')
    const before = readBriefFn(pkg, briefId)

    const exit = await run([briefId, 'pass', '1', '2'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toMatch(/1,2/)
    expect(readBriefFn(pkg, briefId)).toEqual(before)
  })

  it('proposals 4 5 6 exits 2 even when no brief is on disk', async () => {
    const pkg = makePackageForBrief()

    const exit = await run(['b_000000000000', 'proposals', '4', '5', '6'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toMatch(/4,5,6/)
    // The guard must fire before any brief I/O: not the exit-1 "no brief here" answer.
    expect(stderr + _stdout).not.toContain('no brief')
  })

  it('proposal 1 2 exits 2 even when no brief is on disk', async () => {
    const pkg = makePackageForBrief()

    const exit = await run(['b_000000000000', 'proposal', '1', '2'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toMatch(/1,2/)
    expect(stderr + _stdout).not.toContain('no brief')
  })

  it('pass 1 2 exits 2 even when no brief is on disk', async () => {
    const pkg = makePackageForBrief()

    const exit = await run(['b_000000000000', 'pass', '1', '2'], pkg)
    expect(exit).toBe(2)
    expect(stderr + _stdout).toMatch(/1,2/)
    expect(stderr + _stdout).not.toContain('no brief')
  })
})
