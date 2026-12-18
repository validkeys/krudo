import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encode, decode, type Response } from '../src/daemon-protocol.js'
import { runSession } from '../src/session.js'
import { main, verbs } from '../src/index.js'

const here = import.meta.dirname
const workspace = join(here, 'fixtures/workspace')
const krudoBin = join(here, '../bin/krudo.mjs')

/** Builds a Request line for the given verb+args, with a sequential id. */
let nextId = 1
const req = (verb: string, args: string[] = [], cwd = workspace): string => {
  return encode({ id: nextId++, verb, args, cwd })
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
  afterEach(() => vi.restoreAllMocks())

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
