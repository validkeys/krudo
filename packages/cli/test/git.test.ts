import { execSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe } from 'vitest'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { gitTopLevel } from '../src/git.js'
import { REVISION_PATTERN, throwIfNotRevision } from '../src/gitrev.js'
import { UsageError } from '../src/command.js'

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

  it.effect('a directory that does not exist cannot be asked: git never runs', () =>
    Effect.gen(function* () {
      const dir = scratch()
      const asked = yield* Effect.flip(
        Effect.try({
          try: () => gitTopLevel(join(dir, 'never-created')),
          catch: (error) => (error instanceof Error ? error : new Error(String(error)))
        })
      )
      expect(asked.message).toContain('git could not be asked')
    })
  )

  it.effect('git that says there is no repository answers undefined; git that refuses otherwise cannot be asked', () =>
    Effect.gen(function* () {
      const bin = scratch()
      const git = join(bin, 'git')
      writeFileSync(
        git,
        '#!/bin/sh\necho "fatal: not a git repository (or any of the parent directories): .git" >&2\nexit 128\n'
      )
      chmodSync(git, 0o755)
      const onPath = process.env.PATH
      process.env.PATH = `${bin}:${onPath ?? ''}`
      try {
        // Git ran and answered: the absence of a repository.
        const top = yield* Effect.sync(() => gitTopLevel(scratch()))
        expect(top).toBeUndefined()
        // Git ran and refused for a reason that is not the absence of a repository.
        writeFileSync(git, '#!/bin/sh\necho "fatal: unsafe repository (//x) is owned by someone else" >&2\nexit 128\n')
        const refused = yield* Effect.flip(
          Effect.try({
            try: () => gitTopLevel(scratch()),
            catch: (error) => (error instanceof Error ? error : new Error(String(error)))
          })
        )
        expect(refused.message).toContain('git could not be asked')
        // And a git that only claims the refusal without git's own status is not an answer either.
        writeFileSync(
          git,
          '#!/bin/sh\necho "fatal: not a git repository (or any of the parent directories): .git" >&2\nexit 1\n'
        )
        const faked = yield* Effect.flip(
          Effect.try({
            try: () => gitTopLevel(scratch()),
            catch: (error) => (error instanceof Error ? error : new Error(String(error)))
          })
        )
        expect(faked.message).toContain('git could not be asked')
      } finally {
        process.env.PATH = onPath
      }
    })
  )

  it.effect('git is asked in English, whatever the machine prefers', () =>
    Effect.gen(function* () {
      const bin = scratch()
      const git = join(bin, 'git')
      // The stand-in writes the locale it was handed, then refuses as git refuses.
      const received = join(bin, 'received')
      writeFileSync(
        git,
        `#!/bin/sh\nprintf "%s" "$LC_ALL" > '${received}'\necho "fatal: not a git repository" >&2\nexit 128\n`
      )
      chmodSync(git, 0o755)
      const onPath = process.env.PATH
      const locale = process.env.LC_ALL
      process.env.PATH = `${bin}:${onPath ?? ''}`
      process.env.LC_ALL = 'fr_FR.UTF-8'
      try {
        const top = yield* Effect.sync(() => gitTopLevel(scratch()))
        expect(top).toBeUndefined()
        expect(readFileSync(received, 'utf8')).toBe('C')
      } finally {
        process.env.PATH = onPath
        if (locale === undefined) delete process.env.LC_ALL
        else process.env.LC_ALL = locale
      }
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

describe('REVISION_PATTERN', () => {
  it.effect('accepts what git names a revision by', () =>
    Effect.gen(function* () {
      // `main..head` passes too: the class cannot tell one dot (v1.0.0) from two,
      // and the guard is syntactic only — git refuses `..` in a refname, so a
      // range spelled into --baseline comes back from git as unknown revision.
      for (const revision of [
        'HEAD',
        'HEAD~1',
        'HEAD^',
        'HEAD~~',
        'HEAD@{1}',
        'origin/main',
        'main',
        'main..head',
        'abc123',
        'feat/x',
        'v1.0.0'
      ]) {
        yield* Effect.sync(() => expect(REVISION_PATTERN.test(revision), revision).toBe(true))
      }
    })
  )

  it.effect('refuses what no revision is named by', () =>
    Effect.gen(function* () {
      for (const revision of ['main; rm -rf /', '', '~1', '-main', 'main extra']) {
        yield* Effect.sync(() => expect(REVISION_PATTERN.test(revision), JSON.stringify(revision)).toBe(false))
      }
    })
  )
})

describe('throwIfNotRevision', () => {
  it.effect('a revision the pattern accepts returns undefined', () =>
    Effect.gen(function* () {
      const returned = yield* Effect.sync(() => throwIfNotRevision('HEAD~1'))
      expect(returned).toBeUndefined()
    })
  )

  it.effect('a revision the pattern refuses throws the one shared UsageError', () =>
    Effect.gen(function* () {
      const thrown = yield* Effect.flip(
        Effect.try({
          try: () => throwIfNotRevision('main; rm -rf /'),
          catch: (error) => (error instanceof Error ? error : new Error(String(error)))
        })
      )
      expect(thrown).toBeInstanceOf(UsageError)
      expect(thrown.message).toBe('not a revision: "main; rm -rf /"')
    })
  )
})
