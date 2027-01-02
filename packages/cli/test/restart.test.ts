import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { call, serve, type PingResult } from '../src/daemon.js'
import { restart } from '../src/restart.js'

// node:fs's namespace cannot be spied on, so rmSync is wrapped in a passthrough
// that records its calls. The real rmSync still runs, so cleanup is unaffected.
const { rmCalls } = vi.hoisted(() => ({ rmCalls: [] as Array<unknown[]> }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      rmCalls.push(args)
      return actual.rmSync(...args)
    }
  }
})

const here = import.meta.dirname
const krudoBin = join(here, '../bin/krudo.mjs')

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-restart-')))
  dirs.push(dir)
  return dir
}

/** Pings the daemon on a socket and resolves with the identity it answers with. */
const ping = async (socket: string): Promise<PingResult> => {
  const response = await call(
    { id: 1, verb: 'ping', args: [], cwd: process.cwd() },
    { socket, connectTimeoutMs: 300, timeoutMs: 3000 }
  )
  return response.result as PingResult
}

/** Asks the daemon on a socket to shut down, then waits until the socket file is gone. */
const stopDaemon = async (socket: string): Promise<void> => {
  try {
    await call(
      { id: 2, verb: 'shutdown', args: [], cwd: process.cwd() },
      { socket, connectTimeoutMs: 300, timeoutMs: 2000 }
    )
  } catch {
    // Already gone.
  }
  const deadline = Date.now() + 5000
  while (existsSync(socket) && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
  }
}

/** Collects what main() writes while it runs, so stdout and stderr can be asserted. */
const captureOutput = async (run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> => {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
  try {
    return { code: await run(), stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

describe('daemon restart', () => {
  it('restarts a live daemon: the old one exits, a fresh one with a new pid answers, stdout says restart', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const savedSocket = process.env['KRUDO_SOCKET']
    process.env['KRUDO_SOCKET'] = socketPath
    const { done, close } = await serve({ socket: socketPath, krudoBin, sessionIdleMs: 60_000, idleMs: 60_000 })
    try {
      const oldPid = (await ping(socketPath)).pid
      // serve() runs in this process, so the daemon we started with is this test itself.
      expect(oldPid).toBe(process.pid)

      const { code, stdout } = await captureOutput(() => restart.main(['--bin', krudoBin], process.cwd()))
      expect(code).toBe(0)
      expect(stdout).toContain('restart')

      // The old daemon has fully exited — socket closed and removed.
      await done

      // A fresh daemon answers on the same socket, and it is not the old one.
      const fresh = await ping(socketPath)
      expect(fresh.pong).toBe(true)
      expect(fresh.pid).not.toBe(oldPid)
    } finally {
      await stopDaemon(socketPath)
      await close()
      if (savedSocket === undefined) delete process.env['KRUDO_SOCKET']
      else process.env['KRUDO_SOCKET'] = savedSocket
    }
  }, 30_000)

  it('with no daemon running: removes a stale socket file first and brings a fresh daemon up', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const savedSocket = process.env['KRUDO_SOCKET']
    process.env['KRUDO_SOCKET'] = socketPath
    // A file left at the socket path by a daemon that died hard.
    writeFileSync(socketPath, '')
    rmCalls.length = 0
    try {
      const { code } = await captureOutput(() => restart.main(['--bin', krudoBin], process.cwd()))
      expect(code).toBe(0)
      // The first removal is the stale artifact at the socket path, with no options —
      // restart's own cleanup, before the fresh daemon bound the path.
      expect(rmCalls[0]).toEqual([socketPath])
      expect(rmCalls).toContainEqual([socketPath])

      const fresh = await ping(socketPath)
      expect(fresh.pong).toBe(true)
    } finally {
      await stopDaemon(socketPath)
      if (savedSocket === undefined) delete process.env['KRUDO_SOCKET']
      else process.env['KRUDO_SOCKET'] = savedSocket
    }
  }, 30_000)

  it('when a fresh daemon cannot come up: exits 1 and names the failure on stderr', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const savedSocket = process.env['KRUDO_SOCKET']
    process.env['KRUDO_SOCKET'] = socketPath
    const bogusBin = join(scratch(), 'no-such-krudo.mjs')
    try {
      const { code, stdout, stderr } = await captureOutput(() => restart.main(['--bin', bogusBin], process.cwd()))
      expect(code).toBe(1)
      expect(stderr).toContain('daemon restart failed')
      expect(stderr).toContain(bogusBin)
      // Results to stdout, diagnostics to stderr: a failure writes nothing to stdout.
      expect(stdout).toBe('')
    } finally {
      if (savedSocket === undefined) delete process.env['KRUDO_SOCKET']
      else process.env['KRUDO_SOCKET'] = savedSocket
    }
  }, 30_000)
})
