import { parseArgs } from 'node:util'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Command } from './command.js'
import { UsageError } from './command.js'
import { runSession } from './session.js'
import { serve, defaultSocket } from './daemon.js'
import { runningHost } from './hosts.js'

/** The `krudo up` command — runs the daemon or hosts a session. */
export const up: Command = {
  name: 'up',
  summary: 'Run the daemon in the foreground, or host a session for one project',

  help: `krudo daemon up: run the daemon in the foreground

The daemon keeps one session per project warm so claim files stay imported,
and it starts sessions on demand. It binds a socket in ~/.config/krudo/ that
only your user can open (mode 0600). The first krudo command that needs it
starts one automatically in the background. It exits when no session has been
active for thirty seconds.

CI never starts one (CI is set) and KRUDO_DAEMON=off disables routing through it.
Set KRUDO_SOCKET to a path to override the default socket location.

Usage:
  krudo daemon up

Options:
  -h, --help     Show what this command does

The daemon serves every project on this machine; there is no per-project root
to name, so up takes no --root. A project's session starts from that project's
own node_modules when the first command needs it.

Internals:
  --session <dir>   Host one session for the project at <dir> over stdio.
                    This flag is not for typing; the daemon starts sessions this way.
                    <dir> is a path relative to the current directory.

Exit codes: 0 when the daemon or session exits cleanly, 1 when another daemon is
already listening or the socket cannot be bound, 2 for a usage error.

Example:
  $ krudo daemon up
  [starts the daemon on ~/.config/krudo/daemon.sock, logs events to stderr]`,

  main: async (args, cwd) => {
    const { values } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: false,
          options: {
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            session: { type: 'string' }
          }
        })
      } catch (e) {
        throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
      }
    })()

    const sessionDir = values.session as string | undefined

    if (sessionDir !== undefined) {
      // --session <dir>: host one session for that folder over stdio.
      const root = resolve(cwd, sessionDir)
      await runSession({
        root,
        input: process.stdin,
        output: process.stdout,
        log: (line) => process.stderr.write(line + '\n')
      })
      return 0
    }

    // Guard: refuse the default socket when running inside an agent host or
    // CI and KRUDO_SOCKET is not explicitly set, so an agent can never bind
    // the user's own ~/.config/krudo/daemon.sock. The --session block above
    // returns over stdio before reaching this point — it never needs a
    // socket — so --session is unaffected. This guard must stay above
    // `const socket = defaultSocket()`.
    if (
      process.env['KRUDO_SOCKET'] === undefined &&
      (runningHost() !== undefined || process.env['CI'] !== undefined)
    ) {
      process.stderr.write(
        `krudo: a daemon started by an agent or in CI must use an explicit socket path.\n` +
          `Set KRUDO_SOCKET before running krudo daemon up, for example:\n` +
          `  export KRUDO_SOCKET=$(mktemp -u /tmp/krudo-$$.sock)\n` +
          `  krudo daemon up\n`
      )
      return 2
    }

    // No --session: run the daemon in the foreground.
    // The binary to use for sessions is this process's own script.
    const krudoBin = process.argv[1] ?? join(dirname(fileURLToPath(import.meta.url)), '../bin/krudo.mjs')
    const socket = defaultSocket()
    const log = (line: string): void => {
      process.stderr.write(`[${new Date().toISOString()}] ${line}\n`)
    }

    // Register signal handlers before binding so we always clean up.
    let daemonHandle: Awaited<ReturnType<typeof serve>> | undefined
    let cleanedUp = false

    const shutdown = (): void => {
      if (cleanedUp) return
      cleanedUp = true
      if (daemonHandle !== undefined) {
        const h = daemonHandle
        daemonHandle = undefined
        h.close().then(
          () => process.exit(0),
          () => process.exit(0)
        )
      } else {
        process.exit(0)
      }
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)

    try {
      daemonHandle = await serve({
        socket,
        krudoBin,
        log
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      process.stderr.write(`krudo: ${msg}\n`)
      return 1
    }

    // The daemon is running. Wait until it exits (via idle or a signal).
    await daemonHandle.done

    // Clean up signal handlers now that the daemon has closed.
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)

    return 0
  }
}
