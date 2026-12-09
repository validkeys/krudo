import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Evidence } from '@krudo/core'
import { Data, Effect } from 'effect'

export class EvidenceError extends Data.TaggedError('EvidenceError')<{
  readonly message: string
}> {}

/** The evidence of one run: every test that recorded an outcome. */
export interface EvidenceFile {
  /** When the run was gathered. */
  readonly at: string
  /** The root each record's `cwd` is relative to. */
  readonly root: string
  readonly records: ReadonlyArray<Evidence>
  /** The executors each claim has been proven at, keyed by `knownKey`. */
  readonly known: Readonly<Record<string, ReadonlyArray<string>>>
}

export const evidenceDir = (root: string): string => join(root, 'krudo', 'evidence')

export const latestFile = (root: string): string => join(evidenceDir(root), 'latest.json')

/** The key a claim's known executors are stored under, in the evidence of a workspace. */
export const knownKey = (dir: string, claim: string): string => `${dir}::${claim}`

const isEvidence = (value: unknown): value is Evidence =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Evidence).claim === 'string' &&
  typeof (value as Evidence).boundary === 'string' &&
  typeof (value as Evidence).status === 'string' &&
  typeof (value as Evidence).cwd === 'string'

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
      records: parsed.records.filter(isEvidence),
      known: parsed.known ?? {}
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

/** A working directory as evidence shows it: relative to the root, and empty for the root itself. */
const shownCwd = (root: string, cwd: string): string => {
  const rel = relative(root, resolve(cwd))
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? cwd : rel.split(sep).join('/')
}

export interface Collected {
  readonly evidence: EvidenceFile
  /** Lines a runner wrote that could not be read. */
  readonly unreadable: number
}

/** The executors each claim ran at in a set of records. */
const seenBy = (records: ReadonlyArray<Evidence>): Record<string, ReadonlyArray<string>> => {
  const seen: Record<string, Array<string>> = {}
  for (const record of records) {
    const key = knownKey(record.cwd, record.claim)
    const boundaries = (seen[key] ??= [])
    if (!boundaries.includes(record.boundary)) boundaries.push(record.boundary)
  }
  return seen
}

/** What is known after a run that may not have run everything: the earlier executors, then the new ones. */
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

/** Gathers what the runners recorded in a run's folder into the latest evidence, then removes the folder.
 * A clean run redefines what each claim is proven at. A failed one cannot shrink that, because its
 * tests may not all have run. */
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
          if (isEvidence(parsed)) records.push({ ...parsed, cwd: shownCwd(root, parsed.cwd) })
          else unreadable++
        } catch {
          unreadable++
        }
      }
    }
    const seen = seenBy(records)
    const evidence: EvidenceFile = {
      at: new Date().toISOString(),
      root,
      records,
      known: clean ? seen : mergeKnown(previous, seen)
    }
    writeFileSync(latestFile(root), JSON.stringify(evidence, null, 2) + '\n')
    rmSync(dir, { recursive: true, force: true })
    return { evidence, unreadable }
  })
