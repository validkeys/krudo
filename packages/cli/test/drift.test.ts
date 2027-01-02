import { afterEach, describe, expect, it } from 'vitest'
import { execSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drift, BASE_COMMIT, gitChanged, type DriftInput } from '../src/drift.js'
import { REVISION_PATTERN } from '../src/gitrev.js'
import type { Brief } from '../src/briefstore.js'
import { byHost, formatReportCard, reportCard } from '../src/reportcard.js'

describe('the standalone revision copy in drift (issue 17)', () => {
  it('BASE_COMMIT stays in step with REVISION_PATTERN in gitrev, the one pattern the CLI shares', () => {
    expect(BASE_COMMIT.source).toBe(REVISION_PATTERN.source)
  })
})

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-drift-')))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A minimal Brief stub for drift tests. */
const makeBrief = (overrides: Partial<Brief> = {}): Brief => ({
  id: 'b_abc123def456',
  package: '@test/pkg',
  openedAt: '2026-12-11T00:00:00Z',
  state: 'frozen',
  text: 'Let a shopper manage their cart',
  rounds: [],
  questions: [],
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
  ],
  overlapping: [],
  proposals: [],
  changeRequests: [],
  applied: ['krudo/CART-R.add-item.ts'],
  ruleOverrides: [],
  baseCommit: 'abc123',
  ...overrides
})

/** A minimal DriftInput. */
const makeInput = (overrides: Partial<DriftInput> = {}): DriftInput => ({
  changedFiles: [],
  packageDir: '/test/pkg',
  claimFiles: ['krudo/CART-R.add-item.ts'],
  lockedFiles: [],
  agreedClaims: [
    {
      name: 'A shopper can add an item',
      status: 'passed'
    }
  ],
  brief: makeBrief(),
  ...overrides
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('drift', () => {
  it('a changed claim file outside the brief gives one outside fact naming it', () => {
    const input = makeInput({
      changedFiles: ['krudo/CART-R.other-claim.ts'],
      claimFiles: ['krudo/CART-R.add-item.ts', 'krudo/CART-R.other-claim.ts']
    })
    const facts = drift(input)
    const outside = facts.filter((f) => f.kind === 'outside')
    expect(outside).toHaveLength(1)
    expect(outside[0]!.sentence).toContain('CART-R.other-claim.ts')
  })

  it('an agreed claim with status failed gives one against fact', () => {
    const input = makeInput({
      agreedClaims: [{ name: 'A shopper can add an item', status: 'failed' }]
    })
    const facts = drift(input)
    const against = facts.filter((f) => f.kind === 'against')
    expect(against).toHaveLength(1)
    expect(against[0]!.sentence).toContain('A shopper can add an item')
  })

  it('a claim the brief placed, never run, gives one untouched fact, and an agreed requirement with no claim yet gives none', () => {
    const input = makeInput({
      agreedClaims: [{ name: 'A shopper can add an item', status: 'never-run' }]
    })
    const facts = drift(input)
    const untouched = facts.filter((f) => f.kind === 'untouched')
    expect(untouched).toHaveLength(1)
    expect(untouched[0]!.sentence).toContain('A shopper can add an item')
  })

  it('with nothing wrong there are no facts of kinds outside/against/untouched, but changed files are listed', () => {
    const input = makeInput({
      changedFiles: ['src/app.ts']
    })
    const facts = drift(input)
    expect(facts.filter((f) => f.kind === 'outside')).toHaveLength(0)
    expect(facts.filter((f) => f.kind === 'against')).toHaveLength(0)
    expect(facts.filter((f) => f.kind === 'untouched')).toHaveLength(0)
    // The changed fact lists the file.
    const changed = facts.filter((f) => f.kind === 'changed')
    expect(changed).toHaveLength(1)
  })

  it('each fact has an id of the form d1, d2, ...', () => {
    const input = makeInput({
      changedFiles: ['src/app.ts', 'krudo/CART-R.other-claim.ts'],
      claimFiles: ['krudo/CART-R.add-item.ts', 'krudo/CART-R.other-claim.ts'],
      agreedClaims: [{ name: 'A shopper can add an item', status: 'failed' }]
    })
    const facts = drift(input)
    expect(facts.length).toBeGreaterThan(1)
    for (let i = 0; i < facts.length; i++) {
      expect(facts[i]!.id).toBe(`d${i + 1}`)
    }
  })

  it('a file under src is in the changed list, gives one changed fact, and no other kind', () => {
    const input = makeInput({
      changedFiles: ['src/checkout.ts']
    })
    const facts = drift(input)
    expect(facts.filter((f) => f.kind === 'outside')).toHaveLength(0)
    expect(facts.filter((f) => f.kind === 'against')).toHaveLength(0)
    expect(facts.filter((f) => f.kind === 'untouched')).toHaveLength(0)
    const changed = facts.filter((f) => f.kind === 'changed')
    expect(changed).toHaveLength(1)
    expect(changed[0]!.sentence).toContain('src/checkout.ts')
  })

  it('a changed claim file whose agreement is recorded in the lock gives no outside fact', () => {
    const input = makeInput({
      changedFiles: ['krudo/CART-R.other-claim.ts'],
      claimFiles: ['krudo/CART-R.add-item.ts', 'krudo/CART-R.other-claim.ts'],
      lockedFiles: ['krudo/CART-R.other-claim.ts']
    })
    const facts = drift(input)
    expect(facts.filter((f) => f.kind === 'outside')).toHaveLength(0)
  })

  it('a changed claim file in neither the lock nor the brief still gives one outside fact with the same sentence', () => {
    const input = makeInput({
      changedFiles: ['krudo/CART-R.other-claim.ts'],
      claimFiles: ['krudo/CART-R.add-item.ts', 'krudo/CART-R.other-claim.ts'],
      lockedFiles: []
    })
    const facts = drift(input)
    const outside = facts.filter((f) => f.kind === 'outside')
    expect(outside).toHaveLength(1)
    expect(outside[0]!.sentence).toBe(
      'krudo/CART-R.other-claim.ts: this claim file was changed or added but is not part of this brief'
    )
  })

  it('a placed claim file that is not agreed yet gives exactly one placed fact naming the agreement verb', () => {
    const facts = drift(makeInput())
    const placed = facts.filter((f) => f.kind === 'placed')
    expect(placed).toHaveLength(1)
    expect(placed[0]!.sentence).toBe(
      'krudo/CART-R.add-item.ts: this claim file was placed by this brief but is not agreed yet — run `krudo brief agree b_abc123def456`'
    )
  })

  it('a placed claim file that the lock agrees gives no fact at all', () => {
    const input = makeInput({
      lockedFiles: ['krudo/CART-R.add-item.ts']
    })
    const facts = drift(input)
    expect(facts).toHaveLength(0)
  })

  it('a placed file that is gone or is no longer a claim file gives one placed fact naming generate, archive or delete', () => {
    const input = makeInput({
      claimFiles: []
    })
    const facts = drift(input)
    const placed = facts.filter((f) => f.kind === 'placed')
    expect(placed).toHaveLength(1)
    expect(placed[0]!.sentence).toBe(
      'krudo/CART-R.add-item.ts: this file was placed by this brief but is gone or is no longer a claim file — re-run `krudo brief generate b_abc123def456` to re-place it, or `krudo brief b_abc123def456 archive` / `krudo brief b_abc123def456 delete` to abandon it'
    )
  })

  it('a brief that placed nothing gives no placed facts', () => {
    const input = makeInput({ brief: makeBrief({ applied: [] }) })
    const facts = drift(input)
    expect(facts.filter((f) => f.kind === 'placed')).toHaveLength(0)
  })

  it('the changed fact names the locked overlap, none when the lock is empty', () => {
    const input = makeInput({
      changedFiles: ['src/app.ts']
    })
    const facts = drift(input)
    const changed = facts.filter((f) => f.kind === 'changed')
    expect(changed).toHaveLength(1)
    expect(changed[0]!.sentence).toBe(
      '1 file changed since this brief opened: src/app.ts; of these, 0 are claim files whose agreement is recorded in the lock.'
    )
  })

  it('the changed fact counts exactly the changed files the lock agrees, singular', () => {
    const input = makeInput({
      changedFiles: ['krudo/CART-R.add-item.ts', 'src/app.ts'],
      lockedFiles: ['krudo/CART-R.add-item.ts']
    })
    const facts = drift(input)
    const changed = facts.filter((f) => f.kind === 'changed')
    expect(changed[0]!.sentence).toBe(
      '2 files changed since this brief opened: krudo/CART-R.add-item.ts, src/app.ts; of these, 1 is a claim file whose agreement is recorded in the lock.'
    )
  })

  it('the changed fact still lists the first five files and counts the rest', () => {
    const input = makeInput({
      changedFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts']
    })
    const facts = drift(input)
    const changed = facts.filter((f) => f.kind === 'changed')
    expect(changed[0]!.sentence).toBe(
      '6 files changed since this brief opened: a.ts, b.ts, c.ts, d.ts, e.ts and 1 more; of these, 0 are claim files whose agreement is recorded in the lock.'
    )
  })

  it('facts keep the declaration order outside, placed, against, untouched, changed with ids d1..dn', () => {
    const input = makeInput({
      changedFiles: ['krudo/CART-R.other-claim.ts'],
      claimFiles: ['krudo/CART-R.add-item.ts', 'krudo/CART-R.other-claim.ts'],
      lockedFiles: [],
      agreedClaims: [
        { name: 'A shopper can add an item', status: 'failed' },
        { name: 'A shopper can remove an item', status: 'never-run' }
      ]
    })
    const facts = drift(input)
    expect(facts.map((f) => f.kind)).toEqual(['outside', 'placed', 'against', 'untouched', 'changed'])
    for (let i = 0; i < facts.length; i++) {
      expect(facts[i]!.id).toBe(`d${i + 1}`)
    }
  })
})

describe('gitChanged stderr suppression (real child process)', () => {
  const sha = '1234567890abcdef1234567890abcdef12345678'

  it('a bogus base commit inside a real repository returns [] and prints nothing on stderr', () => {
    const root = scratch()
    execSync('git init', { cwd: root, stdio: 'ignore' })
    execSync('git config user.email "test@test.com"', { cwd: root, stdio: 'ignore' })
    execSync('git config user.name "Test"', { cwd: root, stdio: 'ignore' })
    writeFileSync(join(root, 'README.md'), '# test')
    execSync('git add .', { cwd: root, stdio: 'ignore' })
    execSync('git commit -m "init"', { cwd: root, stdio: 'ignore' })

    const src = join(import.meta.dirname, '../src/drift.ts')
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const { gitChanged } = await import(${JSON.stringify(src)})
          console.log(JSON.stringify(gitChanged(${JSON.stringify(root)}, ${JSON.stringify(sha)})))
        `
      ],
      { encoding: 'utf8' }
    )
    expect(JSON.parse(child.stdout)).toEqual([])
    expect(child.stderr).not.toContain('fatal')
    expect(child.stderr).toBe('')
  })

  it('a directory outside any repository returns [] and prints nothing on stderr', () => {
    const root = scratch()
    const src = join(import.meta.dirname, '../src/drift.ts')
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const { gitChanged } = await import(${JSON.stringify(src)})
          console.log(JSON.stringify(gitChanged(${JSON.stringify(root)}, ${JSON.stringify(sha)})))
        `
      ],
      { encoding: 'utf8' }
    )
    expect(JSON.parse(child.stdout)).toEqual([])
    expect(child.stderr).not.toContain('fatal')
    expect(child.stderr).toBe('')
  })
})

describe('gitChanged takes the base commit as data, never as a shell command', () => {
  it('shell characters in a base commit run nothing: git refuses the revision and nothing is listed', () => {
    const root = scratch()
    execSync('git init -q -b main', { cwd: root })
    writeFileSync(join(root, 'a.ts'), 'export const a = 1\n')
    execSync('git add -A', { cwd: root })
    execSync('git -c user.name=Kay -c user.email=kay@x commit -q -m init', { cwd: root })
    writeFileSync(join(root, 'b.ts'), 'export const b = 2\n')
    // A base commit is read from a brief's file. Through a shell, this would list the diff and then print a word as if it were a file.
    expect(gitChanged(root, 'HEAD; echo injected')).toEqual([])
    expect(gitChanged(root, 'HEAD')).toEqual(['b.ts'])
    // One argument, but still one git would read as an option: a base commit is a sha, and anything not shaped like a git revision is nothing to diff.
    const victim = join(root, 'victim.txt')
    writeFileSync(victim, 'keep me\n')
    expect(gitChanged(root, `--output=${victim}`)).toEqual([])
    expect(readFileSync(victim, 'utf8')).toBe('keep me\n')
  })
})

// ---------------------------------------------------------------------------
// m3-001: a refactor brief has no requirements — the pure helpers that take a
// Brief (drift here, and the report card that brief review computes) must
// tolerate requirements: [] without crashing or inventing findings.
// ---------------------------------------------------------------------------

describe('a refactor brief with requirements [] (issue 143)', () => {
  const refactorBrief = makeBrief({
    kind: 'refactor',
    requirements: [],
    applied: [],
    runs: [{ at: '2026-12-16T12:00:00.000Z', showed: 'passed' }]
  })

  it('drift tolerates it: no facts of kinds outside, against or untouched', () => {
    const facts = drift(makeInput({ brief: refactorBrief, agreedClaims: [] }))
    expect(facts.filter((f) => f.kind === 'outside')).toHaveLength(0)
    expect(facts.filter((f) => f.kind === 'against')).toHaveLength(0)
    expect(facts.filter((f) => f.kind === 'untouched')).toHaveLength(0)
  })

  it('the report card of brief review tolerates it: no questions, the run on record read, no approvals', () => {
    const card = reportCard(refactorBrief, [])
    expect(card.brief).toBe(refactorBrief.id)
    expect(card.questions).toEqual({ asked: 0, rounds: 0, signalled: 0 })
    // The green gate's run is on the brief, so the first run showed passed.
    expect(card.claimsBeforeCode).toBe(false)
    expect(card.approvals.total).toBe(0)
    expect(formatReportCard({ ...card, agentHost: 'unknown' })).toContain(refactorBrief.id)
  })

  it('byHost sums the cards of refactor briefs without crashing', () => {
    const rows = byHost([reportCard(refactorBrief, [])])
    expect(rows).toEqual([{ host: 'unknown', briefs: 1, fouls: 0, signalledRounds: 0, signalledApprovals: 0 }])
  })
})
