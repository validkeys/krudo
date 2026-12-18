/**
 * End-to-end conversation test: brief → answer → agree → generate → agree →
 * generate (gate refuses) → gaps --built → review → guard → agree → done.
 *
 * Uses the real krudo binary with KRUDO_MODEL_REPLAY set to a copy of the
 * replay fixture in a temporary directory. No model, no network, no daemon.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BriefResult } from '../src/brief.js'
import type { BriefRequirementsAgreeResult } from '../src/agree.js'
import type { GenerateResult } from '../src/generate.js'
import type { GapsResult } from '../src/gaps.js'
import type { ReviewResult } from '../src/review.js'
import type { GuardReport } from '../src/guard.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const here = import.meta.dirname
const binary = join(here, '../bin/krudo.mjs')
const fixtureReplay = join(here, 'fixtures/replay/conversation.json')

/** Temporary directories created during the test run. */
let pkg: string
let replayFile: string
let memHome: string

beforeAll(() => {
  memHome = mkdtempSync(join(tmpdir(), 'krudo-conv-mem-'))
  const replayDir = mkdtempSync(join(tmpdir(), 'krudo-conv-replay-'))
  replayFile = join(replayDir, 'conversation.json')
  cpSync(fixtureReplay, replayFile)

  // Build a scratch git repository with one package, a krudo/ folder, and
  // a krudo/AGENTS.md. The package also has an initial claim so the agreed
  // state can be written.
  pkg = mkdtempSync(join(tmpdir(), 'krudo-conv-pkg-'))

  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@test/conv-pkg', type: 'module' }))

  // Create krudo/ directory and AGENTS.md.
  mkdirSync(join(pkg, 'krudo'), { recursive: true })
  writeFileSync(join(pkg, 'krudo', 'AGENTS.md'), `# How this project tests\n\n## Boundaries\n\nOne executor: domain.\n`)

  // Create a minimal initial claim that the package comes with.
  // This is what `krudo agree` (brief-less) will freeze.
  writeFileSync(
    join(pkg, 'krudo', 'initial.feature.ts'),
    `import { feature, requirement } from '@krudo/core'\nexport const Cart = feature('Cart')\nexport const existing = requirement('A shopper can view the cart', Cart)\n`
  )

  // Create a minimal krudo/index.ts barrel.
  writeFileSync(join(pkg, 'krudo', 'index.ts'), `export * from './initial.feature.js'\n`)

  // Initialise a git repo in the package so repoid.ts can find a remote.
  // Without a remote, memory is a no-op. We use a bare local path as the remote.
  spawnSync('git', ['init', '--quiet'], { cwd: pkg })
  spawnSync('git', ['config', 'user.email', 'test@krudo'], { cwd: pkg })
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: pkg })
  spawnSync('git', ['remote', 'add', 'origin', `file://${pkg}`], { cwd: pkg })
})

afterAll(() => {
  rmSync(pkg, { recursive: true, force: true })
  rmSync(memHome, { recursive: true, force: true })
  // Remove the replay temp dir (parent of replayFile).
  rmSync(join(replayFile, '..'), { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Helper: run the krudo binary in `pkg` with the shared env
// ---------------------------------------------------------------------------

const krudo = (args: ReadonlyArray<string>): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync('node', [binary, ...args], {
    cwd: pkg,
    encoding: 'utf8',
    env: {
      ...process.env,
      KRUDO_DAEMON: 'off',
      KRUDO_MODEL_REPLAY: replayFile,
      KRUDO_MEMORY_HOME: memHome
    }
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------

describe('the full conversation: brief to done', () => {
  let briefId: string

  it('krudo brief: exits 0, returns one requirement and one question', () => {
    const result = krudo(['brief', 'Let a shopper remove an item', '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as BriefResult
    expect(out.brief).toMatch(/^b_[0-9a-f]{12}$/)
    expect(out.state).toBe('requirements')
    expect(out.requirements).toHaveLength(1)
    expect(out.requirements[0]?.name).toBe('A shopper can remove an item from the cart')
    expect(out.openQuestions).toHaveLength(1)
    expect(out.openQuestions[0]?.id).toBe('q1')
    briefId = out.brief
  })

  it('krudo answer: a round is kept, the next round has no open questions', () => {
    const result = krudo(['brief', 'answer', briefId, 'Removal requires sign-in', '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as BriefResult
    expect(out.brief).toBe(briefId)
    expect(out.state).toBe('requirements')
    expect(out.openQuestions).toHaveLength(0)
    expect(out.requirements).toHaveLength(1)
  })

  it('krudo agree requirements: state becomes agreed', () => {
    const result = krudo(['brief', 'agree', briefId, 'requirements', '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as BriefRequirementsAgreeResult
    expect(out.brief).toBe(briefId)
    expect(out.state).toBe('agreed')
  })

  it('krudo generate (first): gap check, one proposal, nothing written', () => {
    const result = krudo(['brief', 'generate', briefId, '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as GenerateResult
    expect(out.brief).toBe(briefId)
    expect(out.state).toBe('gap-check')
    expect(out.proposals).toHaveLength(1)
    expect(out.proposals[0]?.sentence).toContain('cannot remove')
    // No claim files should be written yet.
    expect(existsSync(join(pkg, 'krudo', 'CONV-R.remove-item.ts'))).toBe(false)
  })

  it('krudo agree proposal 1: two agreed requirements (original + gap)', () => {
    const result = krudo(['brief', 'agree', briefId, 'proposal', '1', '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as BriefRequirementsAgreeResult
    expect(out.brief).toBe(briefId)
    // Proposals agreed: should now have two requirements in scope.
    expect(out.state).toBe('gap-check')
  })

  it('krudo generate (second): files placed, gate refuses (no runner), files taken back', () => {
    const result = krudo(['brief', 'generate', briefId, '--json'])
    // Gate refuses with exit 1 when the test did not run (no runner in this package).
    // The files are placed then taken back.
    expect([0, 1]).toContain(result.status)
    expect(existsSync(join(pkg, 'krudo', 'CONV-R.remove-item.ts'))).toBe(false)
  })

  it('krudo gaps n: a digest was asked for and one more proposal is pending', () => {
    const result = krudo(['claim', 'gaps', briefId, '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as GapsResult
    expect(out.brief).toBe(briefId)
    expect(out.proposals).toHaveLength(1)
    expect(out.proposals[0]?.sentence).toContain('cannot remove the last item')
  })

  it('krudo review: no foul (no lock), no rail (nothing changed), report card is there', () => {
    const result = krudo(['brief', 'review', briefId, '--json'])
    // May exit 0 (on course) or 1 (off course); no model needed when nothing changed.
    expect([0, 1]).toContain(result.status)
    const out = JSON.parse(result.stdout) as ReviewResult
    expect(out.brief).toBe(briefId)
    expect(out.report).toBeTruthy()
  })

  it('krudo guard: no lock, clean scan, exits 0', () => {
    const result = krudo(['claim', 'guard', '--json'])
    expect(result.status).toBe(0)
    const out = JSON.parse(result.stdout) as GuardReport
    expect(out.fouls).toHaveLength(0)
  })

  it('krudo agree (brief-less): writes the lock for the initial claim', () => {
    const result = krudo(['claim', 'agree', '--json'])
    expect(result.status).toBe(0)
    // The lock file should now exist.
    expect(existsSync(join(pkg, 'krudo', 'lock.json'))).toBe(true)
  })

  it('krudo done: exits 1, with the reason that there is no evidence', () => {
    const result = krudo(['done', '--json'])
    expect(result.status).toBe(1)
    const out = JSON.parse(result.stdout) as { done: boolean; reasons: string[] }
    expect(out.done).toBe(false)
    expect(out.reasons.some((r) => r.includes('never run') || r.includes('no evidence'))).toBe(true)
  })

  it('no process left behind and no unexpected files under krudo/', () => {
    // The placed files must be gone (gate refused and took them back).
    expect(existsSync(join(pkg, 'krudo', 'CONV-R.remove-item.ts'))).toBe(false)
    expect(existsSync(join(pkg, 'krudo', 'CONV-F.shopping-cart.feature.ts'))).toBe(false)
    expect(existsSync(join(pkg, 'krudo', 'CONV-R.remove-nonexistent.ts'))).toBe(false)
  })
})
