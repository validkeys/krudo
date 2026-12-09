import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { afterEach, beforeEach, vi } from 'vitest'
import { Effect } from 'effect'
import { execute } from '../src/run.js'
import { resolveWorkspace } from '../src/workspace.js'

// krudo announces the command it runs; the tests do not need that on their output.
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())

// A stand-in for a runner: it appends one record where krudo told it to.
const writer = (status: 'passed' | 'failed', exit = 0): ReadonlyArray<string> => [
  'node',
  '-e',
  `require('node:fs').appendFileSync(process.env.KRUDO_EVIDENCE + '/one.jsonl', JSON.stringify({ claim: 'a', boundary: 'api', vacuous: false, status: '${status}', cwd: process.cwd() }) + '\\n'); process.exit(${exit})`
]

const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'krudo-run-'))
  writeFileSync(join(root, 'package.json'), '{ "name": "tmp", "type": "module" }\n')
  return root
}

it.effect('the command runs with KRUDO_EVIDENCE set, and what it records is gathered', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const result = yield* execute(yield* resolveWorkspace({ start: root }), writer('passed'))
    expect(result).toMatchObject({ code: 0, unreadable: 0 })
    expect(result.evidence.records).toEqual([
      { claim: 'a', boundary: 'api', vacuous: false, status: 'passed', cwd: '' }
    ])
    expect(result.evidence.known).toEqual({ '::a': ['api'] })
  })
)

it.effect('a failing run keeps its exit code and still gathers its evidence', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const result = yield* execute(yield* resolveWorkspace({ start: root }), writer('failed', 3))
    expect(result.code).toBe(3)
    expect(result.evidence.records.map((r) => r.status)).toEqual(['failed'])
  })
)

it.effect('a command that cannot start exits with 1', () =>
  Effect.gen(function* () {
    const root = tempRoot()
    const result = yield* execute(yield* resolveWorkspace({ start: root }), ['krudo-no-such-binary'])
    expect(result.code).toBe(1)
    expect(result.evidence.records).toEqual([])
  })
)
