import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { userInfo } from 'node:os'
import { parseArgs } from 'node:util'
import { hosts, runningHost } from './hosts.js'
import { type Command, err, parse, runEffect, UsageError } from './command.js'
import { head, quiet, good, caution, cmd } from './style.js'
import { claimFiles, relativeTo, resolveWorkspace } from './workspace.js'
import {
  type AgreeRecord,
  agree as agreeEntries,
  diffFingerprint,
  fingerprint,
  lockFile,
  readLock,
  recordChangeApproved,
  recordNotProven,
  writeLock,
  type Change,
  type LockedClaim
} from './lock.js'
import { readClaimSource, type ClaimSource } from './source.js'
import { emit, type Verb, type VerbContext, type VerbResult } from './verb.js'
import {
  read as readBrief,
  save as saveBrief,
  archivedNote,
  type Brief,
  type BriefAgreement,
  type Requirement
} from './briefstore.js'

// ---------------------------------------------------------------------------
// howSent: determine the channel the agreement came through
// ---------------------------------------------------------------------------

/**
 * Determine how the agreement was made: terminal, agent, or elicitation.
 * The caller's own declaration wins: a context that names its channel is
 * taken at its word, ahead of the shell the process runs in. The agent test
 * is the same table of host markers `setup init` writes for (hosts.ts), so
 * every host krudo knows gates its own agrees (F9).
 */
export const howSent = (context?: VerbContext): AgreeRecord['through'] => {
  if (context?.agreedBy === 'elicitation') return 'elicitation'
  if (context?.channel === 'agent') return 'agent'
  if (context?.channel === 'terminal') return 'terminal'
  if (runningHost() !== undefined) return 'agent'
  return 'terminal'
}

/**
 * Whether the call is the user's own word (R9, decision 108): a human at the
 * terminal, or an elicitation the harness put to them. An agent's agree is
 * blocked: the orchestrator never approves, whatever it was asked to agree.
 * An explicit --agent is the caller disqualifying itself: a CI runner with no
 * host-marker env var can say so, and R9 blocks it as it blocks any agent.
 * The flag can only block, never allow — no path makes an agent's call pass
 * as the user's.
 */
export const forTheUser = (context?: VerbContext, agentFlag?: boolean): boolean =>
  agentFlag === true ? false : howSent(context) !== 'agent'

/**
 * The context the CLI sends the daemon for this process (F1): the daemon runs
 * the verb in its own process, so the caller's host marker never reaches
 * `howSent` there — the client declares the channel it knows, and the session
 * applies it. The terminal declares itself as `{ channel: 'terminal' }` so
 * the socket door always has an explicit declaration to work from.
 */
export const daemonContext = (): VerbContext => (howSent() === 'agent' ? { channel: 'agent' } : { channel: 'terminal' })

/**
 * The context a door that never puts a question to the user passes on: a
 * context that carries `agreedBy` names an elicitation the door did not make,
 * so the call is taken for an agent's and the verb's own gate refuses it. A
 * request with no context runs as an agent's too: the daemon cannot tell the
 * CLI from another process on the same socket, so only an explicit
 * `{ channel: 'terminal' }` is the user's word. The MCP door sends its
 * context explicitly and does not use this function.
 */
export const agentDoorContext = (context?: VerbContext): VerbContext =>
  context?.agreedBy !== undefined ? { channel: 'agent' } : context === undefined ? { channel: 'agent' } : context

/** The markers of every host krudo knows, as the blocked answer names them. */
const HOST_MARKERS: string = hosts.flatMap((host) => host.env).join(', ')

/**
 * What a blocked agree says instead (R9). It holds on every blocked path —
 * the call came through the agent channel, the shell carries a host's
 * marker, or the call was routed through a daemon an agent host started —
 * and tells a person where their own word is heard.
 */
export const AGENT_AGREE_NEXT =
  `Only the user agrees. krudo took this call for an agent's: it came through the agent channel, this shell carries an agent host's marker (${HOST_MARKERS}), or the call passed --agent. ` +
  'Put the question to the user. A person agrees from their own terminal, outside the agent host, or by answering the question the MCP server puts to them.' +
  ' If your terminal has none of these markers but agree is still refused, your call may have been routed through a daemon started by an agent host — retry with KRUDO_DAEMON=off.'

/** What a blocked agree says on stderr at every door (F3): the text door is not silent either. */
export const agentAgreeDiagnostics = (): ReadonlyArray<string> => [AGENT_AGREE_NEXT]

// ---------------------------------------------------------------------------
// Who agreed
// ---------------------------------------------------------------------------

/** Reads the git identity for the given directory, falling back to the OS username. */
const readBy = (dir: string): string => {
  try {
    const name = execSync('git config user.name', { cwd: dir, encoding: 'utf8' }).trim()
    const email = execSync('git config user.email', { cwd: dir, encoding: 'utf8' }).trim()
    if (name && email) return `${name} <${email}>`
    if (name) return name
    if (email) return email
  } catch {
    // git not available or no identity configured.
  }
  try {
    return userInfo().username
  } catch {
    return 'unknown'
  }
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/** What one claim contributed to the agree result. */
export interface AgreedEntry {
  readonly key: string
  readonly file: string
  readonly hash: string
  readonly changed: boolean
}

/** The full result of krudo agree (no-brief form). */
export interface AgreeResult {
  readonly agreed: ReadonlyArray<AgreedEntry>
  /** The lock files written, one per package. */
  readonly files: ReadonlyArray<string>
  /** How the agreement was sent. */
  readonly through: AgreeRecord['through']
  /** Set when the call was an agent's: the agreement is refused (R9), nothing is written. */
  readonly blocked?: true | undefined
  /** What to do instead, when blocked. */
  readonly next?: string | undefined
}

/** The result of `krudo brief agree <brief> requirements`. */
export interface BriefRequirementsAgreeResult {
  /** The brief id. */
  readonly brief: string
  /** The state after agreement. */
  readonly state: Brief['state']
  /** All requirements, all agreed. */
  readonly requirements: Brief['requirements']
  /** The rule overrides from krudo.config.ts (shown in every report). */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the krudo root. */
  readonly report: string
  /** The command to run next: krudo brief generate <brief>. */
  readonly next: string
}

// ---------------------------------------------------------------------------
// Brief id detection
// ---------------------------------------------------------------------------

/** Returns true when a string looks like a brief id (b_ + 12 hex chars). */
const isBriefId = (s: string): boolean => /^b_[0-9a-f]{12}$/.test(s)

// ---------------------------------------------------------------------------
// Brief forms handler
// ---------------------------------------------------------------------------

/**
 * Resolves the brief and returns the refusal when it is archived, or
 * undefined. An archived brief is kept for the record, but krudo never acts
 * on it.
 */
const archivedRefusal = async (briefId: string, cwd: string): Promise<string | undefined> => {
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    const pkgPath = ws.packages[0]?.path
    if (pkgPath === undefined) return undefined
    const brief = readBrief(pkgPath, briefId)
    if (brief === undefined) return undefined
    const note = archivedNote(brief)
    return note === undefined ? undefined : `krudo: ${note}`
  } catch {
    return undefined
  }
}

/**
 * Handles `krudo brief agree <brief> <state-word>` and sub-forms.
 * Called when the first positional is a brief id.
 */
const runBriefForm = async (
  briefId: string,
  stateWord: string | undefined,
  restArgs: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  // An archived brief is kept for the record, but krudo never acts on it.
  const archived = await archivedRefusal(briefId, cwd)
  if (archived !== undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [archived]
    }
  }

  if (stateWord === undefined) {
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: a brief id requires a state word\n\nForms:\n  krudo brief agree <brief> requirements\n  krudo brief agree <brief> rule "<rule>" --reason "<why>"\n  krudo brief agree <brief> tests [--amend --reason "<why>"]`
      ]
    }
  }

  if (stateWord === 'requirements') {
    return runBriefRequirements(briefId, restArgs, cwd, context)
  }

  if (stateWord === 'rule') {
    return runBriefRule(briefId, restArgs, cwd, context)
  }

  if (stateWord === 'proposal') {
    return runBriefProposal(briefId, restArgs, cwd, context)
  }

  if (stateWord === 'proposals') {
    return runBriefProposals(briefId, restArgs, cwd, context)
  }

  if (stateWord === 'pass') {
    return runBriefPass(briefId, restArgs, cwd, context)
  }

  if (stateWord === 'tests') {
    return runBriefTests(briefId, restArgs, cwd, context)
  }

  if (stateWord === 'change') {
    return runBriefChange(briefId, restArgs, cwd, context)
  }

  return {
    exit: 2,
    result: { agreed: [], files: [], through: 'terminal' },
    text: '',
    diagnostics: [
      `krudo: unknown state word "${stateWord}" for a brief\n\nForms:\n  krudo brief agree <brief> requirements\n  krudo brief agree <brief> rule "<rule>" --reason "<why>"\n  krudo brief agree <brief> proposal <n>\n  krudo brief agree <brief> proposals [n,n] [--pass n,n] [--reason "<why>"]\n  krudo brief agree <brief> pass <n> [--reason "<why>"]\n  krudo brief agree <brief> tests [--amend --reason "<why>"]\n  krudo brief agree <brief> change <n>`
    ]
  }
}

/** Handles `krudo brief agree <brief> requirements`. */
const runBriefRequirements = async (
  briefId: string,
  _rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  // Find the package — search from cwd upward.
  let pkgPath: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
  } catch (e) {
    // A resolution failure is its own message: at the top of a repository where
    // several projects use krudo, the advice to run from inside one is lost if
    // it is swallowed into "no brief here".
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here\n\nTo start a new brief: krudo brief "<text>"`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here\n\nTo start a new brief: krudo brief "<text>"`]
    }
  }

  // Must be in state requirements to agree requirements.
  if (brief.state !== 'requirements') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is in state "${brief.state}", not "requirements"\n\nRun: krudo brief "${brief.text}" to start a new brief`
      ]
    }
  }

  const through = howSent(context)
  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const by = readBy(cwd)

  // Record how long after the last question this agreement came.
  const lastQuestionAt =
    brief.questions.length > 0
      ? new Date(brief.questions[brief.questions.length - 1]!.askedAt).getTime()
      : new Date(brief.openedAt).getTime()
  const afterMs = Math.max(0, new Date(at).getTime() - lastQuestionAt)

  // Mark every requirement agreed.
  const agreementRecord = { by, at, through, afterMs }
  const agreedRequirements = brief.requirements.map((req) => ({ ...req, agreed: true }))

  const newAgreement: BriefAgreement = { type: 'requirements', by, at, through }
  const updatedBrief: Brief = {
    ...brief,
    state: 'agreed',
    requirements: agreedRequirements,
    ruleOverrides: brief.ruleOverrides.map((r) => ({
      ...r,
      agreed: { ...r.agreed }
    })),
    agreements: [...(brief.agreements ?? []), newAgreement]
  }

  const ws = await runEffect(resolveWorkspace({ start: cwd }))
  const briefFilePath = saveBrief(pkgPath, updatedBrief)
  const briefFileRelative = relative(ws.root, briefFilePath)

  const result: BriefRequirementsAgreeResult = {
    brief: briefId,
    state: 'agreed',
    requirements: agreedRequirements,
    ruleOverrides: [],
    report: briefFileRelative,
    next: `krudo brief generate ${briefId}`
  }

  // We return as AgreeResult to satisfy the verb contract (the extra fields are
  // passed through the JSON result by the docs.test). Store the brief result
  // in a wrapper.
  return {
    exit: 0,
    result: {
      agreed: [],
      files: [briefFileRelative],
      through,
      // Extra fields for the brief form (cast away unused fields in AgreeResult).
      ...result
    } as unknown as AgreeResult,
    text: [
      head(`Brief ${briefId} requirements agreed.`),
      quiet(`  by: ${agreementRecord.by}`),
      quiet(`  through: ${through}`),
      quiet(`  afterMs: ${afterMs}`),
      ``,
      `${quiet('Next:')} ${cmd(`krudo brief generate ${briefId}`)}`
    ].join('\n'),
    diagnostics: []
  }
}

/** Handles `krudo brief agree <brief> rule "<rule>" --reason "<why>"`. */
const runBriefRule = async (
  briefId: string,
  rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: {
        reason: { type: 'string' },
        json: { type: 'boolean' },
        root: { type: 'string' }
      }
    }) as typeof parsed
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }

  const ruleText = parsed.positionals[0]
  const reason = parsed.values['reason'] as string | undefined

  if (!ruleText) {
    throw new UsageError({ message: 'krudo brief agree <brief> rule requires the rule text as a positional argument' })
  }
  if (!reason) {
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: --reason is required for krudo brief agree <brief> rule`]
    }
  }

  // Find the package.
  let pkgPath: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
  } catch (e) {
    // A resolution failure is its own message: at the top of a repository where
    // several projects use krudo, the advice to run from inside one is lost if
    // it is swallowed into "no brief here".
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const through = howSent(context)
  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const by = readBy(cwd)

  const lastQuestionAt =
    brief.questions.length > 0
      ? new Date(brief.questions[brief.questions.length - 1]!.askedAt).getTime()
      : new Date(brief.openedAt).getTime()
  const afterMs = Math.max(0, new Date(at).getTime() - lastQuestionAt)

  const narrowing = {
    rule: ruleText,
    reason,
    agreed: { by, at, through, afterMs }
  }

  const newAgreement: BriefAgreement = { type: 'rule', by, at, through }
  const updatedBrief: Brief = {
    ...brief,
    ruleOverrides: [...brief.ruleOverrides, narrowing],
    agreements: [...(brief.agreements ?? []), newAgreement]
  }

  const ws = await runEffect(resolveWorkspace({ start: cwd }))
  const briefFilePath = saveBrief(pkgPath, updatedBrief)
  const briefFileRelative = relative(ws.root, briefFilePath)

  return {
    exit: 0,
    result: { agreed: [], files: [briefFileRelative], through } as AgreeResult,
    text: [
      `Rule narrowed for brief ${briefId}:`,
      `  rule: "${ruleText}"`,
      `  reason: ${reason}`,
      `  agreed by: ${by} (${through})`,
      ``,
      `This narrowing holds for this brief only.`
    ].join('\n'),
    diagnostics: []
  }
}

// ---------------------------------------------------------------------------
// runBriefTests — `krudo brief agree <brief> tests`
// ---------------------------------------------------------------------------

/** Handles `krudo brief agree <brief> tests [--amend --reason "<why>"]`. */
const runBriefTests = async (
  briefId: string,
  rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: {
        amend: { type: 'boolean' },
        reason: { type: 'string' },
        json: { type: 'boolean' },
        root: { type: 'string' }
      }
    }) as typeof parsed
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }
  const amend = parsed.values['amend'] === true
  const reason = parsed.values['reason'] as string | undefined

  if (amend && !reason) {
    // A re-agree is a deliberate act on a frozen brief: without the reason on
    // the record, the gate cannot tell it from an accident.
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: --reason is required with --amend`]
    }
  }

  // Find the package.
  let pkgPath: string | undefined
  let wsRoot: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
    wsRoot = ws.root
  } catch (e) {
    // A resolution failure is its own message: at the top of a repository where
    // several projects use krudo, the advice to run from inside one is lost if
    // it is swallowed into "no brief here".
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  if (!amend && brief.state !== 'proposed') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is in state "${brief.state}", not "proposed"\n\nTo freeze tests, the brief must be in state proposed (after krudo generate).\n\nTo re-agree tests on a frozen brief — for example, if the generated claims contained broken helpers that you fixed — run: krudo brief agree ${briefId} tests --amend --reason '<why>'`
      ]
    }
  }

  // --amend is the escape hatch for a frozen brief whose tests changed after
  // the freeze; on any other state there is nothing frozen to re-agree.
  if (amend && brief.state !== 'frozen') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is in state "${brief.state}", not "frozen"\n\n--amend re-agrees the tests of a frozen brief.`
      ]
    }
  }

  const through = howSent(context)
  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const by = readBy(cwd)

  // For each placed claim file, write a lock entry.
  const appliedPaths = brief.applied as ReadonlyArray<string>

  // Every missing placed file is named together, so a broken placement is
  // fixed in one pass instead of one failure per run. Nothing is written
  // while any applied file is missing.
  const missing: Array<string> = []
  for (const relPath of appliedPaths) {
    const absPath = relPath.startsWith('/') ? relPath : `${pkgPath}/${relPath}`
    try {
      readFileSync(absPath, 'utf8')
    } catch {
      missing.push(relPath)
    }
  }
  if (missing.length > 0) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through },
      text: '',
      diagnostics: [`krudo: placed files missing:\n${missing.map((p) => `  ${p}`).join('\n')}`]
    }
  }

  const entries: Array<{
    claim: { readonly id: string; readonly code: string | undefined }
    fp: ReturnType<typeof fingerprint>
    file: string
  }> = []

  for (const relPath of appliedPaths) {
    const absPath = relPath.startsWith('/') ? relPath : `${pkgPath}/${relPath}`
    let text: string
    try {
      text = readFileSync(absPath, 'utf8')
    } catch {
      return {
        exit: 1,
        result: { agreed: [], files: [], through },
        text: '',
        diagnostics: [`krudo: could not read placed file ${relPath}`]
      }
    }

    const sourceResult = readClaimSource(absPath, text)
    if ('error' in sourceResult) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through },
        text: '',
        diagnostics: [`krudo: ${relPath}: ${sourceResult.error}`]
      }
    }

    for (const claimSrc of sourceResult.claims) {
      if (claimSrc.unreadable !== undefined) continue
      const minimalClaim = {
        id: claimSrc.export,
        name: claimSrc.name,
        givens: claimSrc.givens,
        executors: claimSrc.executors.map((e) => e.tag)
      }
      try {
        const fp = fingerprint(minimalClaim, claimSrc)
        entries.push({
          claim: { id: claimSrc.export, code: undefined },
          fp,
          file: relPath
        })
      } catch {
        // Fingerprint failed: skip this claim.
      }
    }
  }

  // Write the lock entries with the brief id. agree() moves the old hash into
  // history wherever the fingerprint changed, so the re-agree keeps the chain.
  const agreeRecord: AgreeRecord = { by, at, through, brief: briefId }
  await agreeEntries({ pkgPath, entries, agreed: agreeRecord })

  // Update the brief: frozen, as before. A re-agree keeps it frozen and marks
  // itself on the brief and on the agreement, so the record shows what happened.
  const newAgreement: BriefAgreement = { type: 'tests', by, at, through, ...(amend ? { amend: true as const } : {}) }
  const frozenBrief: Brief = {
    ...brief,
    state: 'frozen' as const,
    ...(amend ? { testsAmended: true } : {}),
    agreements: [...(brief.agreements ?? []), newAgreement]
  }
  const briefFilePath = saveBrief(pkgPath, frozenBrief)
  const briefFileRelative = wsRoot ? relative(wsRoot, briefFilePath) : briefFilePath

  const claimKeys = entries.map((e) => e.claim.id)
  return {
    exit: 0,
    result: {
      agreed: entries.map((e) => ({ key: e.claim.id, file: e.file, hash: e.fp.hash, changed: false })),
      files: [briefFileRelative],
      through,
      brief: briefId,
      state: 'frozen',
      claims: claimKeys.map((k) => ({ key: k, file: '', hash: '' })),
      report: briefFileRelative,
      next: 'krudo done'
    } as unknown as AgreeResult,
    text: [
      amend ? head(`Brief ${briefId}: tests re-frozen.`) : head(`Brief ${briefId}: tests frozen.`),
      `  agreed: ${entries.length} claim${entries.length === 1 ? '' : 's'}`,
      ``,
      `${quiet('Next:')} ${cmd('krudo done')}`
    ].join('\n'),
    diagnostics: []
  }
}

// ---------------------------------------------------------------------------
// runBriefChange — `krudo brief agree <brief> change <n>`
// ---------------------------------------------------------------------------

/** A change request stored on the brief. */
interface StoredChangeRequest {
  readonly n: number
  readonly status: 'pending' | 'agreed'
  readonly claim: string
  readonly claimName: string
  readonly newRequirement: string
  readonly reason: string
  readonly observeTexts: ReadonlyArray<{ readonly boundary: string; readonly text: string }>
  /**
   * Whether this is an implementation confirmation or a genuine new requirement.
   *
   * - `'confirmation'`: observe is already correct; the question is about how
   *   act reaches the outcome. Approving leaves the brief frozen and heal runs
   *   immediately — no generate cycle needed.
   * - `'new-requirement'`: the answer adds observable behaviour not in observe.
   *   Approving triggers the full generate → agree tests cycle.
   *
   * Absent on legacy change requests (created before this field existed);
   * treated as `'new-requirement'` for safety.
   */
  readonly refusalKind?: 'confirmation' | 'new-requirement'
}

/** Handles `krudo brief agree <brief> change <n>`. */
const runBriefChange = async (
  briefId: string,
  rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  const nStr = rest[0]
  const n = nStr !== undefined ? parseInt(nStr, 10) : NaN
  if (isNaN(n) || n <= 0) {
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: agree change requires a change request number (e.g. krudo brief agree ${briefId} change 1)`]
    }
  }

  // Find the package.
  let pkgPath: string | undefined
  let wsRoot: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
    wsRoot = ws.root
  } catch (e) {
    // A resolution failure is its own message: at the top of a repository where
    // several projects use krudo, the advice to run from inside one is lost if
    // it is swallowed into "no brief here".
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const changeRequests = (brief.changeRequests ?? []) as ReadonlyArray<StoredChangeRequest>
  const pendingRequests = changeRequests.filter((r) => r.status === 'pending')
  const changeRequest = changeRequests.find((r) => r.n === n)

  if (changeRequest === undefined || changeRequest.status !== 'pending') {
    const pendingNums = pendingRequests.map((r) => r.n).join(', ')
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: no pending change request ${n} on brief ${briefId}\n\nPending requests: ${pendingNums || 'none'}`
      ]
    }
  }

  const through = howSent(context)
  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const by = readBy(cwd)

  // Record the approval on the lock entry for the claim.
  const lock = readLock(pkgPath)
  if (lock !== undefined) {
    const updatedLock = recordChangeApproved(lock, changeRequest.claim, { n, by, at })
    writeLock(pkgPath, updatedLock)
  }

  // A change agreed on a frozen brief is an amendment: the brief is marked,
  // and the new requirement carries the mark so generate writes it alone. The
  // product already changed — that is why the heal raised the request — so the
  // claim describes behaviour that exists, and its test must pass.
  const isAmendment = brief.state === 'frozen' || brief.amendment === true

  // A confirmation change request means observe is already correct — the
  // question was about how act reaches the outcome, not what the outcome is.
  // For confirmations on a frozen brief, we can leave the brief frozen and let
  // heal run immediately without a generate → agree tests cycle.
  const isConfirmation = (changeRequest.refusalKind ?? 'new-requirement') === 'confirmation'
  const stayFrozen = isAmendment && isConfirmation

  // Mark the change request as agreed.
  const updatedChangeRequests = changeRequests.map((r) =>
    r.n === n ? { ...r, status: 'agreed' as const, agreedBy: by, agreedAt: at, agreedThrough: through } : r
  )

  const newAgreement: BriefAgreement = { type: 'change', by, at, through }
  const agreements = [...(brief.agreements ?? []), newAgreement]

  let updatedBrief: Brief
  if (stayFrozen) {
    // Confirmation on a frozen brief: record the approval, stay frozen.
    // No new requirement is added — the question was about act mechanics only.
    updatedBrief = {
      ...brief,
      changeRequests: updatedChangeRequests,
      agreements
    }
  } else {
    // Add the new requirement from the change request to the brief.
    const maxN = brief.requirements.length > 0 ? Math.max(...brief.requirements.map((r) => r.n)) : 0
    const newReq: Requirement = {
      n: maxN + 1,
      name: changeRequest.newRequirement,
      outcome: 'constrained',
      givens: [],
      placement: {
        feature: brief.requirements.find((r) => r.name === changeRequest.claimName)?.placement.feature ?? 'Unknown',
        existing: false,
        reason: changeRequest.reason
      },
      behaviour: isAmendment ? 'existing' : 'new',
      covers: [changeRequest.claim],
      agreed: true,
      ...(isAmendment ? { amendment: true } : {})
    }

    // The brief goes back to agreed so generate can run with the updated requirement.
    updatedBrief = {
      ...brief,
      ...(isAmendment ? { amendment: true } : {}),
      state: 'agreed',
      changeRequests: updatedChangeRequests,
      requirements: [...brief.requirements, newReq],
      agreements
    }
  }

  const briefFilePath = saveBrief(pkgPath, updatedBrief)
  const briefFileRelative = wsRoot ? relative(wsRoot, briefFilePath) : briefFilePath

  // Build the display text: show the old observe texts beside the new requirement.
  const observeLines = changeRequest.observeTexts.map((o) => `  ${o.boundary}: ${o.text}`).join('\n')
  const nextStep = stayFrozen ? `krudo claim heal ${briefId} ${changeRequest.claim}` : `krudo brief generate ${briefId}`
  const displayText = [
    head(`Change request ${n} approved for brief ${briefId}.`),
    ...(stayFrozen
      ? [quiet('Implementation confirmation: the brief stays frozen — run heal immediately.')]
      : isAmendment
        ? [quiet('This is an amendment: the claims already frozen are not touched.')]
        : []),
    ``,
    `Claim: ${changeRequest.claimName}`,
    `New requirement: ${changeRequest.newRequirement}`,
    `Reason: ${changeRequest.reason}`,
    ``,
    `Original observes:`,
    observeLines,
    ``,
    `Agreed by: ${by} (${through})`,
    ``,
    `${quiet('Next:')} ${cmd(nextStep)}`
  ].join('\n')

  return {
    exit: 0,
    result: {
      agreed: [],
      files: [briefFileRelative],
      through,
      brief: briefId,
      state: stayFrozen ? 'frozen' : 'agreed',
      changeRequest,
      observeTexts: changeRequest.observeTexts,
      report: briefFileRelative,
      next: nextStep
    } as unknown as AgreeResult,
    text: displayText,
    diagnostics: []
  }
}

/** A gap proposal stored on the brief. */
interface StoredProposal {
  readonly n: number
  readonly sentence: string
  readonly kind: string
  readonly feature: string
  readonly why: string
  readonly status: 'pending' | 'agreed' | 'passed-over'
  /** Why the proposal was passed over. Said only on one that was. */
  readonly passedOverReason?: string | undefined
  /** When the proposal was passed over. Present only when status is 'passed-over'. */
  readonly passedOverAt?: string | undefined
}

/**
 * The requirement a closed proposal becomes: the sentence is the name, the
 * outcome is constrained, the placement comes from the proposal. Numbered
 * after the requirements the given list already holds, so closing several
 * proposals in one batch numbers them in order.
 */
const requirementOfProposal = (
  proposal: StoredProposal,
  requirements: Brief['requirements'],
  isAmendment: boolean
): Requirement => ({
  n: (requirements.length > 0 ? Math.max(...requirements.map((r) => r.n)) : 0) + 1,
  name: proposal.sentence,
  outcome: 'constrained',
  givens: [],
  placement: {
    feature: proposal.feature,
    existing: false,
    reason: proposal.why
  },
  behaviour: 'new',
  covers: [],
  agreed: true,
  ...(isAmendment ? { amendment: true } : {})
})

/**
 * Parses a comma-separated list of proposal numbers, e.g. "1,3".
 * Anything that is not a positive number is a usage error.
 */
const parseNumberList = (value: string): ReadonlyArray<number> => {
  const numbers = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => parseInt(part, 10))
  if (numbers.length === 0 || numbers.some((n) => isNaN(n) || n <= 0)) {
    throw new UsageError({ message: `not a list of proposal numbers: "${value}" (e.g. "1,3")` })
  }
  return numbers
}

/** Handles `krudo brief agree <brief> proposal <n>`. */
const runBriefProposal = async (
  briefId: string,
  rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {
          // Flags tolerated today stay tolerated; parse and ignore them.
          reason: { type: 'string' },
          json: { type: 'boolean' },
          root: { type: 'string' }
        }
      })
    } catch (e) {
      throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
    }
  })()

  // Space-separated numbers never reach any parser below; reject them here
  // so nothing is agreed by accident.
  if (parsed.positionals.length > 1) {
    const allInts = parsed.positionals.every((p) => /^[1-9]\d*$/.test(p))
    const hint = allInts
      ? `proposal takes one number — to agree multiple at once: proposals ${parsed.positionals.join(',')}`
      : `proposal takes one number`
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${hint}\n\nForm: krudo brief agree ${briefId} proposal 4`]
    }
  }

  // The first positional is the number.
  const nStr = parsed.positionals[0]
  const n = nStr !== undefined ? parseInt(nStr, 10) : NaN
  if (isNaN(n) || n <= 0) {
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: agree proposal requires a proposal number (e.g. krudo brief agree ${briefId} proposal 1)`]
    }
  }

  // Find the package.
  let pkgPath: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
  } catch (e) {
    // A resolution failure is its own message: at the top of a repository where
    // several projects use krudo, the advice to run from inside one is lost if
    // it is swallowed into "no brief here".
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  // A proposal can be agreed while the brief is in gap-check, or on a frozen
  // brief: a gap found during the build is an amendment. Either way the new
  // requirement joins the brief; on a frozen brief the brief is marked as
  // amended and goes back to gap-check so generate can write the claim.
  if (brief.state !== 'gap-check' && brief.state !== 'frozen') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is in state "${brief.state}", not "gap-check"\n\nA gap can be agreed while the brief is in gap-check, or after it is frozen, as an amendment.`
      ]
    }
  }
  const isAmendment = brief.state === 'frozen' || brief.amendment === true

  const proposals = brief.proposals as ReadonlyArray<StoredProposal>
  const pendingProposals = proposals.filter((p) => p.status === 'pending')
  const proposal = proposals.find((p) => p.n === n)

  if (proposal === undefined) {
    const pendingNums = pendingProposals.map((p) => p.n).join(', ')
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: no pending proposal ${n} on brief ${briefId}\n\nPending proposals: ${pendingNums || 'none'}`
      ]
    }
  }

  if (proposal.status !== 'pending') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: proposal ${n} is not pending (status: ${proposal.status})`]
    }
  }

  const through = howSent(context)
  const ws = await runEffect(resolveWorkspace({ start: cwd }))
  const briefFilePath = (() => {
    try {
      return relative(ws.root, `${pkgPath}/krudo/briefs/${briefId}.json`)
    } catch {
      return `${pkgPath}/krudo/briefs/${briefId}.json`
    }
  })()

  // The new requirement: name = sentence, outcome = constrained, placement from proposal.
  const newReq: Requirement = requirementOfProposal(proposal, brief.requirements, isAmendment)

  // Mark the proposal as agreed.
  const updatedProposals = proposals.map((p) => (p.n === n ? { ...p, status: 'agreed' as const } : p))
  const pendingRemain = updatedProposals.some((p) => p.status === 'pending')

  const updatedBrief: Brief = {
    ...brief,
    ...(isAmendment ? { amendment: true } : {}),
    state: brief.state === 'frozen' ? 'gap-check' : brief.state,
    requirements: [...brief.requirements, newReq],
    proposals: updatedProposals
  }

  saveBrief(pkgPath, updatedBrief)

  const next = pendingRemain
    ? `Settle the rest in one batch: ${cmd(`\`krudo brief agree ${briefId} proposals --pass <n,n>\``)}, then run ${cmd(
        `\`krudo brief generate ${briefId}\``
      )}.`
    : `${good('Every gap is settled.')} Run ${cmd(`\`krudo brief generate ${briefId}\``)} to write the claims.`

  return {
    exit: 0,
    result: {
      agreed: [],
      files: [briefFilePath],
      through,
      brief: briefId,
      state: updatedBrief.state,
      requirement: newReq,
      report: briefFilePath,
      next
    } as unknown as AgreeResult,
    text: [
      ...(isAmendment
        ? [head(`Proposal ${n} agreed as amendment requirement ${newReq.n}.`)]
        : [head(`Proposal ${n} agreed as requirement ${newReq.n}.`)]),
      quiet(`  sentence: ${proposal.sentence}`),
      quiet(`  feature: ${proposal.feature}`),
      ``,
      next
    ].join('\n'),
    diagnostics: []
  }
}

/**
 * Remembers a passed-over gap as a lesson (F8): what was declined and why.
 * The memory is a sink: when it cannot be written the pass-over still stands
 * on the brief, where `krudo recall search` reads it.
 */
const rememberPassOver = async (
  root: string,
  brief: Brief,
  proposals: ReadonlyArray<StoredProposal>,
  reason: string | undefined
): Promise<void> => {
  try {
    const { memoryOf } = await import('./roleport.js')
    const memory = await memoryOf(root)
    try {
      for (const proposal of proposals) {
        await memory.remember({
          kind: 'lesson',
          text: `Gap ${proposal.n} of brief ${brief.id} was passed over: "${proposal.sentence}" — ${reason ?? 'no reason was given'}`,
          tags: brief.requirements.map((r) => r.placement.feature)
        })
      }
    } finally {
      if (process.env['KRUDO_SESSION'] !== '1') await memory.close()
    }
  } catch {
    // Memory unavailable: the pass-over stands.
  }
}

/**
 * Handles `krudo brief agree <brief> pass <n>`.
 *
 * Passes one pending gap over: the proposal is marked passed-over and no
 * requirement is written for it. Only the user runs it, like every agree form.
 */
const runBriefPass = async (
  briefId: string,
  rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {
          reason: { type: 'string' },
          // The verb's own flags may still be in rest; parse and ignore them.
          json: { type: 'boolean' },
          root: { type: 'string' }
        }
      })
    } catch (e) {
      throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
    }
  })()

  // Space-separated numbers never reach any parser below; reject them
  // here so nothing is passed over by accident.
  if (parsed.positionals.length > 1) {
    const allInts = parsed.positionals.every((p) => /^[1-9]\d*$/.test(p))
    const hint = allInts
      ? `pass takes one number — to pass multiple over at once: proposals --pass ${parsed.positionals.join(',')}`
      : `pass takes one number`
    throw new UsageError({
      message: `${hint}\n\nForm: krudo brief agree ${briefId} pass 4`
    })
  }

  // The first positional is the number.
  const nStr = parsed.positionals[0]
  const n = nStr !== undefined ? parseInt(nStr, 10) : NaN
  if (isNaN(n) || n <= 0) {
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: agree pass requires a proposal number (e.g. krudo brief agree ${briefId} pass 1)`]
    }
  }
  const reason = parsed.values['reason']

  // Find the package.
  let pkgPath: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
  } catch (e) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  // The same states as agreeing a proposal: gap-check, or frozen as an amendment.
  if (brief.state !== 'gap-check' && brief.state !== 'frozen') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is in state "${brief.state}", not "gap-check"\n\nA gap can be passed over while the brief is in gap-check, or after it is frozen.`
      ]
    }
  }

  const proposals = brief.proposals as ReadonlyArray<StoredProposal>
  const pendingProposals = proposals.filter((p) => p.status === 'pending')
  const proposal = proposals.find((p) => p.n === n)

  if (proposal === undefined) {
    const pendingNums = pendingProposals.map((p) => p.n).join(', ')
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: no pending proposal ${n} on brief ${briefId}\n\nPending proposals: ${pendingNums || 'none'}`
      ]
    }
  }

  if (proposal.status !== 'pending') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: proposal ${n} is not pending (status: ${proposal.status})`]
    }
  }

  const through = howSent(context)
  const ws = await runEffect(resolveWorkspace({ start: cwd }))
  const briefFilePath = (() => {
    try {
      return relative(ws.root, `${pkgPath}/krudo/briefs/${briefId}.json`)
    } catch {
      return `${pkgPath}/krudo/briefs/${briefId}.json`
    }
  })()

  // Mark the proposal as passed over, with the reason when one was given.
  // The time is written even when no reason was given.
  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const updatedProposals = proposals.map((p) =>
    p.n === n
      ? {
          ...p,
          status: 'passed-over' as const,
          passedOverAt: at,
          ...(reason !== undefined ? { passedOverReason: reason } : {})
        }
      : p
  )
  const pendingRemain = updatedProposals.some((p) => p.status === 'pending')

  const updatedBrief: Brief = { ...brief, proposals: updatedProposals }
  saveBrief(pkgPath, updatedBrief)
  await rememberPassOver(ws.root, brief, [proposal], reason)

  const next = pendingRemain
    ? `Run ${cmd(`\`krudo brief generate ${briefId}\``)} again when you have settled every gap.`
    : `${good('Every gap is settled.')} Run ${cmd(`\`krudo brief generate ${briefId}\``)} to write the claims.`

  return {
    exit: 0,
    result: {
      agreed: [],
      files: [briefFilePath],
      through,
      brief: briefId,
      state: updatedBrief.state,
      report: briefFilePath,
      next
    } as unknown as AgreeResult,
    text: [
      caution(`Proposal ${n} passed over.`),
      `  sentence: ${proposal.sentence}`,
      ...(reason !== undefined ? [`  reason: ${reason}`] : []),
      ``,
      next
    ].join('\n'),
    diagnostics: []
  }
}

/**
 * Handles `krudo brief agree <brief> proposals [n,n] [--pass n,n] [--reason "<why>"]`.
 *
 * Settles the gaps in one batch, the way the walkthrough interview ends: the
 * named proposals are closed as requirements, the ones given to --pass are
 * passed over, in one atomic write. Bare `proposals` closes every pending
 * gap. Nothing is applied unless every number is valid.
 */
const runBriefProposals = async (
  briefId: string,
  rest: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {
          pass: { type: 'string' },
          reason: { type: 'string' },
          // The verb's own flags may still be in rest; parse and ignore them.
          json: { type: 'boolean' },
          root: { type: 'string' }
        }
      })
    } catch (e) {
      throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
    }
  })()

  // Space-separated numbers never reach the comma-list parser; reject
  // them here so the batch is never half-applied.
  if (parsed.positionals.length > 1) {
    const allInts = parsed.positionals.every((p) => /^[1-9]\d*$/.test(p))
    const hint = allInts
      ? `proposal numbers are comma-separated in one argument: proposals ${parsed.positionals.join(',')}`
      : `proposals takes one comma-separated list of numbers`
    throw new UsageError({
      message: `${hint}\n\nForm: krudo brief agree ${briefId} proposals 4,5 --pass 2`
    })
  }

  const closeArg = parsed.positionals[0]
  const closeNamed = closeArg !== undefined ? parseNumberList(closeArg) : []
  const passValue = parsed.values['pass']
  const passNumbers = passValue !== undefined ? parseNumberList(passValue) : []
  const reason = parsed.values['reason']

  // Find the package.
  let pkgPath: string | undefined
  try {
    const ws = await runEffect(resolveWorkspace({ start: cwd }))
    pkgPath = ws.packages[0]?.path
  } catch (e) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${e instanceof Error ? e.message : String(e)}`]
    }
  }

  if (!pkgPath) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  const brief = readBrief(pkgPath, briefId)
  if (brief === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: no brief ${briefId} here`]
    }
  }

  // The same states as agreeing one proposal: gap-check, or frozen as an amendment.
  if (brief.state !== 'gap-check' && brief.state !== 'frozen') {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: brief ${briefId} is in state "${brief.state}", not "gap-check"\n\nGaps can be settled in a batch while the brief is in gap-check, or after it is frozen.`
      ]
    }
  }
  const isAmendment = brief.state === 'frozen' || brief.amendment === true

  const proposals = brief.proposals as ReadonlyArray<StoredProposal>
  const pending = proposals.filter((p) => p.status === 'pending')

  // Bare `proposals` closes every pending gap — unless --pass names the
  // ones to decline, in which case nothing is closed and only those are
  // passed over.
  const toClose = closeArg !== undefined ? closeNamed : passValue !== undefined ? [] : pending.map((p) => p.n)

  if (toClose.length === 0 && passNumbers.length === 0) {
    return {
      exit: 2,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [
        `krudo: nothing to settle on brief ${briefId}\n\nPending proposals: ${pending.map((p) => p.n).join(', ') || 'none'}`
      ]
    }
  }

  // A number cannot be both closed and passed over.
  const overlap = toClose.filter((n) => passNumbers.includes(n))
  if (overlap.length > 0) {
    throw new UsageError({
      message: `proposal${overlap.length === 1 ? '' : 's'} ${overlap.join(', ')} cannot be both closed and passed over`
    })
  }

  // Validate everything before anything is applied: the batch is atomic.
  const pendingNums = pending.map((p) => p.n).join(', ')
  for (const n of [...toClose, ...passNumbers]) {
    const proposal = proposals.find((p) => p.n === n)
    if (proposal === undefined) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'terminal' },
        text: '',
        diagnostics: [
          `krudo: no pending proposal ${n} on brief ${briefId}\n\nPending proposals: ${pendingNums || 'none'}`
        ]
      }
    }
    if (proposal.status !== 'pending') {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'terminal' },
        text: '',
        diagnostics: [`krudo: proposal ${n} is not pending (status: ${proposal.status})`]
      }
    }
  }

  const through = howSent(context)
  const ws = await runEffect(resolveWorkspace({ start: cwd }))
  const briefFilePath = (() => {
    try {
      return relative(ws.root, `${pkgPath}/krudo/briefs/${briefId}.json`)
    } catch {
      return `${pkgPath}/krudo/briefs/${briefId}.json`
    }
  })()

  // Apply: one requirement per closed proposal, numbered in order.
  let workingRequirements = [...brief.requirements]
  const newRequirements: Array<Requirement> = []
  for (const n of [...toClose].sort((a, b) => a - b)) {
    const proposal = proposals.find((p) => p.n === n)!
    const requirement = requirementOfProposal(proposal, workingRequirements, isAmendment)
    workingRequirements = [...workingRequirements, requirement]
    newRequirements.push(requirement)
  }

  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const updatedProposals = proposals.map((p) => {
    if (toClose.includes(p.n)) return { ...p, status: 'agreed' as const }
    if (passNumbers.includes(p.n)) {
      return {
        ...p,
        status: 'passed-over' as const,
        passedOverAt: at,
        ...(reason !== undefined ? { passedOverReason: reason } : {})
      }
    }
    return p
  })
  const pendingRemain = updatedProposals.some((p) => p.status === 'pending')

  const updatedBrief: Brief = {
    ...brief,
    ...(isAmendment ? { amendment: true } : {}),
    state: brief.state === 'frozen' ? 'gap-check' : brief.state,
    requirements: workingRequirements,
    proposals: updatedProposals
  }
  saveBrief(pkgPath, updatedBrief)
  await rememberPassOver(
    ws.root,
    brief,
    updatedProposals.filter((p) => passNumbers.includes(p.n)),
    reason
  )

  const next = pendingRemain
    ? `Run ${cmd(`\`krudo brief generate ${briefId}\``)} again when you have settled every gap.`
    : `${good('Every gap is settled.')} Run ${cmd(`\`krudo brief generate ${briefId}\``)} to write the claims.`

  const closedDesc =
    toClose.length > 0
      ? toClose
          .slice()
          .sort((a, b) => a - b)
          .join(', ')
      : 'none'
  const reqDesc = newRequirements.map((r) => r.n).join(', ')
  const passDesc = passNumbers
    .slice()
    .sort((a, b) => a - b)
    .join(', ')

  return {
    exit: 0,
    result: {
      agreed: [],
      files: [briefFilePath],
      through,
      brief: briefId,
      state: updatedBrief.state,
      requirement: newRequirements.length === 1 ? newRequirements[0] : undefined,
      report: briefFilePath,
      next
    } as unknown as AgreeResult,
    text: [
      good(
        `Batch settled: proposals ${closedDesc} closed${
          newRequirements.length > 0 ? ` as requirement${newRequirements.length === 1 ? '' : 's'} ${reqDesc}` : ''
        }${passNumbers.length > 0 ? `; proposals ${passDesc} passed over${reason !== undefined ? ` (${reason})` : ''}` : ''}.`
      ),
      '',
      ...newRequirements.flatMap((r) => [quiet(`  requirement ${r.n}: ${r.name}`)]),
      ``,
      next
    ].join('\n'),
    diagnostics: []
  }
}

/**
 * The verb for `krudo agree`.
 * Dispatches to brief forms when the first positional is a brief id.
 */
export const agreeVerb: Verb<AgreeResult> = {
  name: 'agree',
  daemon: 'start',
  run: async (args, cwd, context?: VerbContext) => {
    // R9: the agree verb is the user's word. An agent's call is refused here,
    // before anything reads or writes, whatever form it took.
    if (!forTheUser(context)) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'agent', blocked: true, next: AGENT_AGREE_NEXT },
        text: '',
        diagnostics: agentAgreeDiagnostics()
      }
    }

    // Handle --not-proven form BEFORE the shared parse(), which rejects unknown options.
    const notProvenIdx = args.indexOf('--not-proven')
    if (notProvenIdx !== -1) {
      return runNotProven(args, cwd)
    }

    // Detect brief forms: `krudo agree <brief-id> <state-word> ...`
    // Brief ids start with b_ and have exactly 12 hex chars.
    // We need to peek at the first positional before calling parse(), since
    // parse() doesn't know about state words.
    const firstPositional = args.find((a) => !a.startsWith('-'))
    if (firstPositional !== undefined && isBriefId(firstPositional)) {
      // Find the state word (second positional, not a flag).
      const argsAfterBrief = args.slice(args.indexOf(firstPositional) + 1)
      const stateWord = argsAfterBrief.find((a) => !a.startsWith('-'))
      const restArgs =
        stateWord !== undefined ? argsAfterBrief.slice(argsAfterBrief.indexOf(stateWord) + 1) : argsAfterBrief
      return runBriefForm(firstPositional, stateWord, restArgs, cwd, context)
    }

    // `krudo claim agree <code> observe`: approve a reviewed observe change
    // and re-fingerprint in one step. The R9 gate above already refused
    // agent calls before anything read or wrote.
    const positionals = args.filter((a) => !a.startsWith('-'))
    if (positionals.length >= 2 && positionals[1] === 'observe' && !isBriefId(positionals[0]!)) {
      return runClaimObserveAgree(args, cwd, context)
    }

    const parsed = parse(args)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'agree takes at most one package' })

    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )

    const through = howSent(context)
    const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
    const agreed: Array<AgreedEntry> = []
    const files: Array<string> = []
    const diagnostics: Array<string> = []
    let hasError = false

    const pkg = workspace.packages[0]
    if (pkg !== undefined) {
      const pkgFiles = await runEffect(claimFiles(pkg.path))
      const entries: Array<Parameters<typeof agreeEntries>[0]['entries'][0]> = []
      let pkgError = false

      for (const claimFile of pkgFiles) {
        const text = (() => {
          try {
            return readFileSync(claimFile, 'utf8')
          } catch {
            return undefined
          }
        })()
        if (text === undefined) {
          diagnostics.push(`krudo: could not read ${relativeTo(workspace.root, claimFile)}`)
          pkgError = true
          continue
        }

        const sourceResult = readClaimSource(claimFile, text)
        if ('error' in sourceResult) {
          diagnostics.push(`krudo: ${relativeTo(workspace.root, claimFile)}: ${sourceResult.error}`)
          pkgError = true
          continue
        }

        for (const claimSrc of sourceResult.claims) {
          if (claimSrc.unreadable !== undefined) {
            diagnostics.push(
              `krudo: ${relativeTo(workspace.root, claimFile)}: ${claimSrc.export}: ${claimSrc.unreadable}`
            )
            pkgError = true
            continue
          }

          // Find the matching claim from the index to get the code.
          // We read the source directly (since claims index needs a full dynamic import of the file).
          // For the lock key: use the export name as the id stub if no code is found.
          // We build a minimal Claim-like for lockKey.
          const minimalClaim = {
            id: claimSrc.export,
            code: undefined as string | undefined
          }
          // Try to find a code from an existing lock entry with the same export name.
          const existing = readLock(pkg.path)
          if (existing) {
            // If there's an existing entry keyed by this export name, use that key.
            if (existing.claims[claimSrc.export]) {
              minimalClaim.code = undefined // keyed by id
            }
          }

          const fp = fingerprint(
            {
              id: claimSrc.export,
              name: claimSrc.name,
              givens: claimSrc.givens,
              executors: claimSrc.executors.map((e) => e.tag)
            },
            claimSrc
          )
          entries.push({ claim: minimalClaim, fp, file: relativeTo(workspace.root, claimFile) })
        }
      }

      if (pkgError) hasError = true

      if (!pkgError) {
        const by = readBy(pkg.path)
        const agreeRecord: AgreeRecord = { by, at, through }
        const results = await agreeEntries({ pkgPath: pkg.path, entries, agreed: agreeRecord })
        for (const r of results) {
          agreed.push(r)
        }
        files.push(lockFile(pkg.path))
      }
    }
    const textLines: Array<string> = []
    for (const entry of agreed) {
      textLines.push(`  ${entry.changed ? 'updated' : 'agreed '}  ${entry.key}  (${entry.file})`)
    }
    for (const file of files) {
      textLines.push(`  wrote   ${file}`)
    }

    return {
      exit: hasError ? 1 : 0,
      result: { agreed, files, through },
      text: textLines.join('\n'),
      diagnostics
    }
  }
}

// ---------------------------------------------------------------------------
// --not-proven form
// ---------------------------------------------------------------------------

/** Handles `krudo agree --not-proven <claim> <boundary> --reason <text> --owner <name>`. */
const runNotProven = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<AgreeResult>> => {
  let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        'not-proven': { type: 'boolean' },
        reason: { type: 'string' },
        owner: { type: 'string' },
        root: { type: 'string' }
      }
    }) as typeof parsed
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }

  const positionals = parsed.positionals
  const claimKey = positionals[0]
  const boundary = positionals[1]
  const reason = parsed.values['reason'] as string | undefined
  const owner = parsed.values['owner'] as string | undefined
  const root = parsed.values['root'] as string | undefined

  if (!claimKey || !boundary) {
    throw new UsageError({ message: '--not-proven requires <claim> <boundary>' })
  }
  if (!reason) {
    throw new UsageError({ message: '--not-proven requires --reason <text>' })
  }
  if (!owner) {
    throw new UsageError({ message: '--not-proven requires --owner <name>' })
  }

  const workspace = await runEffect(resolveWorkspace({ start: cwd, root }))

  const pkg = workspace.packages[0]
  if (pkg !== undefined) {
    const lock = readLock(pkg.path)
    if (!lock) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'terminal' },
        text: '',
        diagnostics: [`krudo: ${claimKey}: not in lock — agree it first with "krudo claim agree"`]
      }
    }
    if (!lock.claims[claimKey]) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'terminal' },
        text: '',
        diagnostics: [`krudo: ${claimKey}: not in lock — agree it first with "krudo claim agree"`]
      }
    }
    const updated = recordNotProven(lock, claimKey, { boundary, reason, owner })
    writeLock(pkg.path, updated)
    return {
      exit: 0,
      result: { agreed: [], files: [lockFile(pkg.path)], through: 'terminal' },
      text: `  recorded  ${claimKey} at ${boundary}: not proven (${reason}, owner: ${owner})`,
      diagnostics: []
    }
  }

  return {
    exit: 1,
    result: { agreed: [], files: [], through: 'terminal' },
    text: '',
    diagnostics: [`krudo: ${claimKey}: no package found`]
  }
}

// ---------------------------------------------------------------------------
// runClaimObserveAgree — `krudo claim agree <code> observe`
// ---------------------------------------------------------------------------

/** Handles `krudo claim agree <code> observe`: the user approves a reviewed observe change. */
const runClaimObserveAgree = async (
  args: ReadonlyArray<string>,
  cwd: string,
  context?: VerbContext
): Promise<VerbResult<AgreeResult>> => {
  let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        boundary: { type: 'string' },
        root: { type: 'string' }
      }
    }) as typeof parsed
  } catch (e) {
    throw new UsageError({ message: e instanceof Error ? e.message : String(e) })
  }

  const code = parsed.positionals[0]
  const boundaryFilter = parsed.values['boundary'] as string | undefined
  const root = parsed.values['root'] as string | undefined
  if (!code) {
    throw new UsageError({ message: 'claim agree observe requires <code>' })
  }

  const workspace = await runEffect(resolveWorkspace({ start: cwd, root }))
  const pkg = workspace.packages[0]
  if (pkg === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${code}: no package found`]
    }
  }

  const lock = readLock(pkg.path)
  const entry = lock !== undefined ? lock.claims[code] : undefined
  if (lock === undefined || entry === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${code}: not in lock — agree it first with "krudo claim agree"`]
    }
  }

  // Find the claim source so the entry can be re-fingerprinted.
  let found: { filePath: string; claimSrc: ClaimSource } | undefined
  for (const filePath of await runEffect(claimFiles(pkg.path))) {
    const text = (() => {
      try {
        return readFileSync(filePath, 'utf8')
      } catch {
        return undefined
      }
    })()
    if (text === undefined) continue
    const src = readClaimSource(filePath, text)
    if (!('claims' in src)) continue
    const hit = src.claims.find((c) => c.export === entry.id || c.name === entry.name)
    if (hit !== undefined) {
      found = { filePath, claimSrc: hit }
      break
    }
  }
  if (found === undefined) {
    return {
      exit: 1,
      result: { agreed: [], files: [], through: 'terminal' },
      text: '',
      diagnostics: [`krudo: ${code}: could not read the claim source to re-fingerprint`]
    }
  }

  const fp = fingerprint(
    {
      id: found.claimSrc.export,
      name: found.claimSrc.name,
      givens: found.claimSrc.givens,
      executors: found.claimSrc.executors.map((e) => e.tag)
    },
    found.claimSrc
  )
  const observeChanges = diffFingerprint(code, entry, fp).filter(
    (c): c is Extract<Change, { kind: 'observe-changed' }> => c.kind === 'observe-changed'
  )
  const scoped =
    boundaryFilter !== undefined ? observeChanges.filter((c) => c.boundary === boundaryFilter) : observeChanges
  const pending = scoped.filter((c) => entry.observeApproved?.[c.boundary] === undefined)
  const already = scoped.filter((c) => entry.observeApproved?.[c.boundary] !== undefined)

  // Nothing pending and the fingerprint is current: a no-op, nothing written.
  if (pending.length === 0 && already.length === 0 && entry.hash === fp.hash) {
    return {
      exit: 0,
      result: { agreed: [], files: [], through: howSent(context) },
      text: `nothing to approve — ${code} is already current with the lock`,
      diagnostics: []
    }
  }

  const at = process.env['KRUDO_AGREE_AT'] ?? new Date().toISOString()
  const by = readBy(pkg.path)
  const observeApproved = { ...entry.observeApproved }
  for (const change of pending) {
    observeApproved[change.boundary] = {
      by,
      at,
      auto: false,
      reason: 'approved by the user after review (krudo claim agree <code> observe)'
    }
  }
  // The lock adopts the new observe only for the boundaries this call settles;
  // an unapproved boundary keeps its agreed observe, so the guard keeps fouling
  // it until it is approved or restored.
  const settled = new Set(scoped.map((c) => c.boundary))
  const updated: LockedClaim = {
    ...entry,
    hash: fp.hash,
    name: fp.name,
    givens: fp.givens,
    registrations: fp.registrations,
    observes: fp.observes.map((o) => {
      if (settled.has(o.boundary)) return o
      return entry.observes.find((p) => p.boundary === o.boundary) ?? o
    }),
    observeApproved,
    history: pending.length > 0 ? [...entry.history, { hash: entry.hash, agreed: entry.agreed }] : entry.history
  }
  writeLock(pkg.path, { ...lock, claims: { ...lock.claims, [code]: updated } })

  const textLines: Array<string> = []
  for (const change of pending) {
    textLines.push(`  approved  ${code} at ${change.boundary}`)
  }
  for (const change of already) {
    textLines.push(`  skipped   ${code} at ${change.boundary} — already approved`)
  }
  textLines.push(`  wrote     ${relativeTo(workspace.root, lockFile(pkg.path))}`)

  return {
    exit: 0,
    result: { agreed: [], files: [lockFile(pkg.path)], through: howSent(context) },
    text: textLines.join('\n'),
    diagnostics: []
  }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/**
 * One body serves both spellings of the command: the dispatch routes
 * `brief agree` and `claim agree` to the same verb. Each help opens with the
 * name its reader asked about and names the other spelling, so the reader
 * is never told the name of another command.
 */
const agreeBody = `
Scope is the krudo root: the repository is one unit, and krudo keeps one
folder, krudo/, at its root. A krudo folder kept deeper down is found from
inside it.

Usage:
  krudo claim agree [--root <dir>] [package]
  krudo brief agree <brief> requirements
  krudo brief agree <brief> rule "<rule>" --reason "<why>"
  krudo brief agree <brief> proposal <n>
  krudo brief agree <brief> proposals [n,n] [--pass n,n] [--reason "<why>"]
  krudo brief agree <brief> pass <n> [--reason "<why>"]
  krudo brief agree <brief> tests
  krudo brief agree <brief> change <n>
  krudo claim agree <code> observe [--boundary <name>]
  krudo claim agree --not-proven <claim> <boundary> --reason <text> --owner <name>

Options:
  --root <dir>                        The krudo root. Default: found upward from the current directory
  package                             The krudo root: a package name, or a path relative to the current directory.
                                      It must use krudo, or be the repository root
  <brief>                             A brief id (e.g. b_a1b2c3d4e5f6)
  --not-proven <claim> <boundary>     Record that a boundary is knowingly unproven
    --reason <text>                     Why it is not proven (required)
    --owner <name>                      Who made the call (required)

The root form reads every claim file in scope and writes krudo/lock.json.
The lock is committed so a pull request shows what changed.

The brief requirements form marks every requirement on the brief as agreed.
Only the user runs it. The next step is: krudo brief generate <brief>.

The brief rule form narrows one project rule for this brief only. It needs
a reason. Only the user runs it.

The brief proposal form agrees one gap from the Critic's gap check,
adding it as a new requirement. Use after \`krudo brief generate <brief>\` runs the
gap check. Number the gap from the list the Critic returned.

The brief pass form passes one pending gap over: no requirement is written
for it. A reason is welcome but not required. Only the user runs it.

The brief proposals form settles the gaps in one batch, the way the interview
ends: the named proposals are closed as requirements and the ones given to
--pass are passed over, in one atomic write. Bare \`proposals\` closes every
pending gap; with \`--pass\` and no numbers, it only passes the named gaps
over. Nothing is applied unless every number is valid. Only the user runs it.

The brief tests form freezes the claims that krudo brief generate placed.
Use after the gate accepted them. Only the user runs it. The next step is:
krudo done.

The --not-proven form writes a record for one boundary of one claim.

The claim observe form reviews the guard's observe-changed foul: it approves
the new observe for the named boundaries (all changed boundaries when
--boundary is absent), re-fingerprints the claim, and records the approval
per boundary. Only the user runs it.

Exit codes: 0 on success, 1 when something could not be read or found, 2 for a usage error.

Example:
  $ krudo claim agree
  agreed   shop.r  (krudo/SHOP-R.r.ts)
  wrote    krudo/lock.json

  $ krudo brief agree b_a1b2c3d4e5f6 requirements
  Brief b_a1b2c3d4e5f6 requirements agreed.

  $ krudo brief agree b_a1b2c3d4e5f6 rule "Every claim is proven at the browser" --reason "No browser here yet"
  Rule narrowed for brief b_a1b2c3d4e5f6.

  $ krudo brief agree b_a1b2c3d4e5f6 tests
  Brief b_a1b2c3d4e5f6: tests frozen.

  $ krudo claim agree --not-proven shop.r Api --reason "API not built yet" --owner "alice"
  recorded  shop.r at Api: not proven (API not built yet, owner: alice)`

const claimAgreeHelp = `krudo claim agree: write the agreed state for the claims in scope, or agree a brief

The root form freezes every claim in scope. Only the user runs it.
The brief forms record the user's agreement for one brief's requirements or rules.
No model is called.
${agreeBody}`

const briefAgreeHelp = `krudo brief agree: agree requirements, rules, proposals, pass, or tests for one brief

The brief forms record the user's agreement for one brief. Only the user runs them.
The root form, krudo claim agree, is the other name of this command: it freezes
every claim in scope. Only the user runs it.
No model is called.
${agreeBody}`

/**
 * Both spellings run the same verb. A usage error prints the help of the
 * name the reader asked about, not the other spelling's help.
 */
const agreeMain =
  (help: string) =>
  async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    // Don't use the shared `parse()` here — it doesn't know about --not-proven, --reason, or --owner.
    const json = args.includes('--json')
    try {
      const result = await agreeVerb.run(args, cwd)
      return emit(result, json)
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${help}`)
        return 2
      }
      throw e
    }
  }

/** `krudo claim agree`: freeze the claims in scope as the agreed state. */
export const agree: Command = {
  name: 'agree',
  summary: 'Write the agreed state for the claims in scope',
  help: claimAgreeHelp,
  main: agreeMain(claimAgreeHelp)
}

/** `krudo brief agree`: record the user's agreement for one brief. */
export const briefAgree: Command = {
  name: 'brief agree',
  summary: 'Agree requirements, rules, proposals, pass, or tests for one brief',
  help: briefAgreeHelp,
  main: agreeMain(briefAgreeHelp)
}
