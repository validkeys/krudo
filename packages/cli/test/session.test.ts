import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encode, decode, type Response } from '../src/daemon-protocol.js'
import { canonical } from '../src/gitrev.js'
import { closeAllSessionSources } from '../src/sources.js'
import { closeAllSessionMemories } from '../src/roleport.js'
import { runSession, signature } from '../src/session.js'
import { lockFile } from '../src/lock.js'
import { main, verbs } from '../src/index.js'

// The sources module is mocked with its actual exports kept, so the session's
// close calls can be asserted without stub servers; the roleport mock does the
// same for the sibling close of the session memories.
vi.mock('../src/sources.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sources.js')>()
  return { ...actual, closeAllSessionSources: vi.fn(actual.closeAllSessionSources) }
})
vi.mock('../src/roleport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/roleport.js')>()
  return { ...actual, closeAllSessionMemories: vi.fn(actual.closeAllSessionMemories) }
})

const here = import.meta.dirname
const workspace = join(here, 'fixtures/workspace')
const krudoBin = join(here, '../bin/krudo.mjs')

/** A claim file whose freeze the agree verb can record, as agree.test.ts builds one. */
const CLAIM_TEXT = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'

class App {
  static readonly key = 'App'
  static readonly _tag = 'App'
}
class AppImpl extends App {}
const appTag = App as unknown as import('@krudo/core').ServiceTag<typeof App, App>

class F {
  static readonly _tag = 'F'
  static readonly slug = 'f'
}
const ft = F as unknown as import('@krudo/core').Feature<typeof F>

export const r = requirement('I can do it', ft).pipe(
  executor(appTag, {
    act: Effect.gen(function* () {
      return yield* appTag
    }),
    observe: (result) =>
      Effect.gen(function* () {
        const { assert } = yield* appTag
        yield* assert.deepEqual(result, { ok: true })
      })
  })
)
`

const dirs: Array<string> = []

/** A scratch workspace with one claim, so a freeze would have something to record. */
const scratchWithClaim = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-session-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{ "name": "@test/pkg", "type": "module" }')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'krudo', 'r.ts'), CLAIM_TEXT)
  return dir
}

/** Builds a Request line for the given verb+args, with a sequential id. */
let nextId = 1
const req = (verb: string, args: string[] = [], cwd = workspace): string => {
  return encode({ id: nextId++, verb, args, cwd })
}

/** Runs git in a folder, quietly: a scratch root is not a repository until the test makes it one. */
const git = (root: string, args: ReadonlyArray<string>): void => {
  execFileSync('git', args, { cwd: root, stdio: 'ignore' })
}

/** A scratch workspace with one claim that is a git repository with one commit, so headSha names a revision. */
const gitScratchWithClaim = (): string => {
  const dir = scratchWithClaim()
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'tests@krudo.dev'])
  git(dir, ['config', 'user.name', 'krudo tests'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-q', '-m', 'one'])
  return dir
}

/** One more commit on a git scratch root: HEAD moves and nothing else does. */
const commitAgain = (root: string, message: string): void => {
  git(root, ['commit', '--allow-empty', '-q', '-m', message])
}

/** Records a `response:<id>` event for every Response at the moment the session writes it. */
const recordWrites = (output: PassThrough, events: string[]): void => {
  const original = output.write.bind(output) as (chunk: string | Uint8Array) => boolean
  vi.spyOn(output, 'write').mockImplementation((chunk: unknown) => {
    const decoded = decode(String(chunk).trim())
    if (decoded !== undefined && 'exit' in decoded) events.push(`response:${decoded.id}`)
    return original(chunk as string)
  })
}

/** Collects Response lines written to a PassThrough. */
const collectResponses = async (output: PassThrough): Promise<Response[]> => {
  const lines: string[] = []
  output.on('data', (chunk: Buffer) => {
    lines.push(...chunk.toString().split('\n').filter(Boolean))
  })
  await new Promise<void>((resolve) => output.on('end', resolve))
  return lines.map((l) => decode(l)).filter((x): x is Response => x != null && 'exit' in x)
}

describe('runSession', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('a request carrying agreedBy is taken for an agent and answered blocked, writing nothing', async () => {
    // The daemon never puts a question to the user, so a context that names an
    // agreedBy names one that did not happen here: the freeze must be refused,
    // and nothing recorded.
    const dir = scratchWithClaim()

    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: dir, input, output })

    input.write(
      encode({
        id: nextId++,
        verb: 'agree',
        args: ['--json', '--root', dir],
        cwd: dir,
        context: { channel: 'agent', agreedBy: 'elicitation' }
      })
    )
    input.end()

    const responses = await collectResponses(output)
    await done

    const r = responses[0]!
    expect(r.exit).toBe(1)
    const result = r.result as { blocked?: unknown; through?: string; agreed?: unknown[]; files?: unknown[] }
    expect(result.blocked).toBe(true)
    expect(result.through).toBe('agent')
    expect(result.agreed).toEqual([])
    expect(result.files).toEqual([])
    expect(existsSync(lockFile(dir))).toBe(false)
    expect(r.diagnostics.join(' ')).toContain('Only the user agrees')
  })

  it("a request with no context runs as an agent's: the verb sees channel agent", async () => {
    // The session never puts a question to the user, and it cannot tell the
    // CLI from another process on the socket, so an undeclared caller is an
    // agent's (the decision of issue 73).
    const contexts: Array<unknown> = []
    const originalRun = verbs['claims']!.run.bind(verbs['claims'])
    vi.spyOn(verbs['claims']!, 'run').mockImplementation(async (args, cwd, ctx) => {
      contexts.push(ctx)
      return originalRun(args, cwd, ctx)
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })

    input.write(req('claims', ['--json', '--root', workspace]))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(1)
    expect(contexts).toEqual([{ channel: 'agent' }])
  })

  it("a request declaring channel terminal reaches the verb as the user's: the verb sees channel terminal", async () => {
    // The honest CLI declares terminal from the user's own terminal, and the
    // door passes an explicit declaration through untouched.
    const contexts: Array<unknown> = []
    const originalRun = verbs['claims']!.run.bind(verbs['claims'])
    vi.spyOn(verbs['claims']!, 'run').mockImplementation(async (args, cwd, ctx) => {
      contexts.push(ctx)
      return originalRun(args, cwd, ctx)
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })

    input.write(
      encode({
        id: nextId++,
        verb: 'claims',
        args: ['--json', '--root', workspace],
        cwd: workspace,
        context: { channel: 'terminal' }
      })
    )
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(1)
    expect(contexts).toEqual([{ channel: 'terminal' }])
  })

  it('a claims request is answered with the same result krudo claims --json prints', async () => {
    // Get the reference result through main() directly.
    let refOut = ''
    let refExit: number
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      refOut += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    refExit = await main(['claim', 'list', '--json', '--root', workspace], workspace)
    vi.restoreAllMocks()

    const refResult = JSON.parse(refOut.trim()) as unknown

    // Now run through a session.
    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })

    input.write(req('claims', ['--json', '--root', workspace]))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(1)
    const r = responses[0]!
    expect(r.exit).toBe(refExit)
    expect(r.result).toEqual(refResult)
  })

  it('the second request answers with cached: true and the first with cached: false', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })

    input.write(req('claims', ['--json', '--root', workspace]))
    input.write(req('claims', ['--json', '--root', workspace]))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(2)
    expect(responses[0]!.cached).toBe(false)
    expect(responses[1]!.cached).toBe(true)
  })

  it('a request for a verb that does not exist answers with exit 2', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })

    input.write(req('no-such-verb'))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses[0]!.exit).toBe(2)
    expect(responses[0]!.diagnostics.join(' ')).toContain('no-such-verb')
  })

  it('a line that is not JSON is ignored and the next request is still answered', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })

    input.write('this is not json\n')
    input.write(req('claims', ['--json', '--root', workspace]))
    input.end()

    const responses = await collectResponses(output)
    await done

    // Only the valid request gets a response — the bad line is ignored.
    expect(responses).toHaveLength(1)
  })

  it('when input ends the promise resolves', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: workspace, input, output })
    input.end()
    await expect(done).resolves.toBeUndefined()
  })

  it('with three requests sent at once at most two are in flight and all three are answered', async () => {
    // Track concurrency by spying on how many claim verb runs overlap.
    let inFlight = 0
    let maxInFlight = 0

    const input = new PassThrough()
    const output = new PassThrough()

    // Patch the verb registry to count concurrent runs.
    const originalRun = verbs['claims']!.run.bind(verbs['claims'])
    vi.spyOn(verbs['claims']!, 'run').mockImplementation(async (args, cwd, ctx) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      // Add a small async tick so they can overlap.
      await new Promise<void>((resolve) => setImmediate(resolve))
      const result = await originalRun(args, cwd, ctx)
      inFlight--
      return result
    })

    const done = runSession({ root: workspace, input, output })

    input.write(req('claims', ['--json', '--root', workspace]))
    input.write(req('claims', ['--json', '--root', workspace]))
    input.write(req('claims', ['--json', '--root', workspace]))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(3)
    expect(maxInFlight).toBeLessThanOrEqual(2)
  })

  it('runSession sets KRUDO_SESSION_ID to the canonical session root while a request runs', async () => {
    // mkdtempSync hands out /var/… where the system names the same folder
    // /private/var/…: the id must be the canonical form, as the repo names folders.
    const raw = mkdtempSync(join(tmpdir(), 'krudo-session-'))
    const dir = realpathSync(raw)
    dirs.push(raw)

    const seen: Array<string | undefined> = []
    const originalRun = verbs['claims']!.run.bind(verbs['claims'])
    vi.spyOn(verbs['claims']!, 'run').mockImplementation(async (args, cwd, ctx) => {
      seen.push(process.env['KRUDO_SESSION_ID'])
      return originalRun(args, cwd, ctx)
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const done = runSession({ root: raw, input, output })

    input.write(req('claims', ['--json', '--root', dir], dir))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(1)
    expect(seen).toEqual([dir])
  })

  it('signature() includes HEAD: stable across two calls and changed by a commit', async () => {
    const dir = gitScratchWithClaim()

    const before = await signature(dir)
    expect(await signature(dir)).toBe(before)

    // An empty commit moves HEAD and nothing else, so only the head part can move.
    commitAgain(dir, 'two')
    expect(await signature(dir)).not.toBe(before)
  })

  it('a signature change between two requests closes the session sources with the session id after the answer', async () => {
    const dir = gitScratchWithClaim()
    const events: string[] = []

    const input = new PassThrough()
    const output = new PassThrough()
    recordWrites(output, events)

    const done = runSession({ root: dir, input, output })

    const firstId = nextId
    input.write(req('claims', ['--json', '--root', dir], dir))

    // Wait for the first answer, then move HEAD: the change is detected by the
    // next request, and the close must come after the answer was written.
    while (!events.includes(`response:${firstId}`)) await new Promise((resolve) => setImmediate(resolve))
    commitAgain(dir, 'two')

    vi.mocked(closeAllSessionSources).mockImplementation(async (id) => {
      events.push(`close:${id ?? '(none)'}`)
    })

    input.write(req('claims', ['--json', '--root', dir], dir))
    input.end()

    const responses = await collectResponses(output)
    await done

    expect(responses).toHaveLength(2)
    // The wind-down close is the session's first: right after the changed
    // request's answer, naming the session id.
    expect(events.slice(0, 3)).toEqual([`response:${firstId}`, `response:${firstId + 1}`, `close:${dir}`])
    expect(vi.mocked(closeAllSessionSources)).toHaveBeenNthCalledWith(1, dir)
  })

  it('on input end the sources close before output.end(), which resolves before the memories close does', async () => {
    const events: string[] = []
    let releaseMemories: (() => void) | undefined

    vi.mocked(closeAllSessionSources).mockImplementation(async (id) => {
      events.push(`sources:${id ?? '(none)'}`)
    })
    vi.mocked(closeAllSessionMemories).mockImplementation(async () => {
      events.push('memories')
      // Held open until the test releases it, so the resolution order is visible.
      await new Promise<void>((resolve) => {
        releaseMemories = resolve
      })
      events.push('memories-done')
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const originalEnd = output.end.bind(output) as (...args: unknown[]) => PassThrough
    vi.spyOn(output, 'end').mockImplementation(((...args: unknown[]) => {
      events.push('end')
      return originalEnd(...args)
    }) as unknown as typeof output.end)

    const done = runSession({ root: workspace, input, output })
    input.end()

    // The memories close is held until released, so the recorded order is the true order.
    while (releaseMemories === undefined) await new Promise((resolve) => setImmediate(resolve))
    releaseMemories!()
    await done

    expect(events).toEqual([`sources:${canonical(workspace)}`, 'end', 'memories', 'memories-done'])
  })
})

describe('the real binary: krudo up --session', () => {
  /** Collects lines from a readable and decodes them as protocol responses. */
  const readResponses = (child: ReturnType<typeof spawn>): Promise<Response[]> =>
    new Promise((resolve) => {
      const lines: string[] = []
      let buf = ''
      child.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString()
        const parts = buf.split('\n')
        buf = parts.pop() ?? ''
        lines.push(...parts.filter(Boolean))
      })
      child.stdout!.on('end', () => {
        if (buf.trim() !== '') lines.push(buf)
        resolve(lines.map((l) => decode(l)).filter((x): x is Response => x != null && 'exit' in x))
      })
    })

  it('a claims request is answered with the same result krudo claims --json prints', async () => {
    // Reference result from main().
    let refOut = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      refOut += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await main(['claim', 'list', '--json', '--root', workspace], workspace)
    vi.restoreAllMocks()
    const refResult = JSON.parse(refOut.trim()) as unknown

    const child = spawn('node', [krudoBin, 'daemon', 'up', '--session', workspace], {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const responses = readResponses(child)
    child.stdin!.write(req('claims', ['--json', '--root', workspace]))
    child.stdin!.end()

    const resolved = await responses
    expect(resolved).toHaveLength(1)
    expect(resolved[0]!.exit).toBeDefined()
    expect(resolved[0]!.result).toEqual(refResult)
  }, 20_000)

  it('the second request answers with cached: true', async () => {
    const child = spawn('node', [krudoBin, 'daemon', 'up', '--session', workspace], {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const responses = readResponses(child)
    child.stdin!.write(req('claims', ['--json', '--root', workspace]))
    child.stdin!.write(req('claims', ['--json', '--root', workspace]))
    child.stdin!.end()

    const resolved = await responses
    expect(resolved).toHaveLength(2)
    expect(resolved[0]!.cached).toBe(false)
    expect(resolved[1]!.cached).toBe(true)
  }, 20_000)

  it('when stdin closes the process exits 0', async () => {
    // A session that receives no requests and whose stdin closes exits 0.
    const code = await new Promise<number | null>((resolve) => {
      const c = spawn('node', [krudoBin, 'daemon', 'up', '--session', workspace], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
      c.stdin!.end()
      c.on('close', resolve)
    })
    expect(code).toBe(0)
  }, 20_000)
})
