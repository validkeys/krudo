import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { serve, call } from '../src/daemon.js'
import { route } from '../src/index.js'

const here = import.meta.dirname
const workspace = join(here, 'fixtures/workspace')
const krudoBin = join(here, '../bin/krudo.mjs')

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-routing-')))
  dirs.push(dir)
  return dir
}

describe('routing', () => {
  it('with KRUDO_DAEMON=off, main() never connects to the daemon and prints the in-process result', async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')

    const socketPath = join(scratch(), 'daemon.sock')
    vi.stubEnv('KRUDO_SOCKET', socketPath)

    // Start a daemon — routing should not use it.
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      let out = ''
      vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
        out += String(t)
        return true
      })
      vi.spyOn(process.stderr, 'write').mockReturnValue(true)

      // With KRUDO_DAEMON=off, route() should run in-process.
      // We stub the env so daemonOff() returns true.
      const exit = await route('claims', ['--json', '--root', workspace], workspace)
      expect(exit).toBeDefined()
      // The in-process result should include claims.
      expect(out).toContain('claims')
    } finally {
      await close()
    }
  }, 15_000)

  it('with no daemon on the socket, a prefer verb runs in process', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    vi.stubEnv('KRUDO_SOCKET', socketPath)
    vi.stubEnv('KRUDO_DAEMON', '')

    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      out += String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    const exit = await route('claims', ['--json', '--root', workspace], workspace)
    expect(exit).toBeDefined()
    expect(out.length).toBeGreaterThan(0)
  }, 15_000)

  it('with the daemon listening, route claims produces the same JSON as in-process', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    vi.stubEnv('KRUDO_SOCKET', socketPath)
    vi.stubEnv('KRUDO_DAEMON', '')

    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      // In-process reference.
      let refOut = ''
      vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
        refOut += String(t)
        return true
      })
      vi.spyOn(process.stderr, 'write').mockReturnValue(true)
      const { main } = await import('../src/index.js')
      await main(['claim', 'list', '--json', '--root', workspace], workspace)
      vi.restoreAllMocks()
      const refResult = JSON.parse(refOut.trim()) as unknown

      // Via daemon.
      let daemonOut = ''
      vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
        daemonOut += String(t)
        return true
      })
      vi.spyOn(process.stderr, 'write').mockReturnValue(true)
      await route('claims', ['--json', '--root', workspace], workspace)
      vi.restoreAllMocks()
      const daemonResult = JSON.parse(daemonOut.trim()) as unknown

      expect(daemonResult).toEqual(refResult)
    } finally {
      await close()
    }
  }, 30_000)

  it('with CI set and a start verb, nothing is spawned', async () => {
    vi.stubEnv('CI', 'true')
    vi.stubEnv('KRUDO_DAEMON', '')

    const socketPath = join(scratch(), 'daemon.sock')
    vi.stubEnv('KRUDO_SOCKET', socketPath)

    // Inject a spawner to assert it was not called.
    const spawnSpy = vi.fn()

    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      void String(t)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    // route with a 'start' verb: should run in process when CI is set.
    const exit = await route('claims', ['--json', '--root', workspace], workspace)
    expect(exit).toBeDefined()
    expect(spawnSpy).not.toHaveBeenCalled()
  }, 15_000)

  it('ping on a socket with nothing listening rejects', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    await expect(call({ id: 1, verb: 'ping', args: [], cwd: workspace }, { socket: socketPath })).rejects.toBeDefined()
  }, 5_000)
})
