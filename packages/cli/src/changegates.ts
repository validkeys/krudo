import { join } from 'node:path'
import { Effect } from 'effect'
import { evidenceCited, type ChangedLines, type RuleVerdict } from '@krudo/agents'
import type { Brief } from './briefstore.js'
import { defaultRulesPath, parseRules } from './archrules.js'
import {
  changeGateNames,
  type ChangeGateName,
  type ChangeGateStatus,
  type ChangeRawItem,
  type ChangeReview,
  type ClaimsVerdict,
  type ContractStatus,
  type Target
} from './changestore.js'
import type { Coverage, Source } from './codefacts.js'
import {
  type Design,
  type DesignRule,
  nextOf as designNext,
  deliveredTasksOf,
  decisionsOf,
  readDesignRules
} from './designstore.js'
import { loadRules, ruleIdsOf, type AskFn } from './designgates.js'
import { verdictOf } from './done.js'
import { fouls, type FoulsInput } from './guard.js'
import { REVISION_PATTERN, changedLines, defaultBranch, diffNames, headSha, mergeBaseOf, revParse } from './gitrev.js'
import { gh, type GhPort } from './github.js'
import { parseLock, type LockFile } from './lock.js'
import { isKrudoOwn, isTestFile, lint, treeAt, type Tree } from './rulelint.js'
import { reportCard } from './reportcard.js'
import { readClaimSource, type ClaimFileSource } from './source.js'
import type { ConfiguredSource } from './sources.js'
import { type Language } from './syntax.js'
import { resolveWorkspace } from './workspace.js'
import { relativeTo } from './workspace.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** What resolving a target gives: the target, or why it could not be (decision 64). */
export type TargetResult =
  { readonly ok: true; readonly target: Target } | { readonly ok: false; readonly message: string }

/** What a gate run needs beside the tree and the rules: the change, what it is linked to, and what it may ask. */
export interface ChangeGateFacts {
  readonly root: string
  readonly changeId: string
  readonly target: Target
  /** The design the change is linked to, read; undefined when none is. */
  readonly design: Design | undefined
  /** The task ids of the design the change delivers (D1); undefined when it named none, and then every task of the design counts. */
  readonly delivers: ReadonlyArray<string> | undefined
  /** The brief the change is linked to, read; undefined when none is. */
  readonly brief: Brief | undefined
  /** The last review, when there was one: the check C9 makes reads it. */
  readonly review: ChangeReview | undefined
  /** Whether the run ends with the review check: `lint` and `agree` ask for it, `open` does not. */
  readonly withReview: boolean
  /** The sources as the config names them. */
  readonly configured: ReadonlyArray<ConfiguredSource>
  readonly ask: AskFn
  /** `designs.languages`; undefined: every language krudo reads. */
  readonly languages: ReadonlyArray<Language> | undefined
}

/** What a gate run gives before it is written: the items, and the basis of the run (F1, F12). */
export interface ChangeRawRun {
  readonly revision: string
  readonly gates: ReadonlyArray<{ readonly gate: ChangeGateName; readonly status: ChangeGateStatus }>
  readonly items: ReadonlyArray<ChangeRawItem>
  readonly contract: ReadonlyArray<ContractStatus>
  readonly claims: ClaimsVerdict | undefined
  readonly coverage: ReadonlyArray<Coverage>
  readonly sources: ReadonlyArray<Source>
}

/** What the blocking gates came to: the run at the head, or the message that stopped them. */
export type ChangeGateResult = ({ readonly ok: true } & ChangeRawRun) | { readonly ok: false; readonly message: string }

const short = (revision: string): string => (revision === 'none' ? 'none' : revision.slice(0, 7))

// ---------------------------------------------------------------------------
// The target (decision 64)
// ---------------------------------------------------------------------------

/** The files that differ between two revisions, or the message that none do. */
const filesBetween = (
  root: string,
  base: string,
  head: string,
  from: string,
  to: string
): { readonly ok: true; readonly files: Target['files'] } | { readonly ok: false; readonly message: string } => {
  const files = diffNames(root, base, head)
  return files.length > 0 ? { ok: true, files } : { ok: false, message: `nothing differs between ${from} and ${to}` }
}

/** Reads a pull request through `gh` and resolves it with git: the head it names, and the merge-base with its base. */
const pullRequest = async (root: string, number: string, ghPort: GhPort): Promise<TargetResult> => {
  if (!/^\d+$/.test(number))
    return { ok: false, message: `pr:${number} is not a pull request: the number comes after pr:` }
  const view = await ghPort(
    ['pr', 'view', number, '--json', 'number,title,url,state,baseRefName,headRefName,baseRefOid,headRefOid'],
    root
  )
  if (!view.ok) return { ok: false, message: `pr:${number} could not be read: ${view.message}` }
  let parsed: Partial<Record<string, unknown>>
  try {
    parsed = JSON.parse(view.stdout) as Partial<Record<string, unknown>>
  } catch {
    return { ok: false, message: `pr:${number}: gh answered something krudo could not read as JSON` }
  }
  const headRefOid = parsed['headRefOid']
  const baseRefOid = parsed['baseRefOid']
  if (typeof headRefOid !== 'string' || typeof baseRefOid !== 'string') {
    return { ok: false, message: `pr:${number}: gh named no head and base revision` }
  }
  const title = typeof parsed['title'] === 'string' ? parsed['title'] : ''
  const url = typeof parsed['url'] === 'string' ? parsed['url'] : ''
  const state = typeof parsed['state'] === 'string' ? parsed['state'] : ''
  const baseRef = typeof parsed['baseRefName'] === 'string' ? parsed['baseRefName'] : ''
  const headRef = typeof parsed['headRefName'] === 'string' ? parsed['headRefName'] : ''
  // A base this repository does not hold would make the merge-base fall back to the unknown oid and the diff read as empty;
  // real gh names the base branch's tip on GitHub, which a clone behind GitHub does not hold (issue 37, PR 149).
  if (revParse(root, baseRefOid) === undefined) {
    return {
      ok: false,
      message: `pr:${number}: the base ${baseRefOid.slice(0, 7)} is not a commit this repository holds: git fetch ${baseRefOid.slice(0, 7)} into this repository, or check it out`
    }
  }
  // The diff of a pull request is from where its base and head diverge; the base branch may have moved on since.
  const base = mergeBaseOf(root, baseRefOid, headRefOid) ?? baseRefOid
  const pullRequest = { number: Number(number), title, url, state, baseRef, headRef }
  // A head this repository does not hold cannot be diffed here: the files are unknown, and every tree gate will say so.
  if (revParse(root, headRefOid) === undefined) {
    return {
      ok: true,
      target: {
        given: `pr:${number}`,
        kind: 'pr',
        base,
        head: headRefOid,
        baseLabel: baseRef || baseRefOid,
        headLabel: headRef || headRefOid,
        files: [],
        pullRequest
      }
    }
  }
  const files = filesBetween(
    root,
    base,
    headRefOid,
    baseRef || baseRefOid.slice(0, 7),
    headRef || headRefOid.slice(0, 7)
  )
  if (!files.ok) return files
  return {
    ok: true,
    target: {
      given: `pr:${number}`,
      kind: 'pr',
      base,
      head: headRefOid,
      baseLabel: baseRef || baseRefOid,
      headLabel: headRef || headRefOid,
      files: files.files,
      pullRequest
    }
  }
}

/**
 * Resolves a target to its two revisions and its files (decision 64).
 * `pr:<n>` is read through `gh`, `branch:<name>` is measured from its
 * merge-base with the default branch, and `<a>..<b>` names both revisions.
 * Anything that cannot be resolved is a message, never an empty change.
 */
export const resolveTarget = async (root: string, given: string, ghPort: GhPort = gh): Promise<TargetResult> => {
  if (given.startsWith('pr:')) return pullRequest(root, given.slice(3), ghPort)
  const notGit = {
    ok: false as const,
    message: `${given}: a target resolves through git, and ${root} is not a repository with commits`
  }
  if (headSha(root) === undefined) return notGit
  if (given.startsWith('branch:')) {
    const name = given.slice(7)
    if (!REVISION_PATTERN.test(name)) return { ok: false, message: `branch:${name} is not a branch name` }
    const head = revParse(root, name)
    if (head === undefined) return { ok: false, message: `unknown revision "${name}"` }
    const defaultBranch_ = defaultBranch(root)
    const base = defaultBranch_ === undefined ? undefined : mergeBaseOf(root, defaultBranch_.ref, head)
    if (defaultBranch_ === undefined || base === undefined) {
      return {
        ok: false,
        message: `branch:${name}: no default branch to measure it from (origin/HEAD, main or master); give a range, <a>..${name}`
      }
    }
    const files = filesBetween(root, base, head, defaultBranch_.name, name)
    if (!files.ok) return files
    return {
      ok: true,
      target: {
        given,
        kind: 'branch',
        base,
        head,
        baseLabel: defaultBranch_.name,
        headLabel: name,
        files: files.files,
        pullRequest: undefined
      }
    }
  }
  const parts = given.split('..')
  if (parts.length === 2) {
    const [from, to] = parts as [string, string]
    if (!REVISION_PATTERN.test(from) || !REVISION_PATTERN.test(to)) {
      return { ok: false, message: `"${given}" is not a range: <a>..<b> names two revisions with two dots between` }
    }
    const base = revParse(root, from)
    if (base === undefined) return { ok: false, message: `unknown revision "${from}"` }
    const head = revParse(root, to)
    if (head === undefined) return { ok: false, message: `unknown revision "${to}"` }
    const files = filesBetween(root, base, head, from, to)
    if (!files.ok) return files
    return {
      ok: true,
      target: {
        given,
        kind: 'range',
        base,
        head,
        baseLabel: from,
        headLabel: to,
        files: files.files,
        pullRequest: undefined
      }
    }
  }
  return { ok: false, message: `"${given}" is not a target: pr:<n>, branch:<name> or <a>..<b>` }
}

// ---------------------------------------------------------------------------
// The gates (C1–C5, C9)
// ---------------------------------------------------------------------------

/** krudo's own records, the folders `.gitignore` keeps out of the repository: no task lists them, so committed ones are never drift (found by the dogfood). */
const KRUDO_RECORDS: ReadonlyArray<string> = [
  'krudo/briefs/',
  'krudo/designs/',
  'krudo/changes/',
  'krudo/evidence/',
  'krudo/proposals/'
]

const isKrudoRecord = (path: string): boolean => KRUDO_RECORDS.some((folder) => path.startsWith(folder))

/** A claim file by the rule `claimFiles` applies: TypeScript, and no declaration file. */
const isClaimFile = (path: string): boolean =>
  (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) && !path.endsWith('.d.ts')

/** What the contract check needs: the root, the head it answers for, and what it may ask. A change passes its target's head; a design review the head it runs at. */
export interface ContractFacts {
  readonly root: string
  readonly head: string
  readonly configured: ReadonlyArray<ConfiguredSource>
  readonly languages: ReadonlyArray<Language> | undefined
  readonly ask: AskFn
}

/**
 * Whether each interface of a design is implemented at a head, per the
 * sources (C4, decision 69). One code path for a change's contract gate and
 * for `design review` (F13): an interface is implemented when a source
 * locates the symbol named, in the file the design names; located in another
 * file is `elsewhere`; a source that looked and knows no such symbol is
 * `missing`, which is an answer; a check that could not run is `unverified`.
 */
export const contractOf = async (
  design: Design,
  facts: ContractFacts,
  tree: Tree,
  workingSha: string
): Promise<{
  readonly contract: ReadonlyArray<ContractStatus>
  readonly items: ReadonlyArray<ChangeRawItem>
  readonly sources: ReadonlyArray<Source>
}> => {
  const contract: Array<ContractStatus> = []
  const items: Array<ChangeRawItem> = []
  const sources: Array<Source> = []
  for (const iface of design.interfaces) {
    const there = tree.files.includes(iface.path)
    if (!there || iface.new) {
      const status = iface.new ? 'new' : 'missing'
      items.push({
        kind: 'finding',
        gate: 'contract',
        key: `contract:${iface.name}:not-at-head`,
        path: iface.path,
        severity: 'error',
        text:
          iface.new && there
            ? `interface "${iface.name}" is marked new; its symbol is not yet expected at the head`
            : iface.new
              ? `interface "${iface.name}" is marked new, and ${iface.path} is not at the head`
              : `interface "${iface.name}" names ${iface.path}, which is not at the head`
      })
      contract.push({
        interface: iface.name,
        status,
        where: '',
        detail: iface.new ? 'marked new' : 'the file is not at the head'
      })
      continue
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(iface.name)) {
      items.push({
        kind: 'unverified',
        gate: 'contract',
        key: `contract:${iface.name}:not-an-identifier`,
        path: iface.path,
        severity: 'error',
        text: `interface "${iface.name}" has a name that is not a valid symbol identifier; the source check was skipped`,
        verifiedBy: 'rename the interface to a valid identifier'
      })
      contract.push({
        interface: iface.name,
        status: 'unverified',
        where: '',
        detail: 'name is not a valid symbol identifier'
      })
      continue
    }
    // The sources answer for the working tree (decision 31): another revision is stale, and `ask` says so.
    const evidence = await facts.ask({
      root: facts.root,
      files: tree.files,
      revision: workingSha,
      wanted: facts.head,
      configured: facts.configured,
      languages: facts.languages,
      question: 'implementations',
      target: iface.name
    })
    for (const answered of evidence.sources) {
      if (!sources.some((s) => s.source === answered.source && s.query === answered.query)) sources.push(answered)
    }
    const located = evidence.target !== undefined && !isKrudoOwn(evidence.target.path) ? evidence.target : undefined
    const row = evidence.rows.find((r) => !isKrudoOwn(r.path))
    if (evidence.unverified.length > 0) {
      const { reason, verifiedBy } = evidence.unverified[0]!
      items.push({
        kind: 'unverified',
        gate: 'contract',
        key: `contract:${iface.name}:unverified`,
        path: iface.path,
        severity: 'error',
        text: `whether interface "${iface.name}" is implemented could not be asked: ${reason}`,
        verifiedBy
      })
      contract.push({ interface: iface.name, status: 'unverified', where: '', detail: reason })
      continue
    }
    if (!evidence.found || (located === undefined && row === undefined)) {
      const why = evidence.failed.map((f) => f.reason).join('; ')
      items.push({
        kind: 'finding',
        gate: 'contract',
        key: `contract:${iface.name}:not-implemented`,
        path: iface.path,
        severity: 'error',
        text: `interface "${iface.name}" is not implemented at the head${why === '' ? '' : `: ${why}`}`
      })
      contract.push({ interface: iface.name, status: 'missing', where: '', detail: why })
      continue
    }
    const where = located ?? { path: row!.path, line: row!.line ?? 1 }
    if (where.path !== iface.path) {
      items.push({
        kind: 'finding',
        gate: 'contract',
        key: `contract:${iface.name}:elsewhere`,
        path: iface.path,
        line: where.line,
        severity: 'error',
        text: `interface "${iface.name}" is declared at ${where.path}:${where.line}, and the design names ${iface.path}`
      })
      contract.push({
        interface: iface.name,
        status: 'elsewhere',
        where: `${where.path}:${where.line}`,
        detail: `the design names ${iface.path}`
      })
      continue
    }
    contract.push({
      interface: iface.name,
      status: 'implemented',
      where: `${where.path}:${where.line}`,
      detail:
        evidence.rows.length === 0
          ? ''
          : `${evidence.rows.length} implementing ${evidence.rows.length === 1 ? 'type' : 'types'}`
    })
  }
  return { contract, items, sources }
}

/**
 * Runs the blocking gates over a change (C1–C5) and, when asked, the review
 * check of C9. It reads the tree at the change's head through git, the rules
 * and the sources through the same functions `rule lint`, `guard` and the
 * `evidence` verbs use, and never calls a model (C13, F13). A check that
 * could not run is `unverified`, never clean (A5).
 */
export const runChangeGates = async (facts: ChangeGateFacts): Promise<ChangeGateResult> => {
  const { root, target } = facts
  const rules = loadRules(root)
  if (!rules.ok) return rules

  const workingSha = headSha(root) ?? 'none'
  const atHead = workingSha === target.head
  // The tree the diff reads is the one the head committed, whatever the working tree holds (decision 65).
  const readable = revParse(root, target.head) !== undefined
  const tree: Tree | undefined = readable ? treeAt(root, target.head) : undefined
  const changed = new Set(target.files.map((file) => file.path))
  const present = target.files.filter((file) => file.status !== 'D').map((file) => file.path)
  const items: Array<ChangeRawItem> = []
  const sources: Array<Source> = []
  const push = (...more: ReadonlyArray<Source>): void => {
    for (const source of more) {
      if (
        !sources.some((s) => s.source === source.source && s.query === source.query && s.revision === source.revision)
      ) {
        sources.push(source)
      }
    }
  }
  let coverage: ReadonlyArray<Coverage> = []
  const unreadable = (gate: ChangeGateName): void => {
    items.push({
      kind: 'unverified',
      gate,
      key: `${gate}:${target.head}:unreadable`,
      severity: 'error',
      text: `the tree at the head ${short(target.head)} cannot be read, so the ${gate} gate could not run`,
      verifiedBy: `git fetch ${short(target.head)} into this repository, or check it out`
    })
  }

  // C1: the rules over the changed files, measured from the base.
  if (tree === undefined) {
    unreadable('rules')
  } else if (revParse(root, target.base) === undefined) {
    // B2: the diff is measured from the base, and this repository does not hold
    // it: deleted rules cannot be named, and the lint below needs the same base.
    // The rules gate answers unverified — never silence (A5), and never the
    // lint's bare "nothing differs" over a range one end of which is missing.
    items.push({
      kind: 'unverified',
      gate: 'rules',
      key: 'rules:removed:unverified',
      severity: 'error',
      text: 'the base of the diff is not a commit this repository holds, so deleted rules could not be named',
      verifiedBy: `git fetch ${target.baseLabel} into this repository, or check it out`
    })
  } else {
    const linted = lint({
      root,
      diff: { from: target.given, base: target.base, head: target.head },
      languages: facts.languages
    })
    if (!linted.ok) return linted
    for (const found of linted.result.findings) {
      items.push({
        kind: 'finding',
        gate: 'rules',
        key: `rules:${found.rule}:${found.path}:${found.imported}`,
        path: found.path,
        line: found.line,
        rule: found.rule,
        severity: found.severity,
        text: `${found.path}:${found.line} imports ${found.imported}, which the layer ${found.layer} forbids: ${found.rationale}`
      })
    }
    for (const notPlaced of linted.result.unverified) {
      items.push({
        kind: 'unverified',
        gate: 'rules',
        key: `rules:${notPlaced.path}:unverified`,
        path: notPlaced.path,
        severity: 'error',
        text: `the imports of ${notPlaced.path} could not all be placed (${notPlaced.reason}), so the rules gate could not run on it`,
        verifiedBy: notPlaced.verifiedBy
      })
    }
    coverage = linted.result.coverage
    push(...linted.result.sources)

    // B2: the architecture rules this diff deletes, by id, the base against the
    // head. The deletion is the file, not a line, so a finding carries no path;
    // a rules file that does not load is unverified — never silence (A5). The
    // base itself is checked before the lint: without it nothing can be measured.
    const baseText = treeAt(root, target.base).read(defaultRulesPath)
    // The rules file is new in this diff: nothing to lose, no items.
    if (baseText !== undefined) {
      const base = parseRules(baseText)
      const headText = tree.read(defaultRulesPath)
      const head = headText === undefined ? undefined : parseRules(headText)
      if (!base.ok || (head !== undefined && !head.ok)) {
        items.push({
          kind: 'unverified',
          gate: 'rules',
          key: 'rules:removed:unparsed',
          severity: 'error',
          text: `the rules file at the ${base.ok ? 'head' : 'base'} does not load, so deleted rules could not be named`,
          verifiedBy: `a rules file that parses at both ${target.baseLabel} and ${target.headLabel}`
        })
      } else {
        // A head without the file deleted it whole: every id the base held is gone.
        const headIds = head === undefined ? new Set<string>() : ruleIdsOf(head.rules)
        for (const id of ruleIdsOf(base.rules)) {
          if (headIds.has(id)) continue
          items.push({
            kind: 'finding',
            gate: 'rules',
            key: `rules:removed:${id}`,
            severity: 'error',
            text: `rule ${id} is deleted from ${defaultRulesPath} by this diff`
          })
        }
      }
    }
  }

  // C2: guard's fouls over the diff's tests: krudo's own wiring, the files a framework
  // collects as tests, and the claims of the diff. The fouls describe tests, so in
  // application code a timer, a retry setting and a query string are the code itself.
  if (tree === undefined) {
    unreadable('guard')
  } else {
    const texts: FoulsInput['texts'] = new Map()
    const claims: Array<FoulsInput['claims'][number]> = []
    const claimSources = new Map<string, ClaimFileSource>()
    for (const path of present) {
      const text = tree.read(path)
      if (text === undefined) continue
      const read = isClaimFile(path) ? readClaimSource(join(root, path), text) : undefined
      // A TypeScript file that declares no requirement is not a claim, whatever it imports.
      const claim = read !== undefined && !('error' in read) && read.claims.length > 0 ? read : undefined
      if (!isKrudoOwn(path) && !isTestFile(path) && claim === undefined) continue
      texts.set(join(root, path), { text, mtimeMs: 0 })
      if (claim === undefined) continue
      claimSources.set(join(root, path), claim)
      for (const src of claim.claims) {
        claims.push({
          id: src.export,
          code: undefined,
          name: src.name,
          givens: src.givens,
          executors: src.executors.map((e) => e.tag),
          file: path
        })
      }
    }
    const lockText = tree.read('krudo/lock.json')
    const whole = lockText === undefined ? undefined : parseLock(lockText)
    // Only the claims of the diff's files are the diff's business.
    const kept: Record<string, LockFile['claims'][string]> = {}
    for (const [key, claim] of Object.entries(whole?.claims ?? {})) if (changed.has(claim.file)) kept[key] = claim
    const lock: LockFile | undefined = whole === undefined ? undefined : { ...whole, claims: kept }
    const brief = facts.brief
    // The agreements a brief records are read as guard reads them; the brief's type leaves them out.
    const agreements = (brief as { agreements?: NonNullable<FoulsInput['brief']>['agreements'] } | undefined)
      ?.agreements
    const found = fouls({
      claims,
      sources: claimSources,
      lock,
      texts,
      agentsText: tree.read('krudo/AGENTS.md'),
      evidenceAt: undefined,
      ...(brief === undefined
        ? {}
        : { brief: { id: brief.id, rounds: brief.rounds, ...(agreements === undefined ? {} : { agreements }) } })
    })
    // A scan foul names its file by its absolute path, a claim foul by its claim: each is placed under the krudo root when it is a file of the diff.
    const guard: Array<ChangeRawItem> = []
    for (const foul of found.fouls) {
      const atLine = /\(line (\d+)\)\s*$/.exec(foul.message)
      const text = atLine === null ? foul.message : `${foul.message.slice(0, atLine.index).trim()}`
      const named = foul.file.startsWith(`${root}/`) ? relativeTo(root, foul.file) : foul.file
      const file = changed.has(named)
        ? named
        : claims.find((claim) => claim.id === foul.id && changed.has(claim.file))?.file
      const where = file ?? named
      guard.push({
        kind: 'finding',
        gate: 'guard',
        key: `guard:${foul.rule}:${where}:${atLine?.[1] ?? foul.id}`,
        ...(file === undefined ? {} : { path: file }),
        ...(atLine === null ? {} : { line: Number(atLine[1]) }),
        rule: foul.rule,
        severity: 'error',
        text: `${foul.rule}: ${text}`
      })
    }
    // B3: the claims of the diff are guard's business, and the claims gate answers
    // only when a brief is linked. Without one, the claim files the diff holds are
    // answered for by nothing: one unverified item, whatever their number — never
    // silence (A5).
    if (brief === undefined && present.some((path) => isClaimFile(path))) {
      guard.push({
        kind: 'unverified',
        gate: 'guard',
        key: 'guard:claims-without-brief',
        severity: 'error',
        text: 'claim files changed without a linked brief; observe-changed could not run',
        verifiedBy: 'link a brief with --brief <id> and re-run'
      })
    }
    // By file, then line, then what was found: the same diff gives the same list.
    guard.sort(
      (a, b) =>
        (a.path ?? '').localeCompare(b.path ?? '') ||
        (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
        a.key.localeCompare(b.key)
    )
    items.push(...guard)
  }

  // C3: with a linked design, every path of the diff is one its tasks touch. Without one the gate is not-linked.
  const design = facts.design
  // D1: what the change delivers narrows both linked gates. A task it does not
  // name is work another change will do: its paths are not this change's scope,
  // and the interfaces it builds are not this change's contract. An interface
  // belongs to a delivered task when its file is among that task's paths.
  const wanted = facts.delivers
  const tasks = deliveredTasksOf(design, wanted)
  const delivered = tasks === undefined ? undefined : new Set(tasks.flatMap((task) => task.paths.map((p) => p.path)))
  if (design !== undefined && tree === undefined) {
    // The files of the diff are unknown, so whether each is in scope cannot be said.
    unreadable('scope')
  } else if (design !== undefined) {
    // B1: the record files of the linked design are exempt from the scope loop
    // below (isKrudoRecord), so a diff could widen one unchecked. The diff that
    // touches one is named, agreed or not — tampering is about the diff, not
    // the design's state.
    const records = [
      `krudo/designs/${design.id}/design.md`,
      `krudo/designs/${design.id}/interfaces.md`,
      `krudo/designs/${design.id}/tasks.md`,
      `krudo/designs/${design.id}/rules.yaml`
    ]
    for (const path of records) {
      if (!changed.has(path)) continue
      items.push({
        kind: 'finding',
        gate: 'scope',
        key: `scope:${path}:tampered`,
        path,
        severity: 'error',
        text: `${path} is changed by the diff: the record files of design ${design.id} are exempt from the scope gate, and a change could widen them before it is checked`
      })
    }
    if (design.state !== 'agreed') {
      items.push({
        kind: 'finding',
        gate: 'scope',
        key: `scope:${design.id}:not-agreed`,
        severity: 'error',
        text: `the linked design ${design.id} is ${design.state}, not agreed: ${designNext(design)}`
      })
    } else {
      const allowed =
        delivered ??
        new Set(design.phases.flatMap((phase) => phase.tasks.flatMap((task) => task.paths.map((p) => p.path))))
      for (const path of target.files.map((file) => file.path)) {
        if (allowed.has(path) || isKrudoRecord(path)) continue
        items.push({
          kind: 'finding',
          gate: 'scope',
          key: `scope:${path}:drift`,
          path,
          severity: 'error',
          text: `${path} is changed, and no ${delivered === undefined ? '' : 'delivered '}task of design ${design.id} touches it`
        })
      }
    }
  }

  // C4: with a linked design, every interface is implemented at the head, per the sources.
  let contract: ReadonlyArray<ContractStatus> = []
  if (tree !== undefined && design !== undefined) {
    const answered = await contractOf(
      delivered === undefined
        ? design
        : { ...design, interfaces: design.interfaces.filter((iface) => delivered.has(iface.path)) },
      { root, head: target.head, configured: facts.configured, languages: facts.languages, ask: facts.ask },
      tree,
      workingSha
    )
    contract = answered.contract
    items.push(...answered.items)
    push(...answered.sources)
  } else if (design !== undefined) {
    unreadable('contract')
  }

  // C5: with a linked brief, `krudo done` passes over the working tree.
  let claims: ClaimsVerdict | undefined
  const brief = facts.brief
  if (brief !== undefined) {
    if (!atHead) {
      items.push({
        kind: 'unverified',
        gate: 'claims',
        key: `claims:${target.head}:stale`,
        severity: 'error',
        text: `krudo done reads the working tree, which is at ${short(workingSha)} and not at the head ${short(target.head)} of the change`,
        verifiedBy: `a working tree checked out at ${short(target.head)}`
      })
    } else {
      try {
        const workspace = await Effect.runPromise(resolveWorkspace({ start: root }))
        const { verdict } = await verdictOf(workspace)
        claims = {
          brief: brief.id,
          done: verdict.done,
          claimsBeforeCode: reportCard(brief, verdict.fouls).claimsBeforeCode,
          reasons: verdict.reasons
        }
        verdict.reasons.forEach((reason) => {
          items.push({
            kind: 'finding',
            gate: 'claims',
            key: `claims:${reason}`,
            severity: 'error',
            text: `krudo done does not pass: ${reason}`
          })
        })
      } catch (error) {
        items.push({
          kind: 'unverified',
          gate: 'claims',
          key: 'claims:no-workspace',
          severity: 'error',
          text: `krudo done could not run: ${error instanceof Error ? error.message : String(error)}`,
          verifiedBy: 'a krudo root inside a Node project, as krudo done needs'
        })
      }
    }
  }

  // C9: a review exists at the head.
  if (facts.withReview && (facts.review === undefined || facts.review.revision !== target.head)) {
    items.push({
      kind: 'unverified',
      gate: 'review',
      key: `review:none:${target.head}`,
      severity: 'error',
      text: `no review exists at the head ${short(target.head)}`,
      verifiedBy: `krudo change review ${facts.changeId}`
    })
  }

  // A5: the agreed rules of the linked design. The ledger decides: only
  // 'rules agreed' makes the design's rules file binding, and an absent or
  // unreadable file holds none — no verdicts are ever required of a review
  // without them.
  const agreedRules: ReadonlyArray<DesignRule> = (() => {
    if (design === undefined) return []
    if (!decisionsOf(root, design.id).some((decision) => decision.decision === 'rules agreed')) return []
    const read = readDesignRules(root, design.id)
    return read.ok && 'rules' in read ? read.rules : []
  })()
  // The review's answers become gate items: a rule the review dropped is a
  // finding (the breach is the rule, not a line), and one it kept without
  // citing a changed line of the diff — or never answered at the head — is
  // unverified. The verdicts of a review at another revision count for
  // nothing: only a review at the head answers for it. The items run where
  // the review check runs (lint and agree), so a review in progress never
  // reads its own missing answers as what the blocking checks found.
  if (facts.withReview && agreedRules.length > 0) {
    const answered = new Map<string, RuleVerdict>(
      facts.review !== undefined && facts.review.revision === target.head
        ? (facts.review.ruleVerdicts ?? []).map((verdict) => [verdict.id, verdict] as const)
        : []
    )
    // The changed lines cost a git diff, so they are read only when a kept:true
    // verdict exists to check a citation against.
    let changedOf: ReadonlyArray<ChangedLines> | undefined
    const changedAt = (): ReadonlyArray<ChangedLines> => {
      changedOf ??= [...changedLines(root, target.base, target.head).entries()].map(([path, ranges]) => ({
        path,
        ranges
      }))
      return changedOf
    }
    for (const rule of agreedRules) {
      const verdict = answered.get(rule.id)
      if (verdict === undefined) {
        items.push({
          kind: 'unverified',
          gate: 'rules-verdict',
          key: `rules-verdict:${rule.id}:none`,
          severity: 'error',
          text: `rule ${rule.id} has no verdict at the head: the review has not answered it`,
          verifiedBy: `krudo change review ${facts.changeId}`
        })
      } else if (!verdict.kept) {
        items.push({
          kind: 'finding',
          gate: 'rules-verdict',
          key: `rules-verdict:${rule.id}`,
          severity: 'error',
          text: `rule ${rule.id} is not kept: ${rule.text}`
        })
      } else if (!evidenceCited(verdict.evidence, target.files, changedAt())) {
        items.push({
          kind: 'unverified',
          gate: 'rules-verdict',
          key: `rules-verdict:${rule.id}:uncited`,
          severity: 'error',
          text: `the verdict for rule ${rule.id} cites no changed line of the diff`,
          verifiedBy: `krudo change review ${facts.changeId}`
        })
      }
    }
  }

  const statusOf = (gate: ChangeGateName): ChangeGateStatus => {
    // A gate whose link is absent did not run; that is not a pass, and it is nothing to fix either.
    if (gate === 'scope' || gate === 'contract') return design === undefined ? 'not-linked' : statusOfItems(gate)
    if (gate === 'claims') return brief === undefined ? 'not-linked' : statusOfItems(gate)
    if (gate === 'rules-verdict') return agreedRules.length === 0 ? 'not-linked' : statusOfItems(gate)
    return statusOfItems(gate)
  }
  const statusOfItems = (gate: ChangeGateName): ChangeGateStatus => {
    if (items.some((item) => item.gate === gate && item.kind === 'finding')) return 'finding'
    return items.some((item) => item.gate === gate) ? 'unverified' : 'clean'
  }
  const names: ReadonlyArray<ChangeGateName> = facts.withReview
    ? changeGateNames
    : changeGateNames.filter((gate) => gate !== 'review' && gate !== 'rules-verdict')
  const gates = names.map((gate) => ({ gate, status: statusOf(gate) }))

  return { ok: true, revision: target.head, gates, items, contract, claims, coverage, sources }
}
