import { execSync, spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe } from 'vitest'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { gitTopLevel } from '../src/git.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-git-')))
  dirs.push(dir)
  return dir
}

describe('gitTopLevel', () => {
  it.effect('a git repository returns its own top level', () =>
    Effect.gen(function* () {
      const dir = scratch()
      execSync('git init', { cwd: dir, stdio: 'ignore' })
      const top = yield* Effect.sync(() => gitTopLevel(dir))
      expect(top).toBe(dir)
    })
  )

  it.effect('a directory outside any repository returns undefined', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const top = yield* Effect.sync(() => gitTopLevel(dir))
      expect(top).toBeUndefined()
    })
  )

  it.effect('a directory that does not exist returns undefined', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const top = yield* Effect.sync(() => gitTopLevel(join(dir, 'never-created')))
      expect(top).toBeUndefined()
    })
  )
})

describe('gitTopLevel stderr suppression (real child process)', () => {
  it('a directory outside any repository returns undefined and prints nothing on stderr', () => {
    const dir = scratch()
    const src = join(import.meta.dirname, '../src/git.ts')
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const { gitTopLevel } = await import(${JSON.stringify(src)})
          console.log(JSON.stringify(gitTopLevel(${JSON.stringify(dir)}) ?? null))
        `
      ],
      { encoding: 'utf8' }
    )
    expect(JSON.parse(child.stdout)).toBeNull()
    expect(child.stderr).not.toContain('fatal')
    expect(child.stderr).toBe('')
  })
})
