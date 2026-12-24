import { mkdirSync, openSync, closeSync, renameSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The kind of thing being remembered. */
export type MemoryKind = 'lesson' | 'proposal' | 'finding' | 'report-card' | 'fact'

/** A piece of information to store in the knowledge graph. */
export interface MemoryEntry {
  /** The category of this memory. */
  readonly kind: MemoryKind
  /** The body of the memory, as a human-readable string. */
  readonly text: string
  /** Free-form tags for filtering on recall. */
  readonly tags: ReadonlyArray<string>
}

/** A hit returned by recall. */
export interface MemoryHit {
  /** The entry that matched. */
  readonly entry: MemoryEntry
  /** ISO timestamp when the entry was saved. */
  readonly savedAt: string
  /** How many times this entry has been returned by a recall. */
  readonly useCount: number
}

/** The operations krudo exposes on the memory. There is no delete. */
export interface Memory {
  /** Store a new entry in the knowledge graph. */
  remember(entry: MemoryEntry): Promise<void>
  /** Find entries matching the query. Optionally filtered by tags. */
  recall(query: string, options: { tags?: ReadonlyArray<string>; limit?: number }): Promise<ReadonlyArray<MemoryHit>>
  /** Stop the child process. Resolves when the process has exited. */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// Entity encoding
// ---------------------------------------------------------------------------

// Entities are stored as krudo-<kind>/<timestamp>-<seq>-<rand>/[tag1,tag2]
// The first observation holds the text.
// The entity name encodes the kind and tags so search_nodes can filter by them
// without loading observations.

const ENTITY_PREFIX = 'krudo-'

// A counter per process so two synchronous calls get different names even when
// Date.now() gives the same millisecond.
let _counter = 0

/** Encodes a MemoryEntry as an entity name. Each call gets a unique identity. */
const encodeEntityName = (entry: MemoryEntry): string => {
  const tagPart = entry.tags.length > 0 ? `[${entry.tags.join(',')}]` : '[]'
  // High-resolution timestamp plus a process-local counter ensures two
  // synchronous calls never produce the same name.
  const ts = Date.now()
  const seq = ++_counter
  const rand = Math.floor(Math.random() * 0xffff)
    .toString(16)
    .padStart(4, '0')
  return `${ENTITY_PREFIX}${entry.kind}/${ts}-${seq}-${rand}/${tagPart}`
}

/**
 * Reads a MemoryEntry back from an entity: one `search_nodes` returned, or
 * one line of the memory file `krudo recall search` reads as a file.
 */
export const decodeEntity = (entity: {
  name: string
  entityType: string
  observations: string[]
}): MemoryEntry | undefined => {
  // Name format: krudo-<kind>/<ts>-<seq>-<rand>/[tag1,tag2]
  const match = /^krudo-([^/]+)\/(\d+)-\d+-[0-9a-f]+\/\[([^\]]*)\]$/.exec(entity.name)
  if (!match) return undefined
  const kind = match[1] as MemoryKind
  const tags = match[3] ? match[3]!.split(',').filter(Boolean) : []
  // The first observation is the text.
  const text = entity.observations[0] ?? ''
  return { kind, text, tags }
}

/** Extracts the ms timestamp from an entity name for ordering. */
const timestampFromName = (name: string): number => {
  const match = /^krudo-[^/]+\/(\d+)-/.exec(name)
  return match ? parseInt(match[1]!, 10) : 0
}

/** Extracts the saved ISO timestamp from an entity name. */
export const savedAtFromName = (name: string): string => new Date(timestampFromName(name)).toISOString()

// ---------------------------------------------------------------------------
// Rank file
// ---------------------------------------------------------------------------

/** One row in the rank file. */
interface RankEntry {
  /** How many times this entity was returned by a recall. */
  useCount: number
  /** Unix ms timestamp of the last time it was returned. */
  lastUsedAt: number
}

/** The whole rank file: entity name → rank entry. */
type RankFile = Record<string, RankEntry>

/** Reads the rank file, returning an empty rank on any error. */
const readRank = (rankPath: string): RankFile => {
  try {
    const raw = readFileSync(rankPath, 'utf8')
    return JSON.parse(raw) as RankFile
  } catch {
    // A missing or corrupt rank file is an empty rank, never a crash.
    return {}
  }
}

/**
 * Writes the rank file atomically while holding a lock.
 *
 * Uses exclusive file creation (`O_EXCL`) as the lock primitive — POSIX
 * local filesystems guarantee this is atomic. Waits up to 2 seconds for the
 * lock, then gives up silently rather than crashing.
 *
 * The rank file is written whole, to a temporary file first, then renamed
 * over the target so a mid-write crash leaves the previous file intact.
 */
const writeRankAtomic = (rankPath: string, rank: RankFile): void => {
  const lockPath = `${rankPath}.lock`
  const tmpPath = `${rankPath}.tmp.${process.pid}.${Date.now()}`
  const deadline = Date.now() + 2000

  // Acquire an exclusive lock using O_EXCL (atomic on POSIX local filesystems).
  let fd: number | undefined
  while (Date.now() < deadline) {
    try {
      fd = openSync(lockPath, 'wx') // O_WRONLY | O_CREAT | O_EXCL
      break
    } catch {
      // Lock is held; spin-wait briefly and retry.
      const wait = 20 + Math.floor(Math.random() * 30)
      const end = Date.now() + wait
      while (Date.now() < end) {
        /* busy-wait */
      }
    }
  }

  if (fd === undefined) {
    // Could not acquire the lock in time; skip the rank update rather than crash.
    return
  }

  try {
    // Write the new rank to a temporary file, then rename it over the rank file.
    writeFileSync(tmpPath, JSON.stringify(rank, null, 2))
    renameSync(tmpPath, rankPath)
  } finally {
    // Always release the lock, regardless of success or failure.
    closeSync(fd)
    try {
      unlinkSync(lockPath)
    } catch {
      /* ignore if already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// openMemory
// ---------------------------------------------------------------------------

/** Options for openMemory. */
export interface OpenMemoryOptions {
  /** Absolute path to the JSONL memory file. The containing directory is created if absent. */
  file: string
}

/**
 * Opens a connection to the bundled memory tool.
 *
 * Starts `mcp-server-memory` as a child process, connecting via the v2 MCP
 * client over stdio. The folder containing `file` is created when missing,
 * because the tool creates the file but not the folders above it.
 *
 * Multiple Memory instances may point at the same file: the tool serialises
 * writes with a lock file, so concurrent remembers from two worktrees of one
 * repository all land. The rank file uses the same atomic rename + lock
 * pattern for concurrent recalls.
 *
 * There is no operation that deletes. `Memory.recall` and `Memory.remember`
 * do not expose any removal path.
 */
export const openMemory = async (options: OpenMemoryOptions): Promise<Memory> => {
  const { file } = options
  const rankPath = `${file}.rank.json`

  // The tool creates the file but not the directory; create it first.
  mkdirSync(dirname(file), { recursive: true })

  // Resolve the server binary relative to this package's own node_modules, not
  // from the calling process's cwd, so the path is stable across machines.
  const req = createRequire(import.meta.url)
  const serverBin = req.resolve('@modelcontextprotocol/server-memory/dist/index.js')

  const transport = new StdioClientTransport({
    command: process.execPath, // the same node binary that runs krudo
    args: [serverBin],
    env: {
      ...process.env,
      MEMORY_FILE_PATH: file
    },
    stderr: 'pipe' // silence the "inside node_modules" warning
  })

  const client = new Client({ name: 'krudo', version: '0.0.0' })
  await client.connect(transport)

  let closed = false

  const remember = async (entry: MemoryEntry): Promise<void> => {
    const name = encodeEntityName(entry)
    await client.callTool({
      name: 'create_entities',
      arguments: {
        entities: [
          {
            name,
            entityType: `krudo-${entry.kind}`,
            observations: [entry.text]
          }
        ]
      }
    })
  }

  const recall = async (
    query: string,
    opts: { tags?: ReadonlyArray<string>; limit?: number }
  ): Promise<ReadonlyArray<MemoryHit>> => {
    // Build a search query that includes both the text query and tag filters.
    // The tool's search_nodes checks name, entityType and observations.
    // For tag filtering, we include each required tag in the query so
    // search_nodes matches the bracket notation in the entity name.
    let searchQuery = query
    if (opts.tags && opts.tags.length > 0) {
      searchQuery = [query, ...opts.tags].filter(Boolean).join(' ')
    }

    const result = await client.callTool({
      name: 'search_nodes',
      arguments: {
        query: searchQuery || 'krudo-',
        // Fetch more than the requested limit so ranking can reorder before slicing.
        ...(opts.limit !== undefined ? { limit: opts.limit * 3 + 10 } : {})
      }
    })

    // The structuredContent holds { entities, relations }
    let entities: Array<{ name: string; entityType: string; observations: string[] }> = []
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      const sc = result.structuredContent as { entities?: unknown }
      if (Array.isArray(sc.entities)) {
        entities = sc.entities as typeof entities
      }
    } else if (result.content && Array.isArray(result.content)) {
      // Fall back to parsing the text content
      const textContent = result.content.find((c: { type: string }) => c.type === 'text') as
        { text: string } | undefined
      if (textContent) {
        try {
          const parsed = JSON.parse(textContent.text) as { entities?: typeof entities }
          entities = parsed.entities ?? []
        } catch {
          entities = []
        }
      }
    }

    // Filter to only krudo-prefixed entities (ours), and apply tag filter.
    let matched = entities.filter((e) => e.name.startsWith(ENTITY_PREFIX))
    if (opts.tags && opts.tags.length > 0) {
      const required = opts.tags
      matched = matched.filter((e) => {
        const decoded = decodeEntity(e)
        if (!decoded) return false
        return required.every((t) => decoded.tags.includes(t))
      })
    }

    // Read the rank file for use-count ordering.
    const rank = readRank(rankPath)

    // Sort: highest use count first, then most recently used, then newest saved.
    matched.sort((a, b) => {
      const ra = rank[a.name] ?? { useCount: 0, lastUsedAt: 0 }
      const rb = rank[b.name] ?? { useCount: 0, lastUsedAt: 0 }
      if (rb.useCount !== ra.useCount) return rb.useCount - ra.useCount
      if (rb.lastUsedAt !== ra.lastUsedAt) return rb.lastUsedAt - ra.lastUsedAt
      // Fall back to saved time (newer first).
      return timestampFromName(b.name) - timestampFromName(a.name)
    })

    // Apply the requested limit after ranking.
    const limited = opts.limit !== undefined ? matched.slice(0, opts.limit) : matched

    // Increment use counts for every hit returned.
    const now = Date.now()
    const updatedRank: RankFile = { ...rank }
    for (const e of limited) {
      const existing = updatedRank[e.name] ?? { useCount: 0, lastUsedAt: 0 }
      updatedRank[e.name] = { useCount: existing.useCount + 1, lastUsedAt: now }
    }
    // Write the updated rank file atomically, only when something was returned.
    if (limited.length > 0) {
      writeRankAtomic(rankPath, updatedRank)
    }

    return limited.map((e) => ({
      entry: decodeEntity(e) ?? { kind: 'fact' as MemoryKind, text: e.observations[0] ?? '', tags: [] },
      savedAt: savedAtFromName(e.name),
      useCount: updatedRank[e.name]?.useCount ?? 1
    }))
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    try {
      await client.close()
    } catch {
      // Ignore errors on close — the process may already have exited.
    }
  }

  return { remember, recall, close }
}
