// Three doors serve every verb: the command line, the daemon socket, and the
// compiled binary. This suite pins all three to byte-for-byte equality, so a
// change behind one door cannot quietly change what the others print — the
// third door, bin/krudo.mjs spawned against a live socket with real stdio,
// landed in validkeys/krudo#33. One refusal test (validkeys/krudo#18) borrows
// the binary door anyway: proving that the loader refuses an unparseable config
// needs the door where the loader really runs, and nowhere else.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { call, serve, type ServeHandle } from '../src/daemon.js'
import { route, verbs } from '../src/index.js'
import { vocabTools } from '@krudo/mcp'

const here = import.meta.dirname
const workspace = join(here, 'fixtures/workspace')
const krudoBin = join(here, '../bin/krudo.mjs')

// The tiers, keyed by the verbs registry names. Tier A verbs are deterministic
// on the frozen fixture copies and asserted on all four doors below. Tier B
// needs a live session (briefs, answers, agreed state); Tier C needs model
// credentials. A verb that lands in no tier — or in two — fails the meta-test,
// so a registry rename is a test failure, not a silent coverage gap.
const tierA = ['claims', 'lint', 'done', 'guard', 'examples', 'claim-brief', 'claim_next']
const tierB = ['brief', 'briefs', 'answer', 'agree', 'generate', 'gaps', 'heal', 'analyse', 'review', 'from-code']
const tierC = ['ai_check', 'ai_setup_rules']

// ---------------------------------------------------------------------------
// Frozen fixture copies
//
// Every Tier A verb gets its own copy of fixtures/workspace, written once
// before any door runs, so both doors read the same bytes and the session
// signature check sees no drift. The copies live under packages/cli/test (not
// the OS temp dir) so the feature files resolve effect and @krudo/core by
// walking up to packages/cli/node_modules, exactly like the real fixture does.
// ---------------------------------------------------------------------------

const copiesRoot = mkdtempSync(join(here, '.parity-'))

const claimFiles = {
  // Every claim carries a registered executor and a matching passed evidence
  // record, because `done` judges the whole workspace: a claim without an
  // executor is "never run" and keeps the verdict false. The observes contain
  // a real assertion shape but never execute — the claim files are only
  // indexed, not run — and they avoid the tautology pattern the cheat scan
  // rejects (assert.deepEqual(result, result)).
  cart: `import { Context, Effect } from 'effect'
import { contextFromFile, executor, feature, given, requirement } from '@krudo/core'

export const shopper = given(Effect.succeed({ user: 'Sam' }))

const assert = { deepEqual: (actual: unknown, expected: unknown): void => undefined }

class Domain extends Context.Service<Domain, { readonly cart: unknown }>()('domain') {}

export const Cart = feature('Shopping cart').pipe(contextFromFile('./context/cart.md'))

export const addToCart = requirement('I can add a product to my shopping cart', Cart, shopper).pipe(
  executor(Domain, {
    act: Effect.gen(function* () {
      return yield* Domain
    }),
    observe: (result) =>
      Effect.gen(function* () {
        assert.deepEqual(result, { ok: true })
      })
  })
)

export const cannotAddOutOfStock = requirement('I cannot add an out-of-stock product', Cart, shopper).pipe(
  executor(Domain, {
    act: Effect.gen(function* () {
      return yield* Domain
    }),
    observe: (result) =>
      Effect.gen(function* () {
        assert.deepEqual(result, { ok: true })
      })
  })
)
`,
  stock: `import { Context, Effect } from 'effect'
import { context, executor, feature, given, requirement } from '@krudo/core'
import { shopper } from './cart.feature.js'

const assert = { deepEqual: (actual: unknown, expected: unknown): void => undefined }

const product = given(Effect.succeed({ slug: 'coffee' }))

class Domain extends Context.Service<Domain, { readonly stock: unknown }>()('domain') {}

export const Stock = feature('Stock').pipe(context('Whether a product can be bought.'))

export const showsStock = requirement('I can see whether a product is in stock', Stock, shopper, product).pipe(
  executor(Domain, {
    act: Effect.gen(function* () {
      return yield* Domain
    }),
    observe: (result) =>
      Effect.gen(function* () {
        assert.deepEqual(result, { ok: true })
      })
  })
)
`,
  // One executor-bearing claim with passed evidence, so claim-brief renders a
  // fully proven goalpost (exit 0) instead of a failing one (exit 1).
  probed: `import { Context, Effect } from 'effect'
import { context, executor, feature, given, requirement } from '@krudo/core'

export const shopper = given(Effect.succeed({ user: 'Sam' }))

const assert = { deepEqual: (actual: unknown, expected: unknown): void => undefined }

class Domain extends Context.Service<Domain, { readonly probed: unknown }>()('domain') {}

export const Probed = feature('Probed').pipe(context('One claim proven at the domain boundary.'))

export const probeClaim = requirement('I am proven at the domain boundary', Probed, shopper).pipe(
  executor(Domain, {
    act: Effect.gen(function* () {
      return yield* Domain
    }),
    observe: (result) =>
      Effect.gen(function* () {
        assert.deepEqual(result, { ok: true })
      })
  })
)
`
}

const evidenceAt = '2026-12-23T00:00:00.000Z'

const writeEvidence = (copy: string, records: ReadonlyArray<Record<string, unknown>>): void => {
  mkdirSync(join(copy, 'krudo/evidence'), { recursive: true })
  writeFileSync(
    join(copy, 'krudo/evidence/latest.json'),
    JSON.stringify({ at: evidenceAt, root: copy, records, known: {} }, null, 2) + '\n'
  )
}

// The staleness check compares file mtimes against the evidence timestamp, so
// every file in a copy is frozen to a moment before the evidence was recorded.
const FREEZE_MTIME = new Date('2026-12-22T00:00:00.000Z')

const freeze = (dir: string): void => {
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name)
      if (entry.isDirectory()) walk(p)
      else utimesSync(p, FREEZE_MTIME, FREEZE_MTIME)
    }
  }
  walk(dir)
}

const makeCopy = (name: string): string => {
  const copy = join(copiesRoot, name)
  cpSync(workspace, copy, { recursive: true })
  return copy
}

// The fixture argv, one row per Tier A verb, as data. Each verb answers from
// its own frozen copy; examples takes no positional (any non-flag argument is
// a search query) and needs only a directory that resolves.
const argv = {
  claims: (copy: string) => ['--root', copy],
  lint: (copy: string) => ['--root', copy],
  done: (copy: string) => ['--root', copy],
  guard: (copy: string) => ['--root', copy],
  examples: (): ReadonlyArray<string> => [],
  'claim-brief': (copy: string) => ['--root', copy, 'i-am-proven-at-the-domain-boundary'],
  claim_next: (copy: string) => ['--root', copy]
}

// The command line speaks two-word commands; the verb registry speaks flat
// names. The bridge lives in the private dispatch table in src/index.ts, so
// each Tier A verb spells its command-line tokens here, keyed by the same
// registry names as argv and copies — a registry rename fails loudly here,
// exactly as it does in the other tables.
const tokens = {
  claims: ['claim', 'list'],
  lint: ['claim', 'lint'],
  done: ['done'],
  guard: ['claim', 'guard'],
  examples: ['setup', 'examples'],
  'claim-brief': ['claim', 'brief'],
  claim_next: ['claim', 'next']
}

const copies = {
  claims: makeCopy('claims'),
  lint: makeCopy('lint'),
  done: makeCopy('done'),
  guard: makeCopy('guard'),
  examples: makeCopy('examples'),
  'claim-brief': makeCopy('claim-brief'),
  claim_next: makeCopy('claim_next')
}

// claims and lint must not see the deliberately broken feature file: a feature
// that fails to load is an indexed error, and both verbs exit 1 on errors.
rmSync(join(copies['claims'], 'packages/shop/features/broken.feature.ts'), { force: true })
rmSync(join(copies['lint'], 'packages/shop/features/broken.feature.ts'), { force: true })

// done judges every claim in the workspace, so every claim needs a registered
// executor and a passed, non-vacuous record, and no claim file may look stale.
const doneCopy = copies['done']
rmSync(join(doneCopy, 'packages/shop/features/broken.feature.ts'), { force: true })
writeFileSync(join(doneCopy, 'packages/shop/features/cart.feature.ts'), claimFiles.cart)
writeFileSync(join(doneCopy, 'packages/shop/features/stock.feature.ts'), claimFiles.stock)
writeEvidence(doneCopy, [
  { id: 'shopping-cart.i-can-add-a-product-to-my-shopping-cart', boundary: 'Domain', vacuous: false, status: 'passed' },
  { id: 'shopping-cart.i-cannot-add-an-out-of-stock-product', boundary: 'Domain', vacuous: false, status: 'passed' },
  { id: 'stock.i-can-see-whether-a-product-is-in-stock', boundary: 'Domain', vacuous: false, status: 'passed' }
])

// claim-brief needs one claim slug that exists, with evidence marking it proven.
const briefCopy = copies['claim-brief']
rmSync(join(briefCopy, 'packages/shop/features/broken.feature.ts'), { force: true })
writeFileSync(join(briefCopy, 'packages/shop/features/probed.feature.ts'), claimFiles.probed)
writeEvidence(briefCopy, [
  { id: 'probed.i-am-proven-at-the-domain-boundary', boundary: 'Domain', vacuous: false, status: 'passed' }
])

for (const copy of Object.values(copies)) freeze(copy)

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const socketDir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-parity-')))
const socketPath = join(socketDir, 'daemon.sock')

let handle: ServeHandle

beforeAll(async () => {
  vi.stubEnv('KRUDO_SOCKET', socketPath)
  // Empty, not unset: route() treats unset the same, but stubbing keeps
  // a developer's own KRUDO_DAEMON=off from silently skipping the daemon door.
  vi.stubEnv('KRUDO_DAEMON', '')
  handle = await serve({ socket: socketPath, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
}, 30_000)

afterAll(async () => {
  try {
    await handle.close()
  } finally {
    // No daemon process, socket file or fixture copy survives the run.
    rmSync(copiesRoot, { recursive: true, force: true })
    rmSync(socketDir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
})

/**
 * Runs one verb through one door and captures what it prints.
 *
 * Vitest sets VITEST, and daemonOff() honours it, so route() would run in
 * process even with a daemon listening. The daemon door drops VITEST for the
 * call only — the same trick sufficiency.test.ts uses — so both doors run the
 * same route() with the same argv and differ in nothing but the door.
 */
const runDoor = async (
  verb: string,
  args: ReadonlyArray<string>,
  cwd: string,
  daemon: boolean
): Promise<{ exit: number; out: string; errOut: string }> => {
  const captured = { out: '', errOut: '' }
  const spyOut = vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
    captured.out += String(t)
    return true
  })
  const spyErr = vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
    captured.errOut += String(t)
    return true
  })
  const vitest = process.env.VITEST
  try {
    if (daemon) delete process.env.VITEST
    const exit = await route(verb, args, cwd)
    return { exit, ...captured }
  } finally {
    if (vitest === undefined) delete process.env.VITEST
    else process.env.VITEST = vitest
    spyOut.mockRestore()
    spyErr.mockRestore()
  }
}

/**
 * Runs one verb through the real compiled binary and captures what it prints.
 *
 * This is the third door: a child `node bin/krudo.mjs` process with real
 * process.stdout/stderr pipes, connecting to the suite's live daemon socket —
 * a CLI talking to a daemon it did not start, exactly like a user's shell.
 * Vitest sets VITEST and the binary honours it, so VITEST is dropped from the
 * child env — the same discipline runDoor applies for the daemon door — and
 * KRUDO_SOCKET is passed explicitly so the child never guesses where the
 * daemon listens.
 *
 * The spawn is asynchronous on purpose: the daemon under test answers from
 * this process's event loop, so a synchronous spawn would deadlock — the
 * parent blocked waiting for the child, the daemon starved of the loop it
 * lives in. The #18 refusal door can afford spawnSync only because `run`
 * never speaks to the daemon.
 */
const binaryDoor = async (
  argv: ReadonlyArray<string>,
  cwd: string
): Promise<{ exit: number; out: string; errOut: string }> => {
  const env = { ...process.env }
  env.KRUDO_SOCKET = socketPath
  delete env.VITEST
  const child = spawn('node', [krudoBin, ...argv], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  return await new Promise((resolve) => {
    const out: Array<Buffer> = []
    const errOut: Array<Buffer> = []
    const timer = setTimeout(() => child.kill(), 120_000)
    child.stdout!.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr!.on('data', (chunk: Buffer) => errOut.push(chunk))
    child.once('close', (code) => {
      clearTimeout(timer)
      // A null code means the child was killed (timeout), not that it answered
      // — treat it as failure.
      resolve({
        exit: code ?? 1,
        out: Buffer.concat(out).toString('utf8'),
        errOut: Buffer.concat(errOut).toString('utf8')
      })
    })
  })
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

describe('parity', () => {
  it('every verb the vocabulary does not name sits in exactly one tier', () => {
    // The vocabulary verbs (krudo_<noun>_<verb> tools) are covered by their
    // own sibling suite, vocabparity.test.ts, which asserts this partition:
    // its verbs plus the tiers here are the whole registry, together.
    const vocab = vocabTools.map((t) => `${t.noun}_${t.verb}`)
    const registry = Object.keys(verbs).filter((name) => !vocab.includes(name))
    const classified = [...tierA, ...tierB, ...tierC]
    // Sorted deep-equal catches both a verb missing from every tier and one
    // listed twice, and a registry rename breaks the list instead of passing.
    expect([...classified].sort()).toEqual([...registry].sort())
    expect(new Set(classified).size).toBe(classified.length)
  })

  // Tier B — brief, briefs, answer, agree, generate, gaps, heal, analyse, review,
  // from-code — drives or reads a live session: briefs write brief folders,
  // answers and agrees mutate brief state, generate and heal write claim
  // files, analyse writes the lock. Fixture-driven parity needs a frozen
  // session contract first.
  it.todo('requires a live session; fixture-driven parity not yet implemented')

  // Tier C — ai_check, ai_setup_rules — calls a model and reads OS keychain
  // credentials; neither exists in CI.
  it.todo('requires model credentials; not testable in CI')

  describe('tier A: byte-for-byte across both doors', () => {
    it.each(tierA)(
      '%s answers byte-for-byte identically through the daemon and in process',
      async (verb) => {
        // The meta-test above proves the tables cover the registry, so the
        // cast cannot miss; the guard keeps a drift a loud error, not an
        // undefined dereference.
        const copy = copies[verb as keyof typeof copies]
        if (copy === undefined) throw new Error(`no frozen fixture copy for verb "${verb}"`)
        const args = argv[verb as keyof typeof argv](copy)

        const daemonJson = await runDoor(verb, ['--json', ...args], copy, true)
        const inProcessJson = await runDoor(verb, ['--json', ...args], copy, false)
        const daemonText = await runDoor(verb, args, copy, true)
        const inProcessText = await runDoor(verb, args, copy, false)

        // A non-zero exit or an empty stdout on either door fails the row: no
        // vacuous passes.
        expect(daemonJson.exit).toBe(0)
        expect(inProcessJson.exit).toBe(0)
        expect(daemonText.exit).toBe(0)
        expect(inProcessText.exit).toBe(0)
        expect(daemonJson.out.length).toBeGreaterThan(0)
        expect(inProcessJson.out.length).toBeGreaterThan(0)
        expect(daemonText.out.length).toBeGreaterThan(0)
        expect(inProcessText.out.length).toBeGreaterThan(0)

        // Raw string equality — no parse, no deep-equal.
        expect(daemonJson.out).toBe(inProcessJson.out)
        expect(daemonText.out).toBe(inProcessText.out)
        expect(daemonJson.errOut).toBe(inProcessJson.errOut)
        expect(daemonText.errOut).toBe(inProcessText.errOut)
      },
      120_000
    )

    it.each(tierA)(
      '%s answers byte-for-byte identically through the real binary and in process',
      async (verb) => {
        // The meta-test above proves the tables cover the registry, so the
        // cast cannot miss; the guard keeps a drift a loud error, not an
        // undefined dereference.
        const copy = copies[verb as keyof typeof copies]
        if (copy === undefined) throw new Error(`no frozen fixture copy for verb "${verb}"`)
        const args = argv[verb as keyof typeof argv](copy)
        const command = tokens[verb as keyof typeof tokens]
        if (command === undefined) throw new Error(`no command-line tokens for verb "${verb}"`)

        const binaryJson = await binaryDoor([...command, '--json', ...args], copy)
        const inProcessJson = await runDoor(verb, ['--json', ...args], copy, false)
        const binaryText = await binaryDoor([...command, ...args], copy)
        const inProcessText = await runDoor(verb, args, copy, false)

        // A non-zero exit or an empty stdout on either door fails the row: no
        // vacuous passes.
        expect(binaryJson.exit).toBe(0)
        expect(inProcessJson.exit).toBe(0)
        expect(binaryText.exit).toBe(0)
        expect(inProcessText.exit).toBe(0)
        expect(binaryJson.out.length).toBeGreaterThan(0)
        expect(inProcessJson.out.length).toBeGreaterThan(0)
        expect(binaryText.out.length).toBeGreaterThan(0)
        expect(inProcessText.out.length).toBeGreaterThan(0)

        // Raw string equality — no parse, no deep-equal.
        expect(binaryJson.out).toBe(inProcessJson.out)
        expect(binaryText.out).toBe(inProcessText.out)
        expect(binaryJson.errOut).toBe(inProcessJson.errOut)
        expect(binaryText.errOut).toBe(inProcessText.errOut)
      },
      240_000
    )

    it('a usage error answered through either door with --json prints nothing on stdout', async () => {
      // Two positionals is a usage error for claims: the session answers
      // exit 2, and both doors must leave stdout empty so a caller that
      // parses stdout on success never reads a phantom result.
      const copy = copies['claims']
      const daemonDoor = await runDoor('claims', ['--json', '--root', copy, 'one', 'two'], copy, true)
      const inProcessDoor = await runDoor('claims', ['--json', '--root', copy, 'one', 'two'], copy, false)

      expect(daemonDoor.exit).toBe(2)
      expect(daemonDoor.out).toBe('')
      expect(daemonDoor.errOut).toContain('claims takes at most one package')
      expect(inProcessDoor.exit).toBe(2)
      expect(inProcessDoor.out).toBe('')
      expect(inProcessDoor.errOut).toContain('claims takes at most one package')
    }, 60_000)

    it('an unknown verb is answered by the session with an empty result and a diagnostic', async () => {
      const response = await call(
        { id: 1, verb: 'no-such-verb', args: ['--json'], cwd: copies['claims'] },
        {
          socket: socketPath
        }
      )
      expect(response.exit).toBe(2)
      expect(Object.keys(response.result ?? {})).toHaveLength(0)
      expect(response.diagnostics.join(' ')).toContain('no-such-verb')
    }, 60_000)

    describe('the real binary door: a broken config is refused where the loader runs', () => {
      it('krudo run refuses a krudo.config.ts that does not parse, with exit 1 and the file named', () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-parity-broken-')))
        try {
          writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'broken-config', type: 'module' }))
          // The loader that really runs is the binary's import() at krudoconfig.ts:45, so the refusal
          // is proven out of process. Observed once under vitest, deliberately not pinned: the same
          // fixture rejects there too with the same "could not load krudo.config.ts" message, so this
          // test pins the binary's answer, not what vitest's transform does.
          writeFileSync(join(dir, 'krudo.config.ts'), 'export default { runners: [')
          // Drop VITEST from the child env so the binary behaves like a user's shell, exactly as runDoor
          // drops it for the daemon door.
          const env = { ...process.env }
          delete env.VITEST
          const result = spawnSync('node', [krudoBin, 'run', '--root', dir], {
            cwd: dir,
            env,
            encoding: 'utf8',
            timeout: 60_000
          })
          expect(result.status).toBe(1)
          expect(result.stderr).toContain('could not load')
          expect(result.stderr).toContain('krudo.config.ts')
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }, 90_000)
    })
  })
})
