import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace, relativeTo, WorkspaceError } from './workspace.js'
import { list as listBriefs, type Brief } from './briefstore.js'
import { head, quiet, good, caution, cmd } from './style.js'

// ---------------------------------------------------------------------------
// BriefsDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/** The external dependencies makeBriefs needs. Tests pass their own lister. */
export interface BriefsDeps {
  /** Lists the briefs of a package directory. Defaults to the real list. */
  readonly list?: typeof listBriefs | undefined
}

// ---------------------------------------------------------------------------
// BriefSummary and BriefsResult
// ---------------------------------------------------------------------------

/** One brief as the listing shows it: where it stands and how to go on. */
export interface BriefSummary {
  /** The brief id. */
  readonly id: string
  /** The lifecycle state. */
  readonly state: Brief['state']
  /** The opening text the user typed. */
  readonly text: string
  /** ISO timestamp when the brief was opened. */
  readonly openedAt: string
  /** How many requirements are agreed, of all on the brief. */
  readonly requirementsAgreed: number
  /** How many requirements the brief holds. */
  readonly requirementsTotal: number
  /** How many gap proposals are still pending. */
  readonly pendingGaps: number
  /** The brief's kind, when it has one: requirements is the default; rules and refactor are named. */
  readonly kind: Brief['kind']
  /** True when the brief is archived: kept for the record, never used. */
  readonly archived: boolean
  /** The command that resumes this brief. */
  readonly next: string
}

/** The JSON result of krudo briefs. */
export interface BriefsResult {
  /** The briefs, most recent first. */
  readonly briefs: ReadonlyArray<BriefSummary>
  /** Where the briefs live, relative to the workspace root. */
  readonly at: string
  /** What to do next. */
  readonly next: string
}

/** The dash a brief that waits for nobody gets as its next: closed, or archived. */
const isDash = (next: string): boolean => next === '— closed' || next === '— archived'

/** The command that resumes one brief, read from its state. Exported for `inbox list`, which names the same next step (decision 89). */
export const nextFor = (brief: Brief, pendingGaps: number): string => {
  switch (brief.state) {
    case 'requirements': {
      // A last round by the agent is an open question waiting for the user's words.
      const lastRound = brief.rounds[brief.rounds.length - 1]
      return lastRound !== undefined && lastRound.by === 'user'
        ? `krudo brief agree ${brief.id} requirements`
        : `krudo brief answer ${brief.id} "<your words>"`
    }
    case 'agreed':
    case 'generating':
      return `krudo brief generate ${brief.id}`
    case 'gap-check':
      return pendingGaps > 0
        ? `krudo brief agree ${brief.id} proposals --pass <n,n>`
        : `krudo brief generate ${brief.id}`
    case 'proposed':
      return `krudo brief agree ${brief.id} tests`
    case 'frozen':
      return `krudo done`
    case 'closed':
      return '— closed'
  }
}

/** The state tag: yellow when the brief waits on the user, green when its tests are ready to agree. */
const stateTag = (b: BriefSummary): string => {
  // A kind other than the default joins the state, so a mis-kinded brief is
  // visible at a glance; the colour stays the state's alone.
  const kind = b.kind !== undefined && b.kind !== 'requirements' ? `, ${b.kind}` : ''
  const tag = `[${b.state}${kind}${b.archived ? ', archived' : ''}]`
  if (b.pendingGaps > 0 || b.state === 'requirements') return caution(tag)
  if (b.state === 'proposed') return good(tag)
  return quiet(tag)
}

const briefLines = (b: BriefSummary): ReadonlyArray<string> => [
  `  ${quiet(b.id)}  ${stateTag(b)} ${b.text}`,
  quiet(
    `      opened ${b.openedAt.slice(0, 10)}, ${b.requirementsAgreed}/${b.requirementsTotal} requirements agreed, ${b.pendingGaps} gap${b.pendingGaps === 1 ? '' : 's'} pending`
  ),
  `      ${quiet('next:')} ${b.next.startsWith('krudo') ? cmd(b.next) : quiet(b.next)}`,
  ''
]

// ---------------------------------------------------------------------------
// makeBriefs
// ---------------------------------------------------------------------------

/**
 * Creates the briefs verb with the given dependencies.
 * Tests inject a lister so no filesystem is touched.
 */
export const makeBriefs = (
  deps: BriefsDeps = {}
): { cmd: Command; run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<BriefsResult>> } => {
  const help = `krudo brief list: list the briefs, with the next step for each

A restarted session, or a new day, should not have to dig for the brief that
was in flight. Each brief is listed most recent first, with its state, its
opening text, how many of its gaps are still pending, and the command that
resumes it. No model is called, and nothing is written.

Usage:
  krudo brief list [--json]
  krudo brief list <package> [--json]
  krudo brief list --help

Arguments:
  package   The krudo root: a package name, or a path relative to the current
            directory. With neither, the krudo root found upward from here.

Options:
  --root <dir>  The krudo root. Default: found upward from the current directory
  --all         Show archived briefs too; krudo never uses or lists them on its own
  --json        Print JSON instead of text
  -h, --help    Show what this command does

Exit codes:
  0  Briefs listed (or none yet)
  2  Usage error

Example:
  $ krudo brief list
  Briefs at examples/cart:

    b_75d09a3375e3  [gap-check] Add a new feature to remove an item from the cart
        opened 2026-12-16, 7/7 requirements agreed, 0 gaps pending
        next: krudo brief generate b_75d09a3375e3`

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<BriefsResult>> => {
    let parsed: { values: { root?: string; json?: boolean; help?: boolean; all?: boolean }; positionals: string[] }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          root: { type: 'string' },
          json: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
          all: { type: 'boolean' }
        }
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new UsageError({ message: msg })
    }

    if (parsed.values.help === true) {
      return { exit: 0, result: { briefs: [], at: '', next: '' }, text: help, diagnostics: [] }
    }

    if (parsed.positionals.length > 1) {
      throw new UsageError({ message: 'brief list takes at most one package' })
    }
    const target = parsed.positionals[0]

    let workspace
    try {
      workspace = await Effect.runPromise(resolveWorkspace({ start: cwd, root: parsed.values.root, target }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // A package that is named and cannot be resolved is the caller's mistake,
      // not the environment's — unless there is no workspace to name one of.
      if (target !== undefined && !(e instanceof WorkspaceError && e.noWorkspace === true)) {
        throw new UsageError({ message: msg })
      }
      return {
        exit: 1,
        result: { briefs: [], at: '', next: '' },
        text: '',
        diagnostics: [`krudo: ${msg}`]
      }
    }

    const pkg = workspace.packages[0]
    if (pkg === undefined) {
      return {
        exit: 1,
        result: { briefs: [], at: '', next: '' },
        text: '',
        diagnostics: ['krudo: no package found']
      }
    }

    const lister = deps.list ?? listBriefs
    const briefs = lister(pkg.path, { all: parsed.values.all === true })
    const summaries: ReadonlyArray<BriefSummary> = briefs.map((brief) => {
      const pendingGaps = (brief.proposals as ReadonlyArray<{ status: string }>).filter(
        (p) => p.status === 'pending'
      ).length
      return {
        id: brief.id,
        state: brief.state,
        text: brief.text,
        openedAt: brief.openedAt,
        requirementsAgreed: brief.requirements.filter((r) => r.agreed).length,
        requirementsTotal: brief.requirements.length,
        pendingGaps,
        kind: brief.kind,
        archived: brief.archived === true,
        next: brief.archived === true ? '— archived' : nextFor(brief, pendingGaps)
      }
    })

    const at = relativeTo(workspace.root, pkg.path) || '.'
    // In text, the package that is the krudo root itself is named, not shown as a dot.
    const shown = relativeTo(workspace.root, pkg.path) || pkg.name
    // A closed or archived newest must not hide an older brief that waits:
    // the next step is the first brief's that is not a dash.
    const waiting = summaries.find((s) => !isDash(s.next))
    const next = waiting !== undefined ? waiting.next : 'krudo brief "<what you want>"'

    const text =
      summaries.length === 0
        ? `Briefs at ${shown}: none yet.\n\nStart one: ${cmd('krudo brief "<what you want>"')}`
        : [head(`Briefs at ${shown}:`), '', ...summaries.flatMap(briefLines)].join('\n').trimEnd()

    return {
      exit: 0,
      result: { briefs: summaries, at, next },
      text,
      diagnostics: []
    }
  }

  const main = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    try {
      const result = await run(args, cwd)
      return emit(result, args.includes('--json'))
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${help}`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  return {
    cmd: { name: 'briefs', summary: 'List the briefs, with the next step for each', help, main },
    run
  }
}

// ---------------------------------------------------------------------------
// briefsVerb — the real verb (uses the real lister)
// ---------------------------------------------------------------------------

/**
 * The briefs verb. Read-only: the daemon and the MCP door call it directly,
 * and it prints nothing on its own — the MCP door returns the whole result.
 */
export const briefsVerb: Verb<BriefsResult> = {
  name: 'briefs',
  daemon: 'start',
  run: async (args, cwd, _context) => {
    const { run } = makeBriefs()
    return run([...args], cwd)
  }
}
