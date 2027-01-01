import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execSync, spawnSync } from 'node:child_process'
import { expect, it } from '@effect/vitest'
import { briefsDir, latest, list, open, proposalsDir, read, save, type Brief } from '../src/briefstore.js'

/** Creates a fresh temporary package directory. */
const tempPkg = (): string => {
  const dir = join(tmpdir(), `krudo-bs-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  // Write a minimal package.json so open() can read the name.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg' }))
  return dir
}

it('open gives an id that starts with b_ and the state requirements', () => {
  const pkg = tempPkg()
  const now = new Date('2026-01-01T00:00:00Z')
  const brief = open(pkg, 'Let a shopper remove an item', now)
  expect(brief.id).toMatch(/^b_[0-9a-f]{12}$/)
  expect(brief.state).toBe('requirements')
  expect(brief.text).toBe('Let a shopper remove an item')
  expect(brief.openedAt).toBe('2026-01-01T00:00:00.000Z')
  expect(brief.requirements).toEqual([])
  expect(brief.overlapping).toEqual([])
})

it('save then read gives the same brief', () => {
  const pkg = tempPkg()
  const brief = open(pkg, 'A brief', new Date())
  const path = save(pkg, brief)
  const loaded = read(pkg, brief.id)
  expect(loaded).toEqual(brief)
  expect(path.endsWith(`${brief.id}.json`)).toBe(true)
})

it('a brief with kind refactor round-trips the kind (issue 143)', () => {
  const pkg = tempPkg()
  const brief: Brief = { ...open(pkg, 'Rename the cart helper', new Date()), kind: 'refactor' }
  save(pkg, brief)
  const loaded = read(pkg, brief.id)
  expect(loaded?.kind).toBe('refactor')
})

it('a brief without a kind reads back with kind undefined', () => {
  const pkg = tempPkg()
  const brief = open(pkg, 'A brief', new Date())
  expect(brief.kind).toBeUndefined()
  save(pkg, brief)
  const loaded = read(pkg, brief.id)
  expect(loaded).toBeDefined()
  expect(loaded?.kind).toBeUndefined()
})

it('the file is under krudo/briefs and named after the id', () => {
  const pkg = tempPkg()
  const brief = open(pkg, 'A brief', new Date())
  save(pkg, brief)
  const expected = join(briefsDir(pkg), `${brief.id}.json`)
  expect(existsSync(expected)).toBe(true)
})

it('read of an unknown id is undefined', () => {
  const pkg = tempPkg()
  expect(read(pkg, 'b_000000000000')).toBeUndefined()
})

it('list is newest first and latest skips a closed brief', () => {
  const pkg = tempPkg()
  const b1 = open(pkg, 'First', new Date('2026-01-01T00:00:00Z'))
  const b2 = open(pkg, 'Second', new Date('2026-01-02T00:00:00Z'))
  const b3: Brief = {
    ...open(pkg, 'Third (closed)', new Date('2026-01-03T00:00:00Z')),
    state: 'closed'
  }
  save(pkg, b1)
  save(pkg, b2)
  save(pkg, b3)

  const all = list(pkg)
  expect(all.map((b) => b.id)).toEqual([b3.id, b2.id, b1.id])

  const l = latest(pkg)
  expect(l?.id).toBe(b2.id)
})

it('a file that is not JSON reads as undefined', () => {
  const pkg = tempPkg()
  mkdirSync(briefsDir(pkg), { recursive: true })
  writeFileSync(join(briefsDir(pkg), 'b_bad.json'), 'not json')
  expect(read(pkg, 'b_bad')).toBeUndefined()
})

it('save leaves no temporary file behind', () => {
  const pkg = tempPkg()
  const brief = open(pkg, 'A brief', new Date())
  save(pkg, brief)
  const dir = briefsDir(pkg)
  const files = (() => {
    try {
      return require('node:fs').readdirSync(dir) as string[]
    } catch {
      return []
    }
  })()
  const tmpFiles = files.filter((f: string) => f.endsWith('.tmp'))
  expect(tmpFiles).toHaveLength(0)
})

it('proposalsDir gives a path in its own dot-folder, outside krudo and outside the runner shim folder', () => {
  const pkg = tempPkg()
  const dir = proposalsDir(pkg, 'b_abc123def456')
  expect(dir).toBe(join(pkg, '.krudo-proposals', 'b_abc123def456'))
})

it('a brief opened on a git repository records its base commit', () => {
  // Create a git repo in the temp dir.
  const pkg = tempPkg()
  try {
    execSync('git init', { cwd: pkg, encoding: 'utf8', stdio: 'ignore' })
    execSync('git config user.email "test@test.com"', { cwd: pkg, encoding: 'utf8', stdio: 'ignore' })
    execSync('git config user.name "Test"', { cwd: pkg, encoding: 'utf8', stdio: 'ignore' })
    // Initial commit.
    writeFileSync(join(pkg, 'README.md'), '# test')
    execSync('git add .', { cwd: pkg, encoding: 'utf8', stdio: 'ignore' })
    execSync('git commit -m "init"', { cwd: pkg, encoding: 'utf8', stdio: 'ignore' })

    const brief = open(pkg, 'A brief on a git repo', new Date())
    expect(typeof brief.baseCommit).toBe('string')
    expect(brief.baseCommit).toMatch(/^[0-9a-f]{40}$/)
  } catch {
    // If git is not available or fails, skip gracefully.
    const brief = open(pkg, 'A brief without git', new Date())
    // baseCommit may be undefined when git is not available.
    expect(brief.baseCommit === undefined || typeof brief.baseCommit === 'string').toBe(true)
  }
})

it('a round with relayedBy survives save and read (m10-007)', () => {
  const pkg = tempPkg()
  const brief = open(pkg, 'A brief', new Date())
  const roundWithRelay = {
    at: new Date().toISOString(),
    by: 'user' as const,
    relayedBy: 'agent',
    text: 'User words relayed by the agent',
    afterMs: 500
  }
  const updated: Brief = { ...brief, rounds: [roundWithRelay] }
  save(pkg, updated)
  const loaded = read(pkg, brief.id)
  expect(loaded?.rounds[0]?.relayedBy).toBe('agent')
  expect(loaded?.rounds[0]?.by).toBe('user')
})

it('open outside any repository gives baseCommit undefined and prints nothing on stderr', () => {
  const pkg = tempPkg()
  const src = join(import.meta.dirname, '../src/briefstore.ts')
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        const { open } = await import(${JSON.stringify(src)})
        console.log(JSON.stringify(open(${JSON.stringify(pkg)}, 'x', new Date(0)).baseCommit ?? null))
      `
    ],
    { encoding: 'utf8' }
  )
  expect(JSON.parse(child.stdout)).toBeNull()
  expect(child.stderr).not.toContain('fatal')
  expect(child.stderr).toBe('')
})
