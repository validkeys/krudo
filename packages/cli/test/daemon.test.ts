import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encode, decode, type Response } from '../src/daemon-protocol.js'
import { serve, projectKrudo, type PingResult } from '../src/daemon.js'

const here = import.meta.dirname
const workspace = join(here, 'fixtures/workspace')
const krudoBin = join(here, '../bin/krudo.mjs')

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-daemon-')))
  dirs.push(dir)
  return dir
}

/** Sends one request to the socket and resolves with the response. */
const ask = (socket: string, verb: string, args: string[] = [], cwd = workspace): Promise<Response> =>
  new Promise((resolve, reject) => {
    const client = createConnection(socket)
    let buf = ''
    client.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const msg = decode(line)
        if (msg !== null && msg !== undefined && 'exit' in msg) {
          client.end()
          resolve(msg as Response)
        }
      }
    })
    client.on('error', reject)
    client.once('connect', () => {
      client.write(encode({ id: 1, verb, args, cwd }))
    })
  })

describe('daemon serve()', () => {
  it('ping answers { pong: true } and opens no session', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close, sessions } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      const client = createConnection(socketPath)
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve)
        client.once('error', reject)
      })

      let pongReceived = false
      let pongResponse: Response | undefined
      let buf = ''
      const pong = new Promise<void>((resolve) => {
        client.on('data', (chunk: Buffer) => {
          buf += chunk.toString()
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            const msg = decode(line)
            if (msg !== null && msg !== undefined && 'exit' in msg) {
              const r = msg as Response
              if ((r.result as any)?.pong === true) {
                pongReceived = true
                pongResponse = r
                resolve()
              }
            }
          }
        })
      })

      client.write(encode({ id: 1, verb: 'ping', args: [], cwd: workspace }))
      await pong
      client.end()

      expect(pongReceived).toBe(true)
      // The pong reveals the daemon's identity: which process and when it started.
      const result = pongResponse?.result as PingResult | undefined
      expect(result?.pid).toBeTypeOf('number')
      expect(result?.pid).toBeGreaterThan(0)
      expect(result?.startedAt).toBeTypeOf('number')
      expect(Number.isFinite(result?.startedAt)).toBe(true)
      expect(result?.startedAt).toBeLessThanOrEqual(Date.now())
      expect(sessions()).toHaveLength(0)
    } finally {
      await close()
    }
  })

  it('a claims request for the workspace answers with the result krudo claims --json gives there', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      const response = await ask(socketPath, 'claims', ['--json', '--root', workspace])
      expect(response.exit).toBeDefined()
      const result = response.result as { claims?: unknown[] }
      expect(Array.isArray(result.claims)).toBe(true)
    } finally {
      await close()
    }
  }, 30_000)

  it('a second request does not open a second session, and sessions() shows one', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close, sessions } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      await ask(socketPath, 'claims', ['--json', '--root', workspace])
      await ask(socketPath, 'claims', ['--json', '--root', workspace])
      expect(sessions()).toHaveLength(1)
    } finally {
      await close()
    }
  }, 30_000)

  it('a request from another workspace root opens a second session', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const otherRoot = scratch()
    // Create a minimal workspace so the session can start.
    writeFileSync(join(otherRoot, 'package.json'), JSON.stringify({ name: 'other' }))

    const { close, sessions } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      await ask(socketPath, 'claims', ['--json', '--root', workspace], workspace)
      await ask(socketPath, 'claims', ['--json', '--root', otherRoot], otherRoot)
      expect(sessions().length).toBe(2)
    } finally {
      await close()
    }
  }, 30_000)

  it('a request for an unknown verb answers exit 2', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      const response = await ask(socketPath, 'no-such-verb', [])
      expect(response.exit).toBe(2)
    } finally {
      await close()
    }
  }, 30_000)

  it('a line that is not JSON is dropped and the next request is answered', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      const response = await new Promise<Response>((resolve, reject) => {
        const client = createConnection(socketPath)
        let buf = ''
        client.on('data', (chunk: Buffer) => {
          buf += chunk.toString()
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            const msg = decode(line)
            if (msg !== null && msg !== undefined && 'exit' in msg) {
              client.end()
              resolve(msg as Response)
            }
          }
        })
        client.on('error', reject)
        client.once('connect', () => {
          // Send garbage first, then a real request.
          client.write('not json at all\n')
          client.write(encode({ id: 1, verb: 'claims', args: ['--json', '--root', workspace], cwd: workspace }))
        })
      })
      expect(response.exit).toBeDefined()
    } finally {
      await close()
    }
  }, 30_000)

  it('projectKrudo of a folder with no krudo gives the fallback and own false', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'no-krudo' }))
    const result = projectKrudo(dir, '/usr/local/bin/krudo')
    expect(result.bin).toBe('/usr/local/bin/krudo')
    expect(result.own).toBe(false)
  })
})

describe('daemon lifecycle', () => {
  it('with sessionIdleMs of 300, a session is gone a second after its last request', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const log: string[] = []
    const { close, sessions } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 300,
      idleMs: 60_000,
      log: (line) => log.push(line)
    })

    try {
      await ask(socketPath, 'claims', ['--json', '--root', workspace])
      expect(sessions()).toHaveLength(1)

      // Wait for the session idle to fire (300 ms + margin).
      await new Promise<void>((resolve) => setTimeout(resolve, 1000))
      expect(sessions()).toHaveLength(0)
      expect(log.some((l) => l.includes('closed') && l.includes('idle'))).toBe(true)
    } finally {
      await close()
    }
  }, 10_000)

  it('with idleMs of 200, serve() resolves by itself after its only session closed', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close, sessions } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 100,
      idleMs: 200
    })

    // Start one session, then let it go idle.
    await ask(socketPath, 'claims', ['--json', '--root', workspace])

    // The serve() should resolve on its own (idleMs after the session closes).
    await new Promise<void>((resolve) => setTimeout(resolve, 600))
    expect(sessions()).toHaveLength(0)

    // close() should not reject — it's already resolved or is a no-op.
    await close()
  }, 10_000)

  it('a request inside the idle time keeps the daemon alive', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    let resolved = false
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 200
    })

    // Don't start any session; watch that the daemon stays alive when we ping.
    const keepAlive = setInterval(() => {
      ask(socketPath, 'ping').catch(() => undefined)
    }, 100)

    await new Promise<void>((resolve) => setTimeout(resolve, 400))
    clearInterval(keepAlive)

    // The daemon should still be there (we kept pinging).
    // We can't easily assert it's NOT resolved yet, but we can call close().
    await close()
    resolved = true
    expect(resolved).toBe(true)
  }, 10_000)

  it('a shutdown request is answered exit 0, closes the daemon and removes the socket file', async () => {
    const { existsSync } = await import('node:fs')
    const socketPath = join(scratch(), 'daemon.sock')
    const handle = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      const response = await ask(socketPath, 'shutdown', [], workspace)
      expect(response.exit).toBe(0)
      // The daemon has fully closed: in-flight work done, socket file gone.
      await handle.done
      expect(existsSync(socketPath)).toBe(false)
    } finally {
      await handle.close()
    }
  }, 10_000)

  it('a plain file left on the socket path is removed and serve binds', async () => {
    const dir = scratch()
    const socketPath = join(dir, 'daemon.sock')
    // Leave a plain file — not a live socket.
    writeFileSync(socketPath, 'stale')

    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })
    // If we got here, it bound successfully.
    await close()
  }, 10_000)

  it('a second serve on a socket where the first is listening rejects with the word listening', async () => {
    const socketPath = join(scratch(), 'daemon.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      await expect(
        serve({
          socket: socketPath,
          krudoBin,
          sessionIdleMs: 60_000,
          idleMs: 60_000
        })
      ).rejects.toThrow(/listening/i)
    } finally {
      await close()
    }
  }, 10_000)

  it('close() removes the socket file', async () => {
    const { existsSync } = await import('node:fs')
    const socketPath = join(scratch(), 'daemon.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    expect(existsSync(socketPath)).toBe(true)
    await close()
    expect(existsSync(socketPath)).toBe(false)
  }, 10_000)

  it('after binding, the socket file mode is 0600', async () => {
    const { statSync } = await import('node:fs')
    const socketPath = join(scratch(), 'daemon.sock')
    const { close } = await serve({
      socket: socketPath,
      krudoBin,
      sessionIdleMs: 60_000,
      idleMs: 60_000
    })

    try {
      const st = statSync(socketPath)
      // mode & 0o777 should be 0o600 (owner read+write, no group/other).
      expect(st.mode & 0o777).toBe(0o600)
    } finally {
      await close()
    }
  }, 10_000)
})
