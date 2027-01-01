import { mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const here = import.meta.dirname
const krudoBin = join(here, '../bin/krudo.mjs')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-up-')))
  dirs.push(dir)
  return dir
}

describe('krudo up', () => {
  it('krudo up --help exits 0 and its text names the socket folder, the socket mode and KRUDO_DAEMON', async () => {
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
      const child = spawn('node', [krudoBin, 'daemon', 'up', '--help'], { stdio: 'pipe' })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString()
      })
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString()
      })
      child.on('close', (code) => resolve({ stdout, stderr, code }))
    })

    expect(result.code).toBe(0)
    const text = result.stdout + result.stderr
    expect(text).toMatch(/\.config\/krudo/i)
    expect(text).toMatch(/0600/i)
    expect(text).toMatch(/KRUDO_DAEMON/i)
  })

  it('spawned with KRUDO_SOCKET: socket appears, stderr says listening, SIGTERM exits 0 and socket is gone', async () => {
    const socketPath = join(scratch(), 'daemon.sock')

    const child = spawn('node', [krudoBin, 'daemon', 'up'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, KRUDO_SOCKET: socketPath }
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString()
    })

    // Wait for the socket to appear and for the daemon to say it is listening (up to 10 s).
    // The socket file exists a moment before the log line is written, so both are waited for.
    const socketAppeared = await new Promise<boolean>((resolve) => {
      const start = Date.now()
      const check = (): void => {
        if (existsSync(socketPath) && stderr.includes('listening')) {
          resolve(true)
          return
        }
        if (Date.now() - start > 10_000) {
          resolve(false)
          return
        }
        setTimeout(check, 100)
      }
      check()
    })
    expect(socketAppeared).toBe(true)
    expect(stderr).toContain('listening')

    // Send SIGTERM and wait for the process to exit.
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('close', resolve)
      child.kill('SIGTERM')
    })
    expect(exitCode).toBe(0)
    expect(existsSync(socketPath)).toBe(false)
    expect(stdout).toBe('')
  }, 20_000)

  it('a second krudo up on a socket where the first is listening exits 1 and says another daemon is listening', async () => {
    const socketPath = join(scratch(), 'daemon.sock')

    const first = spawn('node', [krudoBin, 'daemon', 'up'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, KRUDO_SOCKET: socketPath }
    })

    // Wait for the first daemon to be ready.
    await new Promise<void>((resolve) => {
      const start = Date.now()
      const check = (): void => {
        if (existsSync(socketPath)) {
          resolve()
          return
        }
        if (Date.now() - start > 10_000) {
          resolve()
          return
        }
        setTimeout(check, 100)
      }
      check()
    })

    // Try to start a second one.
    const second = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
      const child = spawn('node', [krudoBin, 'daemon', 'up'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, KRUDO_SOCKET: socketPath }
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString()
      })
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString()
      })
      child.on('close', (code) => resolve({ stdout, stderr, code }))
    })

    expect(second.code).toBe(1)
    expect(second.stderr.toLowerCase()).toMatch(/listening/)

    // Clean up the first.
    first.kill('SIGTERM')
    await new Promise<void>((resolve) => first.on('close', () => resolve()))
  }, 20_000)

  it('stdout stays empty the whole time', async () => {
    const socketPath = join(scratch(), 'daemon.sock')

    const child = spawn('node', [krudoBin, 'daemon', 'up'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, KRUDO_SOCKET: socketPath }
    })

    let stdout = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
    })

    // Wait for socket.
    await new Promise<void>((resolve) => {
      const start = Date.now()
      const check = (): void => {
        if (existsSync(socketPath)) {
          resolve()
          return
        }
        if (Date.now() - start > 10_000) {
          resolve()
          return
        }
        setTimeout(check, 100)
      }
      check()
    })

    child.kill('SIGTERM')
    await new Promise<void>((resolve) => child.on('close', () => resolve()))

    expect(stdout).toBe('')
  }, 20_000)

  it('with an agent marker set and no KRUDO_SOCKET, daemon up exits 2 and names KRUDO_SOCKET', () => {
    // Copy the parent env, remove KRUDO_SOCKET so it is genuinely absent,
    // then set the agent marker. Plain delete avoids an unused-var under
    // oxlint --deny-warnings.
    const env = { ...process.env }
    delete env['KRUDO_SOCKET']
    env['CLAUDECODE'] = '1'

    const child = spawnSync(process.execPath, [krudoBin, 'daemon', 'up'], {
      encoding: 'utf8',
      env,
      timeout: 5000
    })
    expect(child.status).toBe(2)
    expect(child.stderr).toContain('KRUDO_SOCKET')
  })

  it('daemon up --session <dir> in an agent env works without KRUDO_SOCKET', async () => {
    // The --session path hosts a session over stdio and never binds a
    // socket, so even with CLAUDECODE set and no KRUDO_SOCKET it must not
    // exit 2. This test pins the guard's placement BELOW the --session
    // early return in up.ts.
    const env = { ...process.env }
    delete env['KRUDO_SOCKET']
    env['CLAUDECODE'] = '1'

    const child = spawn(process.execPath, [krudoBin, 'daemon', 'up', '--session', scratch()], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    })
    child.stdin?.end()
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve))
    expect(code).toBe(0)
  }, 10_000)
})

describe('krudo daemon restart', () => {
  /** Spawns the real binary with args and collects stdout, stderr and the exit code. */
  const krudo = async (args: ReadonlyArray<string>): Promise<{ stdout: string; stderr: string; code: number | null }> =>
    new Promise((resolve) => {
      const child = spawn('node', [krudoBin, ...args], { stdio: 'pipe' })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString()
      })
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString()
      })
      child.on('close', (code) => resolve({ stdout, stderr, code }))
    })

  it('krudo daemon restart --help exits 0 and names the shutdown verb and the socket', async () => {
    const result = await krudo(['daemon', 'restart', '--help'])
    expect(result.code).toBe(0)
    const text = result.stdout + result.stderr
    expect(text).toContain('shutdown')
    expect(text).toMatch(/socket/i)
  })

  it('the main help lists krudo daemon restart', async () => {
    const result = await krudo(['--help'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('krudo daemon restart')
  })
})
