import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Evidence } from '@krudo/core'
import { Data, Effect } from 'effect'

export class EvidenceError extends Data.TaggedError('EvidenceError')<{
  readonly message: string
}> {}

/** The evidence of one run: every test that recorded an outcome. */
export interface EvidenceFile {
  /** When the run was gathered. */
  readonly at: string
  /** The krudo root. */
  readonly root: string
  readonly records: ReadonlyArray<Evidence>
  /**
   * The executor slots each requirement has ever been proven at, keyed by the
   * requirement's dot-path id. Each entry is a compound `boundary#executorIndex`
   * key (legacy files may still hold a bare boundary name, read as slot 0).
   * Used by `krudo done` to detect executors that ran before but were absent
   * from the latest run.
   */
  readonly known: Readonly<Record<string, ReadonlyArray<string>>>
}

export const evidenceDir = (root: string): string => join(root, 'krudo', 'evidence')

export const latestFile = (root: string): string => join(evidenceDir(root), 'latest.json')

/** The key a requirement's known executors are stored under: its dot-path id. */
export const knownKey = (id: string): string => id

/**
 * The identity of one executor slot: `Cli#0`, `Cli#1`. Two executors may
 * share a boundary name; the index keeps them apart.
 */
export const slotKey = (boundary: string, executorIndex?: number | undefined): string =>
  `${boundary}#${executorIndex ?? 0}`

/**
 * A stored known entry as a slot key: old files hold bare boundary names,
 * which are executor index 0.
 */
export const normalizeSlot = (entry: string): string => (entry.includes('#') ? entry : `${entry}#0`)

const isEvidence = (value: unknown): value is Evidence =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Evidence).id === 'string' &&
  typeof (value as Evidence).boundary === 'string' &&
  // executorIndex is optional for legacy files written before the slot existed
  ((value as Evidence).executorIndex === undefined ||
    (typeof (value as Evidence).executorIndex === 'number' && Number.isFinite((value as Evidence).executorIndex))) &&
  typeof (value as Evidence).status === 'string' &&
  // error is optional: accept it when present if it is a string
  ((value as Evidence).error === undefined || typeof (value as Evidence).error === 'string')

/** The key one proven executor slot is stored under: `boundary#executorIndex`. */
const slotKey = (record: Evidence): string => `${record.boundary}#${record.executorIndex}`

/** Plain executor names from before executor slots existed migrate to slot 0 at read time. */
const migrateKnownEntry = (entry: string): string => (entry.includes('#') ? entry : `${entry}#0`)

/** The latest run's evidence, or undefined when there is none or it cannot be read. */
export const readLatest = (root: string): EvidenceFile | undefined => {
  const file = latestFile(root)
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<EvidenceFile>
    if (!Array.isArray(parsed.records)) return undefined
    return {
      at: parsed.at ?? '',
      root: parsed.root ?? root,
      // Old records without the slot read as executor index 0.
      records: parsed.records.filter(isEvidence).map((r) => ({ ...r, executorIndex: r.executorIndex ?? 0 })),
      // Old known lists hold bare boundary names; they read as slot 0.
      known: Object.fromEntries(
        Object.entries(parsed.known ?? {}).map(([key, entries]) => [key, entries.map(migrateKnownEntry)])
      )
    }
  } catch {
    // Unreadable evidence counts as none: the next run replaces it.
    return undefined
  }
}

const toEvidenceError = (error: unknown): EvidenceError =>
  new EvidenceError({ message: error instanceof Error ? error.message : String(error) })

const attempt = <A>(f: () => A): Effect.Effect<A, EvidenceError> => Effect.try({ try: f, catch: toEvidenceError })

/** The folder the runners of one run record into, created empty. */
export const openRun = (root: string, id: string): Effect.Effect<string, EvidenceError> =>
  attempt(() => {
    const dir = join(evidenceDir(root), id)
    mkdirSync(dir, { recursive: true })
    return dir
  })

export interface Collected {
  readonly evidence: EvidenceFile
  /** Lines a runner wrote that could not be read. */
  readonly unreadable: number
}

/** The executor slots each requirement ran at in a set of records, keyed by dot-path id. */
const seenBy = (records: ReadonlyArray<Evidence>): Record<string, ReadonlyArray<string>> => {
  const seen: Record<string, Array<string>> = {}
  for (const record of records) {
    const slots = (seen[record.id] ??= [])
    const slot = slotKey(record.boundary, record.executorIndex)
    if (!slots.includes(slot)) slots.push(slot)
  }
  return seen
}

/**
 * What is known after a run that may not have run everything: the earlier
 * executors, then the new ones. Entries are slot keys (`Cli#0`), old bare
 * names and new slots alike; the merge treats them as opaque strings.
 */
const mergeKnown = (
  previous: Readonly<Record<string, ReadonlyArray<string>>>,
  seen: Readonly<Record<string, ReadonlyArray<string>>>
): Record<string, ReadonlyArray<string>> => {
  const merged: Record<string, ReadonlyArray<string>> = { ...previous }
  for (const [key, boundaries] of Object.entries(seen)) {
    merged[key] = [...(merged[key] ?? []), ...boundaries].filter((b, i, all) => all.indexOf(b) === i)
  }
  return merged
}

/**
 * Gathers what the runners recorded in a run's folder into the latest evidence,
 * then removes the folder. A clean run redefines what each requirement is proven
 * at. A failed one cannot shrink that, because its tests may not all have run.
 */
export const collect = (root: string, dir: string, clean: boolean): Effect.Effect<Collected, EvidenceError> =>
  attempt(() => {
    const records: Array<Evidence> = []
    let unreadable = 0
    const previous = clean ? {} : (readLatest(root)?.known ?? {})
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.jsonl')) continue
      for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try {
          const parsed = JSON.parse(line) as unknown
          // Old lines without the slot read as executor index 0.
          if (isEvidence(parsed)) records.push({ ...parsed, executorIndex: parsed.executorIndex ?? 0 })
          else unreadable++
        } catch {
          unreadable++
        }
      }
    }
    const seen = seenBy(records)
    const evidenceFile: EvidenceFile = {
      at: new Date().toISOString(),
      root,
      records,
      known: clean ? seen : mergeKnown(previous, seen)
    }
    writeFileSync(latestFile(root), JSON.stringify(evidenceFile, null, 2) + '\n')
    rmSync(dir, { recursive: true, force: true })
    return { evidence: evidenceFile, unreadable }
  })
