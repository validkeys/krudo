import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { claimFiles, resolveWorkspace } from './workspace.js'
import { runEffect } from './command.js'
import { encode, decode, isRequest } from './daemon-protocol.js'
import { agentDoorContext } from './agree.js'
import { verbs } from './index.js'
import { UsageError } from './command.js'
import { closeAllSessionMemories } from './roleport.js'
import { closeAllSessionSources } from './sources.js'
import { canonical, headSha } from './gitrev.js'
import { inFlightRegistry } from './generate.js'

// ---------------------------------------------------------------------------
// Session options
// ---------------------------------------------------------------------------

/** Options for a session that serves one project's verbs over stdio. */
export interface SessionOptions {
  /** The workspace root to serve. */
  readonly root: string
  /** Readable stream to read requests from. */
  readonly input: Readable
  /** Writable stream to write responses to. */
  readonly output: Writable
  /** Optional log function (a line to stderr). */
  readonly log?: ((line: string) => void) | undefined
}

// ---------------------------------------------------------------------------
// Signature — detects file changes
// ---------------------------------------------------------------------------

/**
 * Returns a string that captures the paths, sizes and modification times of
 * every claim file and every file under krudo/ in the workspace root.
 * When it changes, the session should restart after answering the current request.
 */
export const signature = async (root: string): Promise<string> => {
  const parts: string[] = []

  // Claim files from the workspace.
  try {
    const ws = await runEffect(resolveWorkspace({ root }))
    for (const pkg of ws.packages) {
      const files = await runEffect(claimFiles(pkg.path))
      for (const file of files) {
        try {
          const st = statSync(file)
          parts.push(`${file}:${st.size}:${st.mtimeMs}`)
        } catch {
          // A file that disappeared is recorded as gone.
          parts.push(`${file}:gone`)
        }
      }
    }
  } catch {
    // A workspace that cannot be read gives an empty signature; next time it may be readable.
  }

  // Files under krudo/ in the root (config and state live here).
  const krudoDir = join(root, 'krudo')
  const visitKrudo = (dir: string): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          // Skip evidence; it changes on every run and is not a claim source.
          if (entry.name !== 'evidence') visitKrudo(full)
        } else if (entry.isFile()) {
          try {
            const st = statSync(full)
            parts.push(`${full}:${st.size}:${st.mtimeMs}`)
          } catch {
            parts.push(`${full}:gone`)
          }
        }
      }
    } catch {
      // krudo/ does not exist in some workspaces, that's fine.
    }
  }
  visitKrudo(krudoDir)

  // HEAD moves on a branch switch or a new commit, which means the checkout
  // the sources were started for is gone, so it belongs to the signature.
  const head = headSha(root)
  parts.push(`head:${head ?? 'none'}`)

  return parts.sort().join('\n')
}

// ---------------------------------------------------------------------------
// runSession
// ---------------------------------------------------------------------------

/**
 * Runs one project's verbs over a pair of streams.
 * Sets KRUDO_SESSION=1 so verbs know they are inside a session and will not
 * try to call back into the daemon.
 *
 * Returns when the input stream ends.
 */
export const runSession = (options: SessionOptions): Promise<void> => {
  const { root, input, output, log } = options

  // Prevent a session from routing back to the daemon.
  process.env['KRUDO_SESSION'] = '1'

  // The session identity is the session root, canonicalised the way the repo
  // names folders, so sources opened for the session key on one name for its life.
  const sessionId = canonical(root)
  process.env['KRUDO_SESSION_ID'] = sessionId

  // The concurrency budget: at most two verb runs at a time per session.
  const MAX_CONCURRENT = 2
  let inFlight = 0
  const queue: Array<() => void> = []

  // The last signature we computed, to detect file changes.
  let lastSignature: string | undefined

  // Set to true once the session decides to wind down (signature changed).
  let sessionEnded = false

  // ---------------------------------------------------------------------------
  // Concurrency helpers
  // ---------------------------------------------------------------------------

  const acquire = (): Promise<void> => {
    if (inFlight < MAX_CONCURRENT) {
      inFlight++
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => queue.push(resolve))
  }

  const release = (): void => {
    const next = queue.shift()
    if (next !== undefined) {
      next()
    } else {
      inFlight--
    }
  }

  // ---------------------------------------------------------------------------
  // Signature check — always runs before the verb, in dispatch order
  // ---------------------------------------------------------------------------

  /**
   * Compares the current signature against the previous one.
   * Returns whether the files changed and whether this was a warm hit.
   * Must be called in request-dispatch order (not in parallel), because the
   * comparison is against the last signature set by any earlier request.
   */
  const advanceSignature = async (): Promise<{ changed: boolean; cached: boolean }> => {
    const sig = await signature(root)
    const isFirst = lastSignature === undefined
    const changed = !isFirst && sig !== lastSignature
    // A warm cache hit: not the first request and nothing changed.
    const cached = !isFirst && !changed
    lastSignature = sig
    return { changed, cached }
  }

  // ---------------------------------------------------------------------------
  // Request handler
  // ---------------------------------------------------------------------------

  /**
   * All work for one line read from the input. Each request is handled in
   * two phases:
   *   1. Signature check (sequential, runs for every line in read order).
   *   2. Verb execution (concurrent, up to MAX_CONCURRENT at a time).
   */
  const handleLine = async (line: string, sigInfo: { changed: boolean; cached: boolean }): Promise<void> => {
    const message = decode(line)
    if (message === undefined || !isRequest(message)) {
      if (line.trim() !== '') log?.(`session: ignored non-request line`)
      return
    }

    const request = message

    await acquire()

    const run = async (): Promise<void> => {
      const verb = verbs[request.verb]
      let exit: 0 | 1 | 2
      let result: unknown
      let text: string
      let diagnostics: string[]

      if (verb === undefined) {
        exit = 2
        result = {}
        text = ''
        diagnostics = [`session: unknown verb "${request.verb}"`]
      } else {
        try {
          // The session never puts a question to the user, so it does not
          // take a claimed elicitation on its word.
          const context = agentDoorContext(request.context)
          const verbResult = await verb.run(request.args, request.cwd, context)
          exit = verbResult.exit
          result = verbResult.result
          text = verbResult.text
          diagnostics = [...verbResult.diagnostics]
        } catch (error) {
          if (error instanceof UsageError) {
            exit = 2
            result = {}
            text = ''
            diagnostics = [error.message]
          } else {
            exit = 1
            result = {}
            text = ''
            const msg = error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)
            diagnostics = [msg]
          }
        }
      }

      output.write(
        encode({
          id: request.id,
          exit,
          result,
          text,
          diagnostics,
          cached: sigInfo.cached
        })
      )

      if (sigInfo.changed && !sessionEnded) {
        log?.(`session: files changed, session will end after this request`)
        sessionEnded = true
        // The checkout moved, so the sources opened for this session are closed
        // for its id; a throw is logged, not raised — the response was already written.
        try {
          await closeAllSessionSources(sessionId)
        } catch (error) {
          log?.(`session: closing sources failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    try {
      await run()
    } finally {
      release()
    }
  }

  // ---------------------------------------------------------------------------
  // Stream reader — processes lines one by one, keeping dispatch order
  // ---------------------------------------------------------------------------

  return new Promise<void>((resolve) => {
    let buffer = ''

    // We use a serial pipeline so that signature checks are in read order:
    // each line's work is chained onto the previous line's promise.
    let chain: Promise<void> = Promise.resolve()

    const processLine = (line: string): void => {
      // Compute the signature check for this line sequentially (chained), then
      // launch the verb (which may run concurrently with other verbs).
      chain = chain.then(() => advanceSignature()).then((sigInfo) => handleLine(line, sigInfo))
    }

    input.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) processLine(line)
    })

    input.on('end', () => {
      if (buffer.trim() !== '') processLine(buffer)
      chain.then(async () => {
        // Wait for any in-flight generate work to finish before ending.
        const inFlight = [...inFlightRegistry.values()]
        if (inFlight.length > 0) {
          log?.(`session: waiting for ${inFlight.length} in-flight generate work to finish`)
          await Promise.allSettled(inFlight)
        }
        // Sources close first so no in-flight source call outlives the output stream. A close that
        // gives up waiting is logged, not raised: the responses are written, and the client must
        // always see the output end.
        try {
          await closeAllSessionSources(sessionId)
        } catch (error) {
          log?.(`session: ${error instanceof Error ? error.message : String(error)}`)
        }
        output.end()
        // Close all session memories before the session resolves.
        closeAllSessionMemories().then(() => resolve(), resolve)
      }, resolve)
    })
  })
}
