import { createServer, createConnection } from 'node:net'
import { mkdirSync, existsSync, readFileSync, realpathSync, rmSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { Effect } from 'effect'
import { encode, decode, isRequest, type Request, type Response } from './daemon-protocol.js'
import { resolveWorkspace } from './workspace.js'

// ---------------------------------------------------------------------------
// Socket path
// ---------------------------------------------------------------------------

/**
 * The path to the daemon socket.
 * Uses KRUDO_SOCKET when set, otherwise daemon.sock under ~/.config/krudo.
 */
export const defaultSocket = (): string =>
  process.env['KRUDO_SOCKET'] ?? join(homedir(), '.config', 'krudo', 'daemon.sock')

// ---------------------------------------------------------------------------
// projectKrudo — find the krudo binary for a project
// ---------------------------------------------------------------------------

/** Result of {@link projectKrudo}: the binary to use and whether it is the project's own. */
export interface ProjectKrudo {
  /** Absolute path to the binary to use for this project's sessions. */
  readonly bin: string
  /** True when the binary was found in the project's own node_modules. */
  readonly own: boolean
}

/**
 * Finds the krudo binary to use for a session in `root`.
 * Tries to resolve `@krudo/cli/package.json` from the project's `node_modules`
 * and reads its `bin` field. Falls back to `fallback` with `own: false` when
 * that resolution fails or the project has no package.json.
 */
export const projectKrudo = (root: string, fallback: string): ProjectKrudo => {
  try {
    // Look for @krudo/cli in the project's own node_modules.
    const cliPkg = join(root, 'node_modules', '@krudo', 'cli', 'package.json')
    if (!existsSync(cliPkg)) return { bin: fallback, own: false }
    const pkg = JSON.parse(readFileSync(cliPkg, 'utf8')) as {
      bin?: Record<string, string> | string
    }
    const binMap = pkg.bin
    let binPath: string | undefined
    if (typeof binMap === 'string') {
      binPath = binMap
    } else if (typeof binMap === 'object' && binMap !== null) {
      binPath = binMap['krudo']
    }
    if (binPath === undefined) return { bin: fallback, own: false }
    const abs = resolve(join(root, 'node_modules', '@krudo', 'cli'), binPath)
    return { bin: abs, own: true }
  } catch {
    return { bin: fallback, own: false }
  }
}

// ---------------------------------------------------------------------------
// Session record
// ---------------------------------------------------------------------------

/** A running session managed by the daemon. */
interface SessionRecord {
  /** The workspace root this session serves. */
  readonly root: string
  /** The session process. */
  readonly child: ReturnType<typeof spawn>
  /** Pending requests waiting for a response from the session. */
  readonly pending: Map<number, (response: Response) => void>
  /** Time of the last request. Used for idle timeout. */
  lastActive: number
  /** Set when the session has ended (stdin closed or process exited). */
  ended: boolean
  /** The idle timeout handle. */
  idleTimer: ReturnType<typeof setTimeout> | undefined
}

// ---------------------------------------------------------------------------
// DaemonOptions
// ---------------------------------------------------------------------------

/** A simple clock, injectable for tests. */
export interface Clock {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h)
}

/** Options for {@link serve}. */
export interface DaemonOptions {
  /** The socket path. Default: {@link defaultSocket}. */
  readonly socket: string
  /** The fallback krudo binary (the one running now). */
  readonly krudoBin: string
  /** Close a session after this many ms of inactivity. Default: 15 minutes. */
  readonly sessionIdleMs?: number | undefined
  /** Exit after this many ms with no sessions. Default: 30 seconds. */
  readonly idleMs?: number | undefined
  /** Log function (a line to stderr). */
  readonly log?: ((line: string) => void) | undefined
  /** Replaceable clock for tests. */
  readonly clock?: Clock | undefined
}

// ---------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------

/** What {@link serve} resolves to. */
export interface ServeHandle {
  /** Stop the daemon: close all sessions, remove the socket, resolve when done. */
  close: () => Promise<void>
  /** Lists the open sessions. */
  sessions: () => ReadonlyArray<{ root: string; pid: number }>
  /**
   * Resolves when the daemon exits (whether via idle timeout or close()).
   * Used by `krudo up` to keep the process alive until the daemon is done.
   */
  done: Promise<void>
}

/**
 * Starts the daemon on the given socket. Each request is routed to the session
 * for the request's workspace root, started if necessary from the project's
 * own krudo binary.
 *
 * Rejects when another daemon is already listening on the socket.
 * Removes a leftover socket file (one with no process behind it) before binding.
 *
 * Resolves when the daemon goes idle (no sessions left for `idleMs`).
 */
export const serve = (options: DaemonOptions): Promise<ServeHandle> => {
  const {
    socket,
    krudoBin,
    sessionIdleMs = 15 * 60 * 1000,
    idleMs = 30_000,
    log = (): void => undefined,
    clock = realClock
  } = options

  // Recorded once so every ping can say which process answered and when it began.
  const startedAt = Date.now()

  return new Promise<ServeHandle>((resolveServe, rejectServe) => {
    const sessions = new Map<string, SessionRecord>()
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    // Resolves when the daemon is fully done (idle timeout or close()).
    let doneResolve: (() => void) | undefined
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })

    // -------------------------------------------------------------------------
    // Idle timer — exits when there are no sessions for idleMs
    // -------------------------------------------------------------------------

    const cancelIdle = (): void => {
      if (idleTimer !== undefined) {
        clock.clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }

    const scheduleIdle = (): void => {
      cancelIdle()
      idleTimer = clock.setTimeout(() => {
        log(`daemon: idle, exiting`)
        // close() will resolve the outer serve() promise.
        void doClose()
      }, idleMs)
    }

    // -------------------------------------------------------------------------
    // Session lifecycle
    // -------------------------------------------------------------------------

    const closeSession = (root: string, session: SessionRecord, reason: string): void => {
      if (session.ended) return
      session.ended = true
      if (session.idleTimer !== undefined) clock.clearTimeout(session.idleTimer)
      log(`daemon: session closed for ${root}: ${reason}`)
      // End stdin; give 2 s to clean up, then kill.
      try {
        session.child.stdin!.end()
      } catch {
        // Already closed.
      }
      const killTimer = clock.setTimeout(() => {
        try {
          session.child.kill()
        } catch {
          // Already dead.
        }
      }, 2000)
      session.child.once('close', () => {
        clock.clearTimeout(killTimer)
        // Reject any still-pending requests.
        for (const [, cb] of session.pending) {
          cb({ id: 0, exit: 1, result: {}, text: '', diagnostics: [`session closed: ${reason}`], cached: false })
        }
        session.pending.clear()
        sessions.delete(root)
        // After the last session closes, start the idle countdown.
        if (sessions.size === 0) scheduleIdle()
      })
    }

    const scheduleSessionIdle = (root: string, session: SessionRecord): void => {
      if (session.idleTimer !== undefined) clock.clearTimeout(session.idleTimer)
      // Only start the idle countdown when there are no pending requests.
      // A session with in-flight requests is never considered idle.
      if (session.pending.size > 0) return
      session.idleTimer = clock.setTimeout(() => {
        closeSession(root, session, 'idle')
      }, sessionIdleMs)
    }

    const getOrCreateSession = (root: string): SessionRecord => {
      const existing = sessions.get(root)
      if (existing !== undefined && !existing.ended) return existing

      const { bin } = projectKrudo(root, krudoBin)
      log(`daemon: starting session for ${root} (${bin})`)

      // Cancel the idle timer since we're starting a new session.
      cancelIdle()

      const child = spawn('node', [bin, 'daemon', 'up', '--session', root], {
        stdio: ['pipe', 'pipe', 'pipe']
      })

      const session: SessionRecord = {
        root,
        child,
        pending: new Map(),
        lastActive: clock.now(),
        ended: false,
        idleTimer: undefined
      }

      sessions.set(root, session)

      // Parse responses from the session's stdout.
      let buf = ''
      child.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString()
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          const msg = decode(line)
          if (msg === undefined || isRequest(msg)) continue
          const response = msg as Response
          const cb = session.pending.get(response.id)
          if (cb !== undefined) {
            session.pending.delete(response.id)
            cb(response)
          }
        }
      })

      // Log stderr from the session.
      child.stderr!.on('data', (chunk: Buffer) => {
        log(`session(${root}): ${chunk.toString().trimEnd()}`)
      })

      child.once('close', (code) => {
        log(`daemon: session process exited (${code}) for ${root}`)
        // Reject any pending requests.
        for (const [, cb] of session.pending) {
          cb({ id: 0, exit: 1, result: {}, text: '', diagnostics: ['session exited unexpectedly'], cached: false })
        }
        session.pending.clear()
        session.ended = true
        sessions.delete(root)
        if (sessions.size === 0) scheduleIdle()
      })

      scheduleSessionIdle(root, session)
      return session
    }

    // -------------------------------------------------------------------------
    // Request routing
    // -------------------------------------------------------------------------

    // Monotonically increasing id for outbound requests (the daemon renumbers
    // requests so that multiple clients sharing one session don't collide).
    let nextRequestId = 1

    const routeRequest = async (request: Request, respond: (r: Response) => void): Promise<void> => {
      let realCwd: string
      try {
        realCwd = realpathSync(request.cwd)
      } catch {
        realCwd = request.cwd
      }

      // Resolve the session root the way every command does: the krudo root
      // found from the request's directory. A session for the workspace root
      // would watch the wrong krudo/ folder when the commands run inside a
      // deeper project that uses krudo.
      let sessionRoot: string
      try {
        const ws = await Effect.runPromise(resolveWorkspace({ start: realCwd }))
        sessionRoot = ws.root
      } catch {
        sessionRoot = realCwd
      }

      const session = getOrCreateSession(sessionRoot)
      session.lastActive = clock.now()

      const outboundId = nextRequestId++
      session.pending.set(outboundId, (response) => {
        // Response arrived: the stdout handler already removed us from pending.
        // Now reset the idle timer — it only starts when no other requests remain.
        session.lastActive = clock.now()
        scheduleSessionIdle(sessionRoot, session)
        respond({ ...response, id: request.id })
      })

      // Schedule the idle timer now that we have added the pending entry.
      // With pending.size > 0, the timer will NOT start (it only runs when idle).
      // This call is here to cancel any existing idle timer that may be running
      // (e.g. from before this request arrived while the session was sitting idle).
      scheduleSessionIdle(sessionRoot, session)

      session.child.stdin!.write(
        encode({
          ...request,
          id: outboundId
        })
      )
    }

    // -------------------------------------------------------------------------
    // Check for a live daemon on the socket before binding
    // -------------------------------------------------------------------------

    const checkForLiveDaemon = (): Promise<boolean> =>
      new Promise((resolve) => {
        const client = createConnection(socket)
        let answered = false
        const timer = clock.setTimeout(() => {
          client.destroy()
          resolve(false)
        }, 300)
        client.once('connect', () => {
          client.write(encode({ id: 99999, verb: 'ping', args: [], cwd: process.cwd() }))
        })
        let buf = ''
        client.on('data', (chunk: Buffer) => {
          buf += chunk.toString()
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            const msg = decode(line)
            if (msg !== null && msg !== undefined && 'exit' in msg && (msg as any).result?.pong) {
              answered = true
              clock.clearTimeout(timer)
              client.destroy()
              resolve(true)
            }
          }
        })
        client.once('error', () => {
          clock.clearTimeout(timer)
          if (!answered) resolve(false)
        })
      })

    // -------------------------------------------------------------------------
    // Server
    // -------------------------------------------------------------------------

    const server = createServer()

    server.on('connection', (socket) => {
      let buf = ''
      socket.on('data', (chunk: Buffer) => {
        buf += chunk.toString()
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          const msg = decode(line)
          if (msg === undefined) {
            if (line.trim() !== '') log(`daemon: ignored non-request line`)
            continue
          }
          if (!isRequest(msg)) {
            log(`daemon: ignored non-request message`)
            continue
          }
          const request = msg as Request

          // ping is answered by the daemon itself, no session started.
          if (request.verb === 'ping') {
            socket.write(
              encode({
                id: request.id,
                exit: 0,
                result: { pong: true, pid: process.pid, startedAt } as PingResult,
                text: '',
                diagnostics: [],
                cached: false
              })
            )
            continue
          }

          // shutdown is answered by the daemon itself: the response goes out
          // first, then the daemon finishes in-flight work and closes, so the
          // client that asked to stop it still gets its answer.
          if (request.verb === 'shutdown') {
            socket.write(
              encode({ id: request.id, exit: 0, result: { bye: true }, text: '', diagnostics: [], cached: false })
            )
            void doClose()
            continue
          }

          routeRequest(request, (response) => {
            try {
              socket.write(encode(response))
            } catch {
              // Client disconnected before the response was ready.
            }
          }).catch(() => {
            // A request that could not be routed is answered as a failure, not dropped.
            socket.write(encode({ id: request.id, exit: 1, result: {}, text: '', diagnostics: [], cached: false }))
          })
        }
      })
      socket.on('error', () => {
        // Client disconnected; ignore.
      })
    })

    server.on('error', (err) => {
      rejectServe(new Error(`daemon: server error: ${err.message}`))
    })

    // -------------------------------------------------------------------------
    // close()
    // -------------------------------------------------------------------------

    const doClose = (): Promise<void> => {
      return new Promise<void>((resolveClose) => {
        cancelIdle()
        // Stop all sessions.
        const roots = [...sessions.keys()]
        for (const root of roots) {
          const s = sessions.get(root)
          if (s !== undefined) closeSession(root, s, 'daemon closing')
        }
        server.close(() => {
          // Remove the socket file.
          try {
            rmSync(socket)
          } catch {
            // May already be gone.
          }
          doneResolve?.()
          resolveClose()
        })
      })
    }

    // -------------------------------------------------------------------------
    // Bind
    // -------------------------------------------------------------------------

    const doBind = (): void => {
      // Ensure the socket directory exists, mode 0700.
      const dir = dirname(socket)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })

      server.listen(socket, () => {
        // Set socket to 0600 so only the owner can connect.
        try {
          chmodSync(socket, 0o600)
        } catch {
          // Best effort.
        }
        log(`daemon: listening on ${socket}`)
        // Start the idle timer — exits if nobody sends a request.
        scheduleIdle()

        const handle: ServeHandle = {
          close: doClose,
          done: donePromise,
          sessions: () => {
            const result: Array<{ root: string; pid: number }> = []
            for (const [root, s] of sessions) {
              if (!s.ended && s.child.pid !== undefined) {
                result.push({ root, pid: s.child.pid })
              }
            }
            return result
          }
        }
        resolveServe(handle)
      })
    }

    // Before binding, check if the socket exists.
    if (existsSync(socket)) {
      checkForLiveDaemon()
        .then((live) => {
          if (live) {
            rejectServe(new Error(`daemon: another daemon is already listening on ${socket}`))
          } else {
            // Leftover socket file — remove and bind.
            try {
              rmSync(socket)
            } catch {
              /* ignore */
            }
            doBind()
          }
        })
        .catch(rejectServe)
    } else {
      doBind()
    }
  })
}

// ---------------------------------------------------------------------------
// call — send one request to the daemon and await a response
// ---------------------------------------------------------------------------

/** The payload a daemon answers a ping with, so a client can tell which daemon replied. */
export interface PingResult {
  /** Always true; the marker both the daemon's checks and its clients narrow on. */
  readonly pong: true
  /** The process id of the daemon that answered. */
  readonly pid: number
  /** When the daemon started serving, as milliseconds since the epoch. */
  readonly startedAt: number
}

/** Options for {@link call}. */
export interface CallOptions {
  /** The socket path. Default: {@link defaultSocket}. */
  readonly socket?: string | undefined
  /** Time to wait for the connection to be established. Default: 300 ms. */
  readonly connectTimeoutMs?: number | undefined
  /** Time to wait for the response. Default: 10 minutes. */
  readonly timeoutMs?: number | undefined
}

/**
 * Sends one request to the daemon and resolves with the Response.
 * Rejects when nothing answers within `connectTimeoutMs`, or when the
 * answer does not arrive within `timeoutMs`.
 */
export const call = (request: Request, options: CallOptions = {}): Promise<Response> => {
  const { socket = defaultSocket(), connectTimeoutMs = 300, timeoutMs = 10 * 60 * 1000 } = options

  return new Promise<Response>((resolve, reject) => {
    const client = createConnection(socket)
    let answered = false

    const connectTimer = setTimeout(() => {
      if (!answered) {
        client.destroy()
        reject(new Error(`daemon: connection timed out on ${socket}`))
      }
    }, connectTimeoutMs)

    const responseTimer = setTimeout(() => {
      if (!answered) {
        client.destroy()
        reject(new Error(`daemon: response timed out for verb "${request.verb}"`))
      }
    }, timeoutMs)

    client.once('connect', () => {
      clearTimeout(connectTimer)
      client.write(encode(request))
    })

    let buf = ''
    client.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const msg = decode(line)
        if (msg !== undefined && 'exit' in msg) {
          answered = true
          clearTimeout(connectTimer)
          clearTimeout(responseTimer)
          client.end()
          resolve(msg as Response)
        }
      }
    })

    client.once('error', (err) => {
      clearTimeout(connectTimer)
      clearTimeout(responseTimer)
      if (!answered) reject(err)
    })

    client.once('close', () => {
      clearTimeout(connectTimer)
      clearTimeout(responseTimer)
      if (!answered) reject(new Error(`daemon: connection closed before response`))
    })
  })
}

// ---------------------------------------------------------------------------
// ensureDaemon — start the daemon if not running, wait for it to listen
// ---------------------------------------------------------------------------

/** Options for {@link ensureDaemon}. */
export interface EnsureDaemonOptions {
  /** The socket path. Default: {@link defaultSocket}. */
  readonly socket?: string | undefined
  /** The fallback krudo binary to start the daemon with. */
  readonly krudoBin: string
  /** How long to wait for the daemon to become ready. Default: 5 seconds. */
  readonly timeoutMs?: number | undefined
}

/**
 * Ensures a daemon is listening on the socket. Starts one when it is not.
 * Returns true when the daemon is (or became) ready, false when it failed to start.
 * Never throws.
 */
export const ensureDaemon = async (options: EnsureDaemonOptions): Promise<boolean> => {
  const { socket = defaultSocket(), krudoBin, timeoutMs = 5000 } = options

  // First check: is a daemon already there?
  try {
    const response = await call(
      { id: 1, verb: 'ping', args: [], cwd: process.cwd() },
      {
        socket,
        connectTimeoutMs: 300,
        timeoutMs: 300
      }
    )
    if ((response.result as any)?.pong === true) return true
  } catch {
    // Not listening — fall through to start one.
  }

  // Start a daemon in the background (detached, with output ignored).
  const child = spawn('node', [krudoBin, 'daemon', 'up'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, KRUDO_SOCKET: socket }
  })
  child.unref()

  // Poll with ping until the daemon answers or we time out.
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    try {
      const response = await call(
        { id: 1, verb: 'ping', args: [], cwd: process.cwd() },
        {
          socket,
          connectTimeoutMs: 300,
          timeoutMs: 300
        }
      )
      if ((response.result as any)?.pong === true) return true
    } catch {
      // Not ready yet.
    }
  }

  return false
}
