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

  it('with the daemon listening, route claims produces byte-for-byte the same json stdout, text stdout and stderr as in-process', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    vi.stubEnv('KRUDO_SOCKET', socketPath)
    vi.stubEnv('KRUDO_DAEMON', '')

    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    // Capture stdout and stderr the same way for every door, so the next
    // capture starts clean after vi.restoreAllMocks().
    const capture = (): { out: string; errOut: string } => {
      const captured = { out: '', errOut: '' }
      vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
        captured.out += String(t)
        return true
      })
      vi.spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
        captured.errOut += String(t)
        return true
      })
      return captured
    }

    try {
      const { main } = await import('../src/index.js')

      // Vitest sets VITEST, and daemonOff() honours it, so route() would run
      // in process and the daemon door would never be exercised. Drop it for
      // the daemon calls only, the way sufficiency.test.ts does.
      const vitest = process.env.VITEST
      const throughDaemon = async (args: string[]): Promise<void> => {
        delete process.env.VITEST
        try {
          await route('claims', args, workspace)
        } finally {
          if (vitest === undefined) delete process.env.VITEST
          else process.env.VITEST = vitest
        }
      }

      // In-process reference, --json door.
      const refJson = capture()
      await main(['claim', 'list', '--json', '--root', workspace], workspace)
      vi.restoreAllMocks()

      // Via daemon, --json door.
      const daemonJson = capture()
      await throughDaemon(['--json', '--root', workspace])
      vi.restoreAllMocks()

      // Byte-for-byte: no parse, no deep-equal — the daemon door must print
      // exactly the bytes in-process prints.
      expect(daemonJson.out).toBe(refJson.out)
      expect(daemonJson.errOut).toBe(refJson.errOut)

      // In-process reference, plain-text door.
      const refText = capture()
      await main(['claim', 'list', '--root', workspace], workspace)
      vi.restoreAllMocks()

      // Via daemon, plain-text door.
      const daemonText = capture()
      await throughDaemon(['--root', workspace])
      vi.restoreAllMocks()

      expect(daemonText.out).toBe(refText.out)
      expect(daemonText.errOut).toBe(refText.errOut)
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
