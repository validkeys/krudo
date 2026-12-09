import type { Evidence } from '@krudo/core'
import { type Command, err, out, parse, runEffect, UsageError } from './command.js'
import { index, type Claim, type LoadError } from './claims.js'
import { type EvidenceFile, knownKey, readLatest } from './evidence.js'
import { resolveWorkspace } from './workspace.js'

export type Status = 'passed' | 'failed' | 'vacuous'

/** One executor's result for a claim. */
export interface Registration {
  readonly boundary: string
  /** `vacuous` when the claim still passes with act replaced by a no-op. */
  readonly status: Status
}

export interface ClaimVerdict {
  readonly claim: Claim
  /** One per executor that ran the claim. Empty when none did. */
  readonly registrations: ReadonlyArray<Registration>
  /** Executors the claim has been proven at before, which did not run this time. */
  readonly notRun: ReadonlyArray<string>
}

export interface Verdict {
  readonly done: boolean
  /** When the evidence was recorded; undefined when there is none. */
  readonly evidenceAt: string | undefined
  readonly claims: ReadonlyArray<ClaimVerdict>
  /** Recorded during the run, but no longer a claim of the workspace. */
  readonly stale: ReadonlyArray<string>
  /** Why the workspace is not done, one line each. Empty when it is. */
  readonly reasons: ReadonlyArray<string>
}

const where = (claim: Claim): string => (claim.dir === '' ? claim.package : claim.dir)

/** The claim a record belongs to. The same claim in two packages is told apart by directory. */
const ownerOf = (record: Evidence, claims: ReadonlyArray<Claim>): Claim | undefined => {
  const named = claims.filter((claim) => claim.name === record.claim)
  return named.find((claim) => claim.dir === record.cwd) ?? (named.length === 1 ? named[0] : undefined)
}

const registration = (records: ReadonlyArray<Evidence>): Registration => {
  // With retries, the last attempt is the one that counts.
  const last = (vacuous: boolean): Evidence | undefined => records.filter((r) => r.vacuous === vacuous).at(-1)
  const status: Status =
    last(false)?.status === 'failed' ? 'failed' : last(true)?.status === 'failed' ? 'vacuous' : 'passed'
  return { boundary: records[0]?.boundary ?? '', status }
}

/** Joins the claims with the evidence of a run. */
export const judge = (claims: ReadonlyArray<Claim>, evidence: EvidenceFile | undefined): Verdict => {
  const owned = new Map<Claim, Array<Evidence>>()
  const stale = new Set<string>()
  for (const record of evidence?.records ?? []) {
    const owner = ownerOf(record, claims)
    if (owner === undefined) {
      stale.add(`${record.claim} (${record.cwd || '.'})`)
      continue
    }
    owned.set(owner, [...(owned.get(owner) ?? []), record])
  }
  const reasons: Array<string> = []
  if (evidence === undefined) reasons.push('there is no evidence yet: run "krudo run" first')
  const verdicts = claims.map((claim): ClaimVerdict => {
    const byBoundary = new Map<string, Array<Evidence>>()
    for (const record of owned.get(claim) ?? []) {
      byBoundary.set(record.boundary, [...(byBoundary.get(record.boundary) ?? []), record])
    }
    const registrations = [...byBoundary.values()].map(registration)
    const known = evidence?.known[knownKey(claim.dir, claim.name)] ?? []
    const notRun = known.filter((boundary) => !byBoundary.has(boundary))
    if (registrations.length === 0) {
      reasons.push(
        `${claim.name} (${where(claim)}) was never run: no executor is registered for it, or its tests were not run`
      )
    }
    // A pass must not overstate what was verified: an executor that did not run is named, not skipped.
    if (notRun.length > 0) {
      reasons.push(`${claim.name} (${where(claim)}) was not run at ${notRun.join(', ')} in this run`)
    }
    for (const { boundary, status } of registrations) {
      if (status === 'failed') reasons.push(`${claim.name} (${where(claim)}) fails at ${boundary}`)
      if (status === 'vacuous') {
        reasons.push(`${claim.name} (${where(claim)}) still passes at ${boundary} when act does nothing`)
      }
    }
    return { claim, registrations, notRun }
  })
  return { done: reasons.length === 0, evidenceAt: evidence?.at, claims: verdicts, stale: [...stale], reasons }
}

/** The verdict as text. */
export const format = (verdict: Verdict): string => {
  const lines = [
    verdict.evidenceAt === undefined ? 'no evidence yet: run "krudo run" first' : `evidence from ${verdict.evidenceAt}`
  ]
  for (const { claim, registrations, notRun } of verdict.claims) {
    lines.push('', `${claim.dir === '' ? '.' : claim.dir}  ${claim.name}`)
    const results = [
      ...registrations.map((r) => `${r.boundary} ${r.status === 'passed' ? 'ok' : r.status.toUpperCase()}`),
      ...notRun.map((boundary) => `${boundary} not run`)
    ]
    lines.push(results.length === 0 ? '    never run' : `    ${results.join(', ')}`)
  }
  if (verdict.stale.length > 0) {
    lines.push('', 'recorded in the run, but no longer a claim:', ...verdict.stale.map((s) => `  ${s}`))
  }
  lines.push(
    '',
    ...(verdict.done
      ? ['done: every claim passes wherever it is registered, and none is vacuous']
      : ['not done:', ...verdict.reasons.map((reason) => `  ${reason}`)])
  )
  return lines.join('\n')
}

/** The verdict as JSON: each claim flattened next to its registrations. */
export const toJson = (verdict: Verdict): string =>
  JSON.stringify(
    {
      done: verdict.done,
      evidenceAt: verdict.evidenceAt,
      claims: verdict.claims.map(({ claim, registrations, notRun }) => ({ ...claim, registrations, notRun })),
      stale: verdict.stale,
      reasons: verdict.reasons
    },
    null,
    2
  )

const loadFailure = (error: LoadError): string => `could not load ${error.file}: ${error.message}`

/** `krudo done`: whether the claims hold, in business terms. */
export const done: Command = {
  name: 'done',
  summary: 'Answer "am I done?" from the claims and the latest evidence',
  help: `krudo done: whether the claims hold

Joins the claims with the evidence of the last "krudo run". A claim is done
when it passes at every executor that ran it and none of them is vacuous: a
vacuous claim still passes with act replaced by a no-op. A claim that no
executor ran is not done, and so is one an executor did not run this time
although it had before.

Usage:
  krudo done [--root <dir>] [--json] [package]

Options:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --json         Print JSON instead of text
  package        A package name or a path, to judge that package only

Scope: from inside a package, that package; anywhere else, every package.
Exit codes: 0 when done, 1 when not, 2 for a usage error.

Example:
  $ krudo done
  evidence from 2026-12-08T21:00:00.000Z

  examples/cart  I can add a product to my shopping cart
      domain ok, api ok, browser ok
  examples/cart  I must be signed in to add a product
      api ok, browser VACUOUS

  not done:
    I must be signed in to add a product (examples/cart) still passes at browser when act does nothing`,
  main: async (args, cwd) => {
    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'done takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )
    const indexed = await runEffect(index(workspace))
    // A claim in a file that did not load cannot be judged, so the workspace is not done.
    const judged = judge(indexed.claims, readLatest(workspace.root))
    const verdict: Verdict = {
      ...judged,
      done: judged.done && indexed.errors.length === 0,
      reasons: [...indexed.errors.map(loadFailure), ...judged.reasons]
    }
    if (!parsed.json) {
      for (const error of indexed.errors) err(`krudo: could not load ${error.file}: ${error.message}`)
    }
    out(parsed.json ? toJson(verdict) : format(verdict))
    return verdict.done ? 0 : 1
  }
}
