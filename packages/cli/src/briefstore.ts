import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AnalystOutput } from '@krudo/agents'
import type { Through } from './lock.js'

// ---------------------------------------------------------------------------
// Brief state
// ---------------------------------------------------------------------------

/**
 * The lifecycle of a brief.
 *
 * - `requirements`: the Analyst has proposed, the user has not yet agreed.
 * - `agreed`: the user agreed the requirements list.
 * - `gap-check`: the Critic is running a gap check (m8).
 * - `generating`: the Author is writing claims (m8).
 * - `proposed`: the Author has proposed claims, the user has not yet agreed tests (m8).
 * - `frozen`: the user agreed the tests (m8).
 * - `closed`: a passing `krudo done` has closed the brief (m9).
 */
export type BriefState = 'requirements' | 'agreed' | 'gap-check' | 'generating' | 'proposed' | 'frozen' | 'closed'

// ---------------------------------------------------------------------------
// Requirement
// ---------------------------------------------------------------------------

/**
 * The placement of a requirement: where in the hierarchy it belongs and why.
 */
export interface Placement {
  /** The system this requirement belongs to, if any. */
  readonly system?: string | undefined
  /** The domain this requirement belongs to, if any. */
  readonly domain?: string | undefined
  /** The feature this requirement belongs to. */
  readonly feature: string
  /**
   * Whether the feature already exists in the dictionary.
   * `true` = the feature is there; `false` = it must be created.
   */
  readonly existing: boolean
  /** Why this placement was chosen. */
  readonly reason: string
}

/**
 * One requirement that the Analyst proposed.
 *
 * The gate of `krudo generate` depends on `behaviour` (m8-008): a new test
 * must fail first; a test of behaviour that already exists must pass.
 */
export interface Requirement {
  /** Sequence number within the brief, 1-based. */
  readonly n: number
  /** Plain-text name of the requirement. A sentence a business person would say. */
  readonly name: string
  /** The fulfilled or constrained outcome. */
  readonly outcome: string
  /** The names of the givens this requirement uses. */
  readonly givens: ReadonlyArray<string>
  /** Where in the hierarchy this requirement belongs. */
  readonly placement: Placement
  /**
   * Whether the product already does this.
   * `'existing'` = already in the product; `'new'` = not yet.
   */
  readonly behaviour: 'existing' | 'new'
  /** The claim ids (dot-path or code) that already cover part of this requirement. */
  readonly covers: ReadonlyArray<string>
  /** Whether the user agreed this requirement. */
  readonly agreed: boolean
  /**
   * True when this requirement was agreed after the brief was frozen: an
   * amendment. The claims already frozen are not touched; `krudo generate`
   * writes only the amendments, and `krudo agree <brief> tests` freezes only
   * the claims they produced.
   */
  readonly amendment?: boolean
}

// ---------------------------------------------------------------------------
// Round — a question-and-answer exchange
// ---------------------------------------------------------------------------

/** One choice an open question offers; the user answers with its label or in their own words. */
export interface QuestionOption {
  /** The choice, one line, as a business person would read it aloud. */
  readonly label: string
  /** What this choice implies, when it is not obvious. */
  readonly description?: string
}

/** One open question the Analyst raised. */
export interface Question {
  /** Stable id within the brief, e.g. `'q1'`. */
  readonly id: string
  /** The question text. */
  readonly text: string
  /** Why the Analyst raised this question. */
  readonly why: string
  /** ISO timestamp when the question was asked. */
  readonly askedAt: string
  /** The choices offered, when the question is not truly open. */
  readonly options?: ReadonlyArray<QuestionOption>
  /** The label of the choice krudo recommends, when it can pick one. */
  readonly recommended?: string
}

/**
 * One round of the brief conversation: either the Analyst asked, or the user
 * answered.
 */
export interface Round {
  /** ISO timestamp when the round was recorded. */
  readonly at: string
  /**
   * Who contributed this round.
   * `'user'` for the user's words; `'agent'` for the Analyst's question.
   */
  readonly by: 'user' | 'agent'
  /**
   * When the main agent relayed the user's words, the agent's name goes here.
   * Absent when the user typed the command themselves.
   */
  readonly relayedBy?: string | undefined
  /** The text of the round. */
  readonly text: string
  /**
   * How many milliseconds after the last question this round was recorded.
   * Zero for the opening round.
   */
  readonly afterMs: number
  /**
   * When a round was answered by an agent host with no user behind it
   * (the agent typed the answer, not a human), this is true.
   * Absent or false when a human answered.
   */
  readonly answeredByAgent?: boolean | undefined
}

// ---------------------------------------------------------------------------
// Brief
// ---------------------------------------------------------------------------

/** The agreed narrowing of one project rule for this brief. */
export interface RuleNarrowing {
  /** The rule text as it appears in krudo/AGENTS.md. */
  readonly rule: string
  /** Why this rule is narrowed for this brief only. */
  readonly reason: string
  /** Who agreed the narrowing and when. */
  readonly agreed: {
    readonly by: string
    readonly at: string
    readonly through: string
    readonly afterMs: number
  }
}

/** One formal agreement recorded on a brief. */
export interface BriefAgreement {
  /** What was agreed: requirements, tests, change, or rule. */
  readonly type: 'requirements' | 'tests' | 'change' | 'rule'
  /** Who agreed (git identity or OS username). */
  readonly by: string
  /** ISO timestamp. */
  readonly at: string
  /**
   * How the agreement was sent.
   * - 'terminal': the user typed the command.
   * - 'agent': called through the daemon or the MCP door without elicitation.
   * - 'elicitation': the harness put the question to the user.
   */
  readonly through: Through
  /**
   * True when this agreement re-freezes the tests of an already frozen
   * brief (`krudo brief agree <id> tests --amend`). Distinguishes a
   * re-agree from the initial freeze, for consumers that filter
   * agreements by `type === 'tests'`.
   */
  readonly amend?: true | undefined
}

/**
 * A brief: the unit of work. Opens with the user's text and comes to hold
 * the agreed requirements, their placement, the frozen claims and every
 * change since (section 3 of the spec).
 *
 * Lives in `krudo/briefs/` in the package, ignored by git (user decision u5),
 * because `krudo run` deletes `.krudo/` at the start of every run.
 */
export interface Brief {
  /** Unique id of the form `b_<twelve hex chars>`. */
  readonly id: string
  /** The package name this brief belongs to. */
  readonly package: string
  /** ISO timestamp when the brief was opened. */
  readonly openedAt: string
  /** Current lifecycle state. */
  readonly state: BriefState
  /** The original text the user sent. */
  readonly text: string
  /**
   * What the brief drives. `requirements` (the default) runs the Analyst and
   * the Author; `rules` interviews the user about the testing-rules page and
   * is answered by the rulesmith, never by the Analyst. `refactor` is work
   * that changes no behaviour — a move-only restructure, a rename, a pure
   * refactor. Its gate is the existing suite staying green plus typecheck and
   * lint; no claims are written for it.
   */
  readonly kind?: 'requirements' | 'rules' | 'refactor' | undefined
  /** Every round of the conversation, in order. */
  readonly rounds: ReadonlyArray<Round>
  /** The open questions the Analyst raised. Updated on each answer. */
  readonly questions: ReadonlyArray<Question>
  /** The requirements the Analyst proposed. Updated on each answer. */
  readonly requirements: ReadonlyArray<Requirement>
  /**
   * The claim ids that already overlap with this brief's scope.
   * Set by the first Analyst run.
   */
  readonly overlapping: ReadonlyArray<string>
  /**
   * Proposals from the Author (m8), one per claim the Author wrote.
   * Empty until m8.
   */
  readonly proposals: ReadonlyArray<unknown>
  /**
   * Change requests from the Healer (m9).
   * Empty until m9.
   */
  readonly changeRequests: ReadonlyArray<unknown>
  /**
   * The claim files the Author wrote (m8).
   * Empty until m8.
   */
  readonly applied: ReadonlyArray<string>
  /** Project rules narrowed for this brief only, by the user. */
  readonly ruleOverrides: ReadonlyArray<RuleNarrowing>
  /**
   * True when the brief is archived: kept for the record, but never used or
   * listed. Set by `krudo brief <id> archive`, cleared by `unarchive`.
   */
  readonly archived?: boolean | undefined
  /**
   * The git commit HEAD named when the brief was opened.
   * Used by drift.ts to find what changed since the work started.
   * Absent when there is no git repository.
   */
  readonly baseCommit?: string | undefined
  /**
   * Runs recorded while this brief was open: each with a time and what it showed.
   * Filled by generate.ts (m9-010).
   */
  readonly runs?:
    | ReadonlyArray<{
        readonly at: string
        readonly showed: 'failed' | 'passed' | 'vacuous' | 'did-not-run'
      }>
    | undefined
  /**
   * The last refusal of the generate pipeline: which stage refused and why.
   * Set when the Author is refused or the gate rejects the tests, so the
   * reasons stay on the record even when the response was lost (a timed-out
   * call). Cleared when a later generate succeeds.
   */
  readonly lastRefusal?:
    | {
        readonly stage: 'author' | 'lint' | 'typecheck' | 'gate'
        readonly reasons: ReadonlyArray<string>
        readonly at: string
      }
    | undefined
  /**
   * The state the brief was in when a generate run marked it generating.
   * Recovery restores it, so a crash during the Author phase retries the
   * Author instead of re-running the gap check. Absent on briefs saved
   * before this field existed.
   */
  readonly generatingFrom?: BriefState | undefined
  /**
   * When krudo done passed for the first time for this brief.
   * Set by done.ts (m9-010).
   */
  readonly donePassedAt?: string | undefined
  /**
   * When this brief was closed (a passing krudo done filed the report card).
   * Set by done.ts (m9-010).
   */
  readonly closedAt?: string | undefined
  /**
   * True from the first agreement made after the brief was frozen: the brief
   * is being amended. The requirements agreed from then on carry `amendment`
   * on themselves, and the claims already frozen keep their lock entries.
   */
  readonly amendment?: boolean
  /**
   * True when the tests were re-agreed on this frozen brief with
   * `krudo brief agree <id> tests --amend`. Separate from `amendment`,
   * which generate.ts uses to scope the Author to amendment claims.
   */
  readonly testsAmended?: boolean | undefined
  /**
   * The agent host the brief was opened from, by its environment marker when
   * the command ran inside one, else the first host the project's own files
   * name. Recorded when the brief opens, so every report card carries the
   * host whose skills or prompts produced the work. Absent for briefs opened
   * before this was recorded.
   */
  readonly agentHost?: string
  /**
   * The formal agreements recorded on this brief, oldest first. Written by the
   * four agreement paths in agree.ts; read by guard (agreed-by-builder) and the
   * report card. Absent on briefs saved before this field existed.
   */
  readonly agreements?: ReadonlyArray<BriefAgreement> | undefined
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Absolute path of the `krudo/briefs/` directory for a package. */
export const briefsDir = (pkgPath: string): string => join(pkgPath, 'krudo', 'briefs')

/** Absolute path of the proposals directory for one brief. */
export const proposalsDir = (pkgPath: string, id: string): string => join(pkgPath, '.krudo-proposals', id)

// ---------------------------------------------------------------------------
// Analyst output mapping
// ---------------------------------------------------------------------------

/**
 * Converts an AnalystOutput into the Requirements stored on the brief.
 *
 * Shared by brief.ts and answer.ts so the mapping logic lives in one place.
 */
export const toRequirements = (output: AnalystOutput): ReadonlyArray<Requirement> =>
  output.requirements.map((r, i): Requirement => ({
    n: i + 1,
    name: r.name,
    outcome: r.outcome,
    givens: r.givens,
    placement: {
      feature: r.placement.feature,
      existing: r.placement.existing,
      reason: r.placement.reason,
      system: r.placement.system,
      domain: r.placement.domain
    },
    behaviour: r.behaviour,
    covers: r.covers,
    agreed: false
  }))

/**
 * Converts an AnalystOutput into the Questions stored on the brief.
 *
 * Shared by brief.ts and answer.ts so the mapping logic lives in one place.
 */
export const toQuestions = (output: AnalystOutput, now: Date): ReadonlyArray<Question> =>
  output.openQuestions.map((q): Question => ({
    id: q.id,
    text: q.text,
    why: q.why,
    askedAt: now.toISOString()
  }))

// ---------------------------------------------------------------------------
// ID generation
// ---------------------------------------------------------------------------

/** Generates an id of the form `b_<twelve lowercase hex characters>`. */
const generateId = (): string => {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return 'b_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------------------
// open
// ---------------------------------------------------------------------------

/**
 * Opens a new brief for a package.
 *
 * Creates the `krudo/briefs/` directory when absent. The brief starts in the
 * `requirements` state. The id is `b_` followed by twelve hex characters.
 */
export const open = (pkgPath: string, text: string, now: Date): Brief => {
  const dir = briefsDir(pkgPath)
  mkdirSync(dir, { recursive: true })

  // Read the package name from package.json if available.
  let packageName: string
  try {
    const pkg = JSON.parse(readFileSync(join(pkgPath, 'package.json'), 'utf8')) as { name?: string }
    packageName = pkg.name ?? pkgPath
  } catch {
    packageName = pkgPath
  }

  // Record the git HEAD at the time the brief is opened, so drift.ts can
  // find what changed since the work started.
  let baseCommit: string | undefined
  try {
    baseCommit =
      execSync('git rev-parse HEAD', { cwd: pkgPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() ||
      undefined
  } catch {
    baseCommit = undefined
  }

  return {
    id: generateId(),
    package: packageName,
    openedAt: now.toISOString(),
    state: 'requirements',
    text,
    rounds: [],
    questions: [],
    requirements: [],
    overlapping: [],
    proposals: [],
    changeRequests: [],
    applied: [],
    ruleOverrides: [],
    baseCommit
  }
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

/**
 * Reads a brief by id from a package's `krudo/briefs/` directory.
 * Returns `undefined` when the file is absent or cannot be parsed as JSON.
 */
export const read = (pkgPath: string, id: string): Brief | undefined => {
  const file = join(briefsDir(pkgPath), `${id}.json`)
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Brief
    if (typeof parsed !== 'object' || parsed === null) return undefined
    if (typeof parsed.id !== 'string') return undefined
    return parsed
  } catch {
    // A file that is not valid JSON counts as none.
    return undefined
  }
}

// ---------------------------------------------------------------------------
// save
// ---------------------------------------------------------------------------

/**
 * Saves a brief to `krudo/briefs/<id>.json`, atomically (write to a temporary
 * file, then rename). Returns the absolute path of the brief file.
 *
 * The directory is created when absent.
 */
export const save = (pkgPath: string, brief: Brief): string => {
  const dir = briefsDir(pkgPath)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${brief.id}.json`)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(brief, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return file
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/**
 * Lists all briefs in `krudo/briefs/`, newest first.
 * Unreadable files are silently skipped.
 */
/**
 * Lists the briefs of the package, newest first by openedAt.
 * Archived briefs are left out unless `all` is set: they are kept for the
 * record, but krudo never uses or names them on its own.
 */
export const list = (pkgPath: string, options?: { readonly all?: boolean }): ReadonlyArray<Brief> => {
  const dir = briefsDir(pkgPath)
  if (!existsSync(dir)) return []
  const names = (() => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  })()

  const briefs: Array<Brief> = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    const brief = read(pkgPath, id)
    if (brief === undefined) continue
    if (brief.archived === true && options?.all !== true) continue
    briefs.push(brief)
  }

  // Sort newest first by openedAt.
  briefs.sort((a, b) => (a.openedAt < b.openedAt ? 1 : a.openedAt > b.openedAt ? -1 : 0))
  return briefs
}

// ---------------------------------------------------------------------------
// latest
// ---------------------------------------------------------------------------

/**
 * Returns the most recently opened brief that is not `closed` — or archived,
 * which krudo never uses — or `undefined` when there is none.
 */
export const latest = (pkgPath: string): Brief | undefined => list(pkgPath).find((b) => b.state !== 'closed')

// ---------------------------------------------------------------------------
// Agreed baseline
// ---------------------------------------------------------------------------

/**
 * Whether a brief holds an agreed baseline a review can judge the work
 * against: the goalposts were frozen (state `frozen`), or any formal
 * agreement was recorded on the brief. Briefs saved before the `agreements`
 * field existed count only through their frozen state.
 */
export const hasAgreedGoalposts = (brief: Brief): boolean =>
  brief.state === 'frozen' || (brief.agreements?.length ?? 0) > 0

/**
 * The brief's last activity: the newest agreement timestamp, else closure,
 * else the opening. ISO timestamps compare lexicographically, the way
 * `list()` sorts openedAt.
 */
const lastActivity = (brief: Brief): string => {
  const agreements = brief.agreements ?? []
  const latestAgreement =
    agreements.length > 0 ? agreements.map((a) => a.at).reduce((a, b) => (a > b ? a : b)) : undefined
  return latestAgreement ?? brief.closedAt ?? brief.openedAt
}

/**
 * The brief a review judges when none is named: the most recently active
 * brief that has agreed goalposts, with non-closed briefs preferred as a
 * group — a closed brief qualifies only when nothing non-closed does.
 * Activity is the newest agreement timestamp, else closure, else the
 * opening. `list()` already sorts by openedAt, so ranking by activity must
 * be explicit here, or a long-closed brief that opened later would beat a
 * frozen one. Archived briefs never qualify: `list()` leaves them out
 * unless asked for.
 */
export const mostRecentAgreed = (pkgPath: string): Brief | undefined => {
  const candidates = list(pkgPath).filter(hasAgreedGoalposts)
  const open = candidates.filter((b) => b.state !== 'closed')
  const group = open.length > 0 ? open : candidates
  return group.sort((a, b) => (lastActivity(a) < lastActivity(b) ? 1 : lastActivity(a) > lastActivity(b) ? -1 : 0))[0]
}

// ---------------------------------------------------------------------------
// archived
// ---------------------------------------------------------------------------

/**
 * The refusal for an archived brief, or undefined when the brief is not
 * archived. Every verb that acts on a brief refuses with this: an archived
 * brief is kept for the record, but krudo never uses or references it.
 */
export const archivedNote = (brief: Brief): string | undefined =>
  brief.archived === true
    ? `brief ${brief.id} is archived and krudo will not use it\n\nBring it back: krudo brief ${brief.id} unarchive`
    : undefined
