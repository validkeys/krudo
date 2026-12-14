import { Effect } from 'effect'
import { ask } from '@krudo/ai'
import type { ModelPort, ModelRequest } from '@krudo/agents'
import { openMemory, type Memory } from './memory.js'
import { gitRemote, gitCommonDir, repositoryKey, memoryFile } from './repoid.js'

// ---------------------------------------------------------------------------
// modelPort — the real ModelPort for packages/cli
// ---------------------------------------------------------------------------

/**
 * The real ModelPort. Bridges packages/agents to packages/ai.
 *
 * Every role generates with the default model: the decision model only
 * decides, and a model that only decides cannot write. The one question put to
 * the decision model goes through `decide`, not through this port. This is the
 * only place packages/cli joins packages/agents to packages/ai.
 */
export const modelPort: ModelPort = {
  ask: (request: ModelRequest) =>
    Effect.gen(function* () {
      const result = yield* ask({
        model: 'default',
        instructions: '',
        prompt: request.prompt,
        schema: request.schema
      }).pipe(
        Effect.mapError((e) => {
          // ModelError is a tagged error with a `message` string field.
          const msg =
            typeof e === 'object' && e !== null && 'message' in e
              ? String((e as { message: unknown }).message)
              : String(e)
          return new Error(msg)
        })
      )
      return result
    })
}

// ---------------------------------------------------------------------------
// Session-scoped memory
// ---------------------------------------------------------------------------

// One Memory per project root, kept for the life of the session.
// Outside a session, each call opens its own Memory and closes it after.
const _sessionMemory = new Map<string, Memory>()

/**
 * Returns the Memory for the given project root.
 *
 * Inside a session (`KRUDO_SESSION=1`) the Memory is opened once and kept
 * until the session ends. The daemon closes it via `closeSessionMemory` when
 * the session ends. Anywhere else the caller is responsible for closing it
 * after use.
 *
 * Two worktrees of one repository share one file: the tool takes a lock on
 * its writes and the rank file has its own lock, so entries are never lost.
 */
export const memoryOf = async (root: string): Promise<Memory> => {
  const isSession = process.env['KRUDO_SESSION'] === '1'

  if (isSession) {
    const cached = _sessionMemory.get(root)
    if (cached !== undefined) return cached
  }

  // Resolve the repository key from git.
  const remote = await Effect.runPromise(gitRemote(root))
  const commonDir = await Effect.runPromise(gitCommonDir(root))
  const key = repositoryKey(remote, commonDir)
  const file = memoryFile(key)

  const memory = await openMemory({ file })

  if (isSession) {
    _sessionMemory.set(root, memory)
  }

  return memory
}

/**
 * Closes and removes the session memory for a project root.
 *
 * Called by the session host when the session ends (gracefully or otherwise),
 * so the memory server child process is cleaned up.
 */
export const closeSessionMemory = async (root: string): Promise<void> => {
  const memory = _sessionMemory.get(root)
  if (memory === undefined) return
  _sessionMemory.delete(root)
  await memory.close()
}

/**
 * Closes all session memories. Used when the session ends entirely.
 */
export const closeAllSessionMemories = async (): Promise<void> => {
  const roots = [..._sessionMemory.keys()]
  for (const root of roots) {
    await closeSessionMemory(root)
  }
}
