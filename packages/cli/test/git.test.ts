import { execSync } from 'node:child_process'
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
