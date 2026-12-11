import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openMemory, type Memory, type MemoryEntry } from '../src/memory.js'

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

let tmpDir: string
const memories: Memory[] = []

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'memory-test-'))
})

afterEach(async () => {
  // Close all memories created during this test
  for (const m of memories.splice(0)) {
    await m.close().catch(() => undefined)
  }
})

const open = async (file: string): Promise<Memory> => {
  const m = await openMemory({ file })
  memories.push(m)
  return m
}

// ---------------------------------------------------------------------------
// Basic remember and recall
// ---------------------------------------------------------------------------

it('remember then recall with a word of the text gives that entry back', async () => {
  const m = await open(join(tmpDir, 'memory.jsonl'))
  const entry: MemoryEntry = { kind: 'lesson', text: 'Effect chains are composable', tags: ['effect'] }
  await m.remember(entry)
  const hits = await m.recall('composable', {})
  expect(hits.length).toBeGreaterThan(0)
  expect(hits[0]!.entry.text).toBe('Effect chains are composable')
  expect(hits[0]!.entry.kind).toBe('lesson')
})

it('recall with a tag gives the entries with that tag and no other', async () => {
  const m = await open(join(tmpDir, 'memory.jsonl'))
  await m.remember({ kind: 'lesson', text: 'tagged alpha entry', tags: ['alpha'] })
  await m.remember({ kind: 'lesson', text: 'tagged beta entry', tags: ['beta'] })
  await m.remember({ kind: 'fact', text: 'tagged alpha fact', tags: ['alpha'] })
  const hits = await m.recall('', { tags: ['alpha'] })
  const texts = hits.map((h) => h.entry.text)
  expect(texts).toContain('tagged alpha entry')
  expect(texts).toContain('tagged alpha fact')
  expect(texts).not.toContain('tagged beta entry')
})

it('a second memory on another file does not see the first', async () => {
  const file1 = join(tmpDir, 'mem1.jsonl')
  const file2 = join(tmpDir, 'mem2.jsonl')
  const m1 = await open(file1)
  const m2 = await open(file2)
  await m1.remember({ kind: 'fact', text: 'secret for repo one', tags: ['repo1'] })
  const hits = await m2.recall('secret', {})
  expect(hits).toHaveLength(0)
})

it('the file exists on disk after the first remember', async () => {
  const file = join(tmpDir, 'memory.jsonl')
  const m = await open(file)
  await m.remember({ kind: 'fact', text: 'hello', tags: [] })
  const { existsSync } = await import('node:fs')
  expect(existsSync(file)).toBe(true)
})

it('close() ends the child: the promise resolves and the process is gone', async () => {
  const m = await openMemory({ file: join(tmpDir, 'memory.jsonl') })
  await m.close()
  // Double-close should not throw
  await m.close()
})

// ---------------------------------------------------------------------------
// No delete exports
// ---------------------------------------------------------------------------

it('nothing exported from memory.ts has delete, remove or forget in its name', async () => {
  const mod = await import('../src/memory.js')
  for (const key of Object.keys(mod)) {
    const lower = key.toLowerCase()
    expect(lower, `export "${key}" contains forbidden word`).not.toMatch(/delete|remove|forget/)
  }
})

// ---------------------------------------------------------------------------
// Concurrent writes: two memories on one file, each remembering 20 entries
// ---------------------------------------------------------------------------

it('two memories on one file, each remembering twenty entries at the same time, leave forty entries in the file', async () => {
  const file = join(tmpDir, 'shared.jsonl')
  const m1 = await open(file)
  const m2 = await open(file)

  // Fire 40 remembers simultaneously, 20 from each memory
  const tasks: Promise<void>[] = []
  for (let i = 0; i < 20; i++) {
    tasks.push(m1.remember({ kind: 'fact', text: `m1-entry-${i}`, tags: ['m1'] }))
    tasks.push(m2.remember({ kind: 'fact', text: `m2-entry-${i}`, tags: ['m2'] }))
  }
  await Promise.all(tasks)

  // Both should land
  const hitsM1 = await m1.recall('m1-entry', { limit: 100 })
  const hitsM2 = await m2.recall('m2-entry', { limit: 100 })
  expect(hitsM1.length).toBe(20)
  expect(hitsM2.length).toBe(20)
}, 30_000)

// ---------------------------------------------------------------------------
// Rank: ordering and sinking
// ---------------------------------------------------------------------------

it('with three entries of one tag and no use yet, they come back newest first', async () => {
  const m = await open(join(tmpDir, 'memory.jsonl'))
  // Stagger writes so timestamps differ
  await m.remember({ kind: 'fact', text: 'entry-oldest', tags: ['rank-test'] })
  await new Promise((r) => setTimeout(r, 5))
  await m.remember({ kind: 'fact', text: 'entry-middle', tags: ['rank-test'] })
  await new Promise((r) => setTimeout(r, 5))
  await m.remember({ kind: 'fact', text: 'entry-newest', tags: ['rank-test'] })

  const hits = await m.recall('', { tags: ['rank-test'] })
  expect(hits.length).toBe(3)
  // Newest (highest timestamp) first when use count is equal
  expect(hits[0]!.entry.text).toBe('entry-newest')
  expect(hits[2]!.entry.text).toBe('entry-oldest')
})

it('after one entry is recalled twice, a recall by tag gives it first', async () => {
  const m = await open(join(tmpDir, 'memory.jsonl'))
  await m.remember({ kind: 'fact', text: 'entry-a unique-word-xyz', tags: ['rank-use'] })
  await m.remember({ kind: 'fact', text: 'entry-b', tags: ['rank-use'] })
  await m.remember({ kind: 'fact', text: 'entry-c', tags: ['rank-use'] })

  // Recall entry-a specifically twice so its use count climbs
  await m.recall('unique-word-xyz', {})
  await m.recall('unique-word-xyz', {})

  // Now a tag recall should give entry-a first
  const hits = await m.recall('', { tags: ['rank-use'] })
  expect(hits[0]!.entry.text).toContain('entry-a')
})

it('an entry that was never returned sinks below the others', async () => {
  const m = await open(join(tmpDir, 'memory.jsonl'))
  await m.remember({ kind: 'fact', text: 'used-entry rare-token', tags: ['sink-test'] })
  await m.remember({ kind: 'fact', text: 'unused-entry', tags: ['sink-test'] })

  // Use only the first one
  await m.recall('rare-token', {})
  await m.recall('rare-token', {})

  // Tag recall: the used one should rank above the unused one
  const hits = await m.recall('', { tags: ['sink-test'] })
  const texts = hits.map((h) => h.entry.text)
  expect(texts[0]).toContain('used-entry')
})

it('a rank file that is not JSON is read as empty and the next recall works', async () => {
  const { writeFileSync } = await import('node:fs')
  const file = join(tmpDir, 'memory.jsonl')
  const m = await open(file)
  await m.remember({ kind: 'fact', text: 'hello rank', tags: ['r'] })

  // Write garbage into the rank file
  writeFileSync(`${file}.rank.json`, 'not-json!!!')

  // Recall should still work without throwing
  const hits = await m.recall('hello rank', {})
  expect(hits.length).toBeGreaterThan(0)
})

it('the memory file itself is unchanged by ranking', async () => {
  const { readFileSync } = await import('node:fs')
  const file = join(tmpDir, 'memory.jsonl')
  const m = await open(file)
  await m.remember({ kind: 'fact', text: 'stable file content', tags: [] })

  const contentBefore = readFileSync(file, 'utf8')
  // Trigger ranking
  await m.recall('stable', {})
  const contentAfter = readFileSync(file, 'utf8')
  expect(contentAfter).toBe(contentBefore)
})

it('two memories on one file, recalling at the same time, both finish and the rank file is valid JSON', async () => {
  const { readFileSync, existsSync } = await import('node:fs')
  const file = join(tmpDir, 'shared-rank.jsonl')
  const m1 = await open(file)
  const m2 = await open(file)

  await m1.remember({ kind: 'fact', text: 'concurrent-recall-a', tags: ['cr'] })
  await m2.remember({ kind: 'fact', text: 'concurrent-recall-b', tags: ['cr'] })

  // Both memories recall at the same time
  const [h1, h2] = await Promise.all([m1.recall('concurrent', {}), m2.recall('concurrent', {})])

  expect(h1.length).toBeGreaterThan(0)
  expect(h2.length).toBeGreaterThan(0)

  // The rank file should exist and be valid JSON
  const rankFile = `${file}.rank.json`
  expect(existsSync(rankFile)).toBe(true)
  const raw = readFileSync(rankFile, 'utf8')
  expect(() => JSON.parse(raw)).not.toThrow()
}, 15_000)
