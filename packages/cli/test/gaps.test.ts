import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeGaps, type GapsResult } from '../src/gaps.js'
import { open as openBrief, save as saveBrief } from '../src/briefstore.js'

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-gaps-')))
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
    /* ok */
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
  writeFileSync(join(dir, 'krudo', 'index.ts'), 'export {}\n')
  return dir
}

const makeAgreedBrief = (pkg: string) => {
  let brief = openBrief(pkg, 'Let a shopper manage their cart', new Date())
  brief = {
    ...brief,
    state: 'agreed',
    requirements: [
      {
        n: 1,
        name: 'A shopper can add an item',
        outcome: 'x',
        givens: [],
        placement: { feature: 'Shopping cart', existing: false, reason: 'r' },
        behaviour: 'new' as const,
        covers: [],
        agreed: true
      }
    ]
  }
  saveBrief(pkg, brief)
  return brief
}

/** A Critic output with one gap. */
const criticWithOneGap = {
  missingClaims: [
    {
      sentence: 'A shopper cannot add more items than the stock allows',
      kind: 'limit-reached',
      feature: 'Shopping cart',
      why: 'Stock limit is a business rule'
    }
  ],
  unitTestsInDisguise: [],
  stubbedBoundaries: []
}

/** A Critic output with one gap and one disguised unit test. */
const criticWithUnitTest = {
  missingClaims: [
    {
      sentence: 'A new missing scenario',
      kind: 'other',
      feature: 'Shopping cart',
      why: 'Missing'
    }
  ],
  unitTestsInDisguise: [
    {
      requirementNumber: 1,
      why: 'This requirement tests internal logic, not a business outcome'
    }
  ],
  stubbedBoundaries: []
}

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

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  capture()
  const gaps = makeGaps({})
  return gaps.cmd.main([...args], cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo gaps', () => {
  it('with a replayed Critic answer of one gap, --json gives one pending proposal numbered after the ones the brief already has', async () => {
    const pkg = makePackage()
    const brief = makeAgreedBrief(pkg)
    writeReplay(pkg, [criticWithOneGap])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GapsResult
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0]!.sentence).toContain('stock allows')
    expect(result.proposals[0]!.n).toBe(1)
    expect(result.proposals[0]!.status).toBe('pending')
  })

  it('a disguised unit test in the answer is in notes', async () => {
    const pkg = makePackage()
    const brief = makeAgreedBrief(pkg)
    writeReplay(pkg, [criticWithUnitTest])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GapsResult
    expect(result.notes.length).toBeGreaterThan(0)
    expect(result.notes.join(' ')).toContain('1')
  })

  it('a proposal that is already pending is not added twice', async () => {
    const pkg = makePackage()
    let brief = makeAgreedBrief(pkg)

    // Add an existing pending proposal.
    brief = {
      ...brief,
      proposals: [
        {
          n: 1,
          sentence: 'A shopper cannot add more items than the stock allows',
          kind: 'limit-reached',
          feature: 'Shopping cart',
          why: 'Stock limit',
          status: 'pending'
        }
      ]
    }
    saveBrief(pkg, brief)
    writeReplay(pkg, [criticWithOneGap])

    const exit = await run([brief.id, '--json'], pkg)
    expect(exit).toBe(0)

    const result = JSON.parse(stdout) as GapsResult
    // No new proposals were added (the one already exists and is pending).
    expect(result.proposals).toHaveLength(0)
  })

  it('with no brief the exit is 1 and the message names krudo brief once', async () => {
    const pkg = makePackage()
    writeReplay(pkg, [criticWithOneGap])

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

  it('no claim file changes', async () => {
    const pkg = makePackage()
    const brief = makeAgreedBrief(pkg)
    writeReplay(pkg, [criticWithOneGap])

    // Record krudo/ files before.
    const krudoDir = join(pkg, 'krudo')
    const before = existsSync(krudoDir) ? new Set(readdirSync(krudoDir)) : new Set<string>()

    await run([brief.id, '--json'], pkg)

    // The only new files in krudo/ should be the brief file (not a claim file).
    const after = new Set(readdirSync(krudoDir))
    const newFiles = [...after].filter((f) => !before.has(f))
    // No .ts files were created (only briefs/*.json).
    const newTsFiles = newFiles.filter((f) => f.endsWith('.ts'))
    expect(newTsFiles).toHaveLength(0)
  })
})
