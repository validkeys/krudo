import { parseArgs } from 'node:util'
import React, { useState, useEffect } from 'react'
import { render, Text } from 'ink'
import { Data, Effect } from 'effect'
import type { ProgressPort } from './generate.js'
import { bad, coloursOn, quiet } from './style.js'
import { GenerateProgress, applyProgress, initialRows, type ProgressEvent, type ProgressRow } from './ui.js'

/**
 * What a command is. `index.ts` routes to one; each command lives in its own file.
 */
export interface Command {
  readonly name: string
  /** One line, shown in the main help. */
  readonly summary: string
  /** What `krudo <name> --help` prints. */
  readonly help: string
  /** Handles the arguments after the command name and resolves to the process exit code. */
  readonly main: (args: ReadonlyArray<string>, cwd: string) => Promise<number>
}

/** The options every command shares, plus its positional arguments. */
export interface ParsedArgs {
  /** `--root`: the krudo root, when given. */
  readonly root: string | undefined
  /** `--json`: print JSON instead of text. */
  readonly json: boolean
  readonly positionals: ReadonlyArray<string>
}

/** A flag krudo does not know, or one used wrongly. The exit code for it is 2. */
export class UsageError extends Data.TaggedError('UsageError')<{
  readonly message: string
}> {}

/** An effect that failed on the way. The exit code for it is 1. */
export class CliError extends Data.TaggedError('CliError')<{
  readonly message: string
}> {}

const options = {
  root: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }
} as const

/** Parses the shared options. Accepts `-h` and `--help`, which the dispatcher answers itself. */
export const parse = (args: ReadonlyArray<string>): ParsedArgs => {
  try {
    const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options })
    return { root: values.root, json: values.json ?? false, positionals }
  } catch (error) {
    throw new UsageError({ message: error instanceof Error ? error.message : String(error) })
  }
}

/** Writes a result to stdout. Diagnostics go to stderr, so stdout stays parseable. */
export const out = (text: string): void => {
  process.stdout.write(text + '\n')
}

/** Writes a diagnostic to stderr. */
export const err = (text: string): void => {
  // The krudo: prefix in red when the terminal can show it: a diagnostic
  // should be findable in a scroll of output.
  const styled = coloursOn() && text.startsWith('krudo:') ? `${bad('krudo:')}${text.slice('krudo:'.length)}` : text
  process.stderr.write(styled + '\n')
}

/** Runs an effect, turning its error into a rejected `CliError` for the dispatcher to report. */
export const runEffect = <A,>(effect: Effect.Effect<A, { readonly message: string }>): Promise<A> =>
  Effect.runPromise(Effect.mapError(effect, (error) => new CliError({ message: error.message })))

/** The first line of an error, with its type when it is not an `Error`. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? (error.message.split('\n')[0] ?? error.message) : String(error)

/** A command's own arguments, and what follows a `--`: for `run`, the test command to run. */
export const splitAt = (args: ReadonlyArray<string>): [ReadonlyArray<string>, ReadonlyArray<string>] => {
  const at = args.indexOf('--')
  return at === -1 ? [args, []] : [args.slice(0, at), args.slice(at + 1)]
}

// ---------------------------------------------------------------------------
// Spinner — live Ink progress for long async phases
// ---------------------------------------------------------------------------

/** Frames for the spinner animation. */
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

interface SpinnerProps {
  readonly label: string
}

const Spinner: React.FC<SpinnerProps> = ({ label }) => {
  const [frame, setFrame] = useState(0)

  useEffect(() => {
    const timer = setInterval(() => setFrame((f) => (f + 1) % FRAMES.length), 80)
    return () => clearInterval(timer)
  }, [])

  return (
    <Text>
      <Text color="cyan">{FRAMES[frame]} </Text>
      <Text dimColor>krudo: </Text>
      <Text>{label}</Text>
    </Text>
  )
}

/**
 * A handle returned by `spin()`. Call `update(label)` to change the phase
 * message, and `stop()` when the work is done. On non-TTY stderr these are
 * no-ops — the `err()` calls in generate still fire as plain text.
 */
export interface SpinHandle {
  /** Replace the spinner label with a new phase message. */
  update: (label: string) => void
  /** Stop and unmount the spinner. */
  stop: () => void
}

/**
 * Start a live spinner on stderr for long async phases.
 *
 * When stderr is a TTY the spinner animates in-place via Ink.
 * When stderr is not a TTY (pipe, CI, agent) the call is a no-op — the
 * `err(quiet(...))` calls in generate already handle that path.
 */
export const spin = (label: string): SpinHandle => {
  if (process.stderr.isTTY !== true) {
    return { update: () => undefined, stop: () => undefined }
  }

  let currentLabel = label

  const SpinnerWrapper: React.FC = () => {
    const [lbl, setLbl] = useState(currentLabel)

    useEffect(() => {
      // Poll for label changes at the animation rate
      const timer = setInterval(() => setLbl(currentLabel), 80)
      return () => clearInterval(timer)
    }, [])

    return <Spinner label={lbl} />
  }

  const { unmount } = render(<SpinnerWrapper />, { stderr: process.stderr })

  return {
    update: (next: string) => {
      currentLabel = next
    },
    stop: () => {
      unmount()
    }
  }
}

// ---------------------------------------------------------------------------
// The generate checklist — the live view and its plain fallback
// ---------------------------------------------------------------------------

/** The port used on non-TTY, async dispatch, and all test paths.
 * log() fires err(quiet(...)) so non-TTY progress lines still reach
 * stderr exactly as today; every other method is a no-op.
 */
export const noopPort: ProgressPort = {
  log: (msg) => err(quiet(msg)),
  onStageStart: () => undefined,
  onStageDone: () => undefined,
  onBatchDone: () => undefined,
  onReviserAttempt: () => undefined,
  onGateResult: () => undefined,
  finish: () => undefined
}

/**
 * True while a live checklist is mounted. One process shows one live view:
 * a second startChecklist while one is up gets the plain port back.
 */
let checklistActive = false

/**
 * Clears the live-view guard. Production never calls this; tests use it for
 * isolation between cases.
 */
export const resetChecklistForTesting = (): void => {
  checklistActive = false
}

/**
 * Starts the live generate checklist on stderr and returns the port the
 * pipeline writes progress through. On a non-TTY stderr, when
 * KRUDO_PLAIN_PROGRESS=1 or TERM=dumb, or when a live view is already up in
 * this process, the plain port comes back instead.
 */
export const startChecklist = (briefId: string, resumeFrom?: 'gap-check' | undefined): ProgressPort => {
  // The live view needs a terminal that can take it: without one, or when the
  // caller asked for plain output, the quiet lines keep flowing as before.
  const plain =
    process.stderr.isTTY !== true || process.env['KRUDO_PLAIN_PROGRESS'] === '1' || process.env['TERM'] === 'dumb'
  if (plain || checklistActive) return noopPort

  checklistActive = true

  // The rows live in this closure, not in React, so the port methods always
  // fold into the latest rows instead of a stale render's value.
  let current = initialRows(resumeFrom)
  const startedAt = Date.now()
  let ended = false

  type ChecklistSnap = {
    readonly rows: ReadonlyArray<ProgressRow>
    readonly summary: ReadonlyArray<string> | undefined
  }
  let updateSnap: ((next: ChecklistSnap) => void) | undefined

  const ChecklistView: React.FC = () => {
    const [snap, setSnap] = useState<ChecklistSnap>({ rows: current, summary: undefined })

    useEffect(() => {
      updateSnap = setSnap
      return () => {
        updateSnap = undefined
      }
    }, [])

    return <GenerateProgress briefId={briefId} startedAt={startedAt} rows={snap.rows} summary={snap.summary} />
  }

  const instance = render(<ChecklistView />, { stderr: process.stderr })

  // Never setInterval-poll for state (unlike spin()): events push. `current`
  // advances here even before the view's first effect has wired updateSnap,
  // so no event is ever lost — the next push carries the full state.
  const push = (event: ProgressEvent): void => {
    if (ended) return
    current = applyProgress(current, event)
    updateSnap?.({ rows: current, summary: undefined })
  }

  return {
    log: () => undefined, // The checklist IS the view on a TTY.
    onStageStart: (stage) => push({ type: 'stage-start', stage }),
    onStageDone: (stage, detail) => push({ type: 'stage-done', stage, ...(detail !== undefined && { detail }) }),
    onBatchDone: (index, total, placedNames) => push({ type: 'batch-done', index, total, placedNames }),
    onReviserAttempt: (attempt, max, claimName) => push({ type: 'reviser-attempt', claimName, attempt, max }),
    onGateResult: (kind, passed, detail) =>
      push({ type: 'gate-result', kind, passed, ...(detail !== undefined && { detail }) }),
    finish: (summary) => {
      if (ended) return
      ended = true
      // One final frame carrying the summary, then unmount: Ink prints the
      // last frame as static output, so the tail stays on screen. No
      // setTimeout — the beat is the unmount itself.
      updateSnap?.({ rows: current, summary })
      instance.unmount()
      checklistActive = false
    }
  }
}
