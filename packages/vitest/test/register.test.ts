import { Context, Effect, Layer, Exit, Cause } from 'effect'
import { expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executor, feature, given, requirement, evidence, todo, skip } from '@krudo/core'
import { register } from '../src/index.js'

interface GreeterService {
  readonly greet: Effect.Effect<string>
}
class Greeter extends Context.Service<Greeter, GreeterService>()('greeter') {}

const who = given(Effect.succeed({ name: 'Sam' }))

const Greetings = feature('Greetings')

const greetsByName = requirement('greets a user by name', Greetings, who).pipe(
  executor(Greeter, {
    act: Effect.gen(function* () {
      const { name } = yield* who
      return `${yield* (yield* Greeter).greet} ${name}`
    }),
    observe: (greeting) => Effect.sync(() => expect(greeting).toBe('hello Sam'))
  })
)

register(Greetings, [greetsByName], {
  executors: Layer.succeed(Greeter, { greet: Effect.succeed('hello') })
})

// ---------------------------------------------------------------------------
// Evidence message tests
// ---------------------------------------------------------------------------

/** Read all lines written to an evidence directory. */
const readEvidenceLines = (dir: string): Array<unknown> => {
  const lines: Array<unknown> = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (line.trim() === '') continue
      try {
        lines.push(JSON.parse(line))
      } catch {
        // skip
      }
    }
  }
  return lines
}

it('a failing test writes a line whose error holds the failure message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-ev-'))
  const originalEnv = process.env['KRUDO_EVIDENCE']
  process.env['KRUDO_EVIDENCE'] = dir

  try {
    // Build a minimal failing test using the core types directly.
    const F = feature('TestFeature')
    class Svc extends Context.Service<Svc, { run: () => number }>()('svc-fail') {}
    const req = requirement('fails on purpose', F).pipe(
      executor(Svc, {
        // act yields the service (required by the executor type contract) but then fails.
        act: Effect.gen(function* () {
          yield* Svc
          return yield* Effect.fail(new Error('the product is broken'))
        }),
        observe: Effect.void
      })
    )

    // Simulate what the vitest runner does with onExit.
    const { plan } = await import('@krudo/core')
    const tests = plan(req, {
      executors: Layer.succeed(Svc, { run: () => 1 }),
      vacuity: false
    })
    const t = tests[0]!
    // Cast to erase the Context requirement before running: plan already provides it.
    const exit = await Effect.runPromiseExit(t.effect as Effect.Effect<void, unknown, never>)

    // Record as the runner would, passing the error message.
    const { appendFileSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const msg = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined
    appendFileSync(pathJoin(dir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, 'failed', msg)) + '\n')

    const records = readEvidenceLines(dir)
    expect(records).toHaveLength(1)
    const rec = records[0] as any
    expect(rec.status).toBe('failed')
    expect(typeof rec.error).toBe('string')
    expect(rec.error).toContain('the product is broken')
  } finally {
    if (originalEnv === undefined) delete process.env['KRUDO_EVIDENCE']
    else process.env['KRUDO_EVIDENCE'] = originalEnv
  }
})

it('a passing test writes a line with no error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-ev-'))
  const originalEnv = process.env['KRUDO_EVIDENCE']
  process.env['KRUDO_EVIDENCE'] = dir

  try {
    const F = feature('TestFeature2')
    class Svc2 extends Context.Service<Svc2, { run: () => number }>()('svc-pass') {}
    const req = requirement('passes fine', F).pipe(
      executor(Svc2, {
        act: Effect.gen(function* () {
          const svc = yield* Svc2
          return svc.run()
        }),
        observe: Effect.void
      })
    )

    const { plan } = await import('@krudo/core')
    const tests = plan(req, {
      executors: Layer.succeed(Svc2, { run: () => 1 }),
      vacuity: false
    })
    const t = tests[0]!
    // Cast to erase the Context requirement before running: plan already provides it.
    const exit = await Effect.runPromiseExit(t.effect as Effect.Effect<void, unknown, never>)

    const { appendFileSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const msg = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined
    appendFileSync(pathJoin(dir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, 'passed', msg)) + '\n')

    const records = readEvidenceLines(dir)
    expect(records).toHaveLength(1)
    const rec = records[0] as any
    expect(rec.status).toBe('passed')
    expect('error' in rec).toBe(false)
  } finally {
    if (originalEnv === undefined) delete process.env['KRUDO_EVIDENCE']
    else process.env['KRUDO_EVIDENCE'] = originalEnv
  }
})

it('a todo registration writes a line with status todo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-ev-'))
  const originalEnv = process.env['KRUDO_EVIDENCE']
  process.env['KRUDO_EVIDENCE'] = dir

  try {
    const F = feature('TestFeatureTodo')
    class SvcTodo extends Context.Service<SvcTodo, { run: () => number }>()('svc-todo') {}
    const req = requirement('todo test', F).pipe(todo(SvcTodo, 'not built yet'))

    const { plan } = await import('@krudo/core')
    const tests = plan(req, {
      executors: Layer.succeed(SvcTodo, { run: () => 1 }),
      vacuity: false
    })
    // plan emits one test with the todo flag; the runner calls recordTodo directly.
    // We simulate what register() does: write the evidence record.
    const { appendFileSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const t = tests[0]!
    appendFileSync(pathJoin(dir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, 'todo')) + '\n')

    const records = readEvidenceLines(dir)
    expect(records).toHaveLength(1)
    const rec = records[0] as any
    expect(rec.status).toBe('todo')
    expect(rec.boundary).toBe('svc-todo')
    expect('error' in rec).toBe(false)
  } finally {
    if (originalEnv === undefined) delete process.env['KRUDO_EVIDENCE']
    else process.env['KRUDO_EVIDENCE'] = originalEnv
  }
})

it('a skip registration writes a line with status skipped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-ev-'))
  const originalEnv = process.env['KRUDO_EVIDENCE']
  process.env['KRUDO_EVIDENCE'] = dir

  try {
    const F = feature('TestFeatureSkip')
    class SvcSkip extends Context.Service<SvcSkip, { run: () => number }>()('svc-skip') {}
    const req = requirement('skip test', F).pipe(skip(SvcSkip, 'structurally impossible'))

    const { plan } = await import('@krudo/core')
    const tests = plan(req, {
      executors: Layer.succeed(SvcSkip, { run: () => 1 }),
      vacuity: false
    })
    const { appendFileSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const t = tests[0]!
    appendFileSync(pathJoin(dir, `${process.pid}.jsonl`), JSON.stringify(evidence(t, 'skipped')) + '\n')

    const records = readEvidenceLines(dir)
    expect(records).toHaveLength(1)
    const rec = records[0] as any
    expect(rec.status).toBe('skipped')
    expect(rec.boundary).toBe('svc-skip')
    expect('error' in rec).toBe(false)
  } finally {
    if (originalEnv === undefined) delete process.env['KRUDO_EVIDENCE']
    else process.env['KRUDO_EVIDENCE'] = originalEnv
  }
})
