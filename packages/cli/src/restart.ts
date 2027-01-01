import { parseArgs } from 'node:util'
import { existsSync, rmSync } from 'node:fs'
import type { Command } from './command.js'
import { err, out, UsageError } from './command.js'
import { call, defaultSocket, ensureDaemon, type PingResult } from './daemon.js'

/** The `krudo daemon restart` command — stops the daemon and starts a fresh one. */
export const restart: Command = {
  name: 'restart',
  summary: 'Restart the daemon so source changes take effect',

  help: `krudo daemon restart: stop the daemon and start a fresh one

A daemon keeps serving with the code it loaded when it started, so source
changes do not take effect until it exits. restart sends the shutdown verb
to the daemon on the socket, waits for the socket to die, and starts a
fresh daemon in the background on the same socket.

When no daemon is running, restart removes any socket file left behind by
a daemon that died hard and starts a fresh daemon anyway, so the command
always leaves a daemon listening on the socket.

Usage:
  krudo daemon restart

Options:
  -h, --help     Show what this command does
  --json         Print JSON instead of text

Internals:
  --bin <path>   Start the fresh daemon from this binary.
                 This flag is not for typing; restart uses the binary of
                 the krudo command you ran, the same fallback the router
                 uses. <path> is a path to that binary's entry script.

Exit codes: 0 when a fresh daemon is listening, 1 when it could not be
started, 2 for a usage error.

Example:
  $ krudo daemon restart
  daemon restarted on ~/.config/krudo/daemon.sock (was pid 4211), a fresh daemon is listening`,

  main: async (args) => {
    const { values } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: false,
          options: {
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            bin: { type: 'string' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    if (values.help === true) {
      out(restart.help)
      return 0
    }

    const socket = defaultSocket()
    // The binary for the fresh daemon: --bin, else this process's own script —
    // the same fallback route() uses.
    const krudoBin = (values.bin as string | undefined) ?? process.argv[1] ?? 'krudo'
    const asJson = values.json === true

    // Is a daemon listening right now?
    let previousPid: number | undefined
    let previousStartedAt: number | undefined
    try {
      const response = await call(
        { id: 1, verb: 'ping', args: [], cwd: process.cwd() },
        { socket, connectTimeoutMs: 300, timeoutMs: 300 }
      )
      const result = response.result as PingResult | undefined
      if (result?.pong === true) {
        previousPid = result.pid
        previousStartedAt = result.startedAt
      }
    } catch {
      // Nothing answered: no daemon is running.
    }

    // No daemon: clean a stale socket file — one left by a daemon that died
    // hard — out of the way, start a fresh one, and report. There is nothing
    // running to shut down.
    if (previousPid === undefined) {
      if (existsSync(socket)) {
        try {
          rmSync(socket)
        } catch {
          // Another process removed it first; nothing to clean.
        }
      }
      const ready = await ensureDaemon({ socket, krudoBin })
      if (!ready) {
        err(`krudo: daemon restart failed: no daemon is listening on ${socket} (bin: ${krudoBin})`)
        return 1
      }
      if (asJson) out(JSON.stringify({ restarted: true, socket, previousPid }))
      else out(`daemon restarted on ${socket}: none was running, a fresh daemon is listening`)
      return 0
    }

    // Ask the daemon to shut down. The answer goes out first, then the
    // daemon closes; a failure here is fine, the poll below decides.
    try {
      await call(
        { id: 2, verb: 'shutdown', args: [], cwd: process.cwd() },
        { socket, connectTimeoutMs: 300, timeoutMs: 3000 }
      )
    } catch {
      // The daemon may have died before it could answer.
    }

    // Poll until the socket is dead — a ping that rejects means the old
    // daemon has stopped listening. Mirror ensureDaemon's loop.
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      try {
        await call(
          { id: 3, verb: 'ping', args: [], cwd: process.cwd() },
          { socket, connectTimeoutMs: 300, timeoutMs: 300 }
        )
      } catch {
        break
      }
    }
    // An old daemon that survived the cap still holds the socket, and
    // ensureDaemon below refuses to double-bind — reported as a failure.

    // Start a fresh daemon and wait for it to listen.
    const ready = await ensureDaemon({ socket, krudoBin })
    if (!ready) {
      err(`krudo: daemon restart failed: no daemon came up on ${socket} within 5 s (bin: ${krudoBin})`)
      return 1
    }

    if (asJson) {
      out(JSON.stringify({ restarted: true, socket, previousPid }))
    } else {
      const since = previousStartedAt !== undefined ? new Date(previousStartedAt).toISOString() : 'unknown'
      out(`daemon restarted on ${socket} (was pid ${previousPid} since ${since}), a fresh daemon is listening`)
    }
    return 0
  }
}
