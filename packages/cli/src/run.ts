import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Effect } from 'effect'
import { type Command, err, out, parse, runEffect, splitAt, UsageError } from './command.js'
import { collect, type EvidenceError, type EvidenceFile, latestFile, openRun } from './evidence.js'
import { relativeTo, resolveWorkspace, type Workspace } from './workspace.js'

interface Plan {
  readonly command: ReadonlyArray<string>
  readonly cwd: string
}

const usesPnpm = (root: string): boolean => {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return true
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { packageManager?: unknown }
    return typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm')
  } catch {
    return false
  }
}

/** How the tests of the scope run when no command is given. */
const defaultPlan = (workspace: Workspace): Plan => {
  const only = workspace.packages.length === 1 ? workspace.packages[0]!.path : workspace.root
  const recursive = only === workspace.root && workspace.packages.length > 1
  return {
    command: usesPnpm(workspace.root) ? ['pnpm', ...(recursive ? ['-r'] : []), 'run', 'test'] : ['npm', 'test'],
    cwd: only
  }
}

/** The exit code of a command run with `KRUDO_EVIDENCE` pointing at one run's folder. */
const exitCode = (plan: Plan, evidence: string): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(plan.command[0]!, plan.command.slice(1), {
      cwd: plan.cwd,
      env: { ...process.env, KRUDO_EVIDENCE: evidence },
      stdio: 'inherit'
    })
    child.once('error', (error) => {
      err(`krudo: could not run ${plan.command.join(' ')}: ${error.message}`)
      resolve(1)
    })
    child.once('close', (code) => resolve(code ?? 1))
  })

export interface RunResult {
  /** The test command's exit code, or 1 when it could not run. */
  readonly code: number
  readonly evidence: EvidenceFile
  /** Lines a runner wrote that could not be read. */
  readonly unreadable: number
}

/** Runs the tests with evidence on, then gathers what the runners recorded. */
export const execute = (
  workspace: Workspace,
  command: ReadonlyArray<string> | undefined
): Effect.Effect<RunResult, EvidenceError> =>
  Effect.gen(function* () {
    const plan = command === undefined ? defaultPlan(workspace) : { command, cwd: workspace.root }
    const dir = yield* openRun(workspace.root, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    const where = plan.cwd === workspace.root ? '' : ` in ${relativeTo(workspace.root, plan.cwd)}`
    out(`krudo: running ${plan.command.join(' ')}${where}`)
    const code = yield* Effect.promise(() => exitCode(plan, dir))
    const { evidence, unreadable } = yield* collect(workspace.root, dir, code === 0)
    return { code, evidence, unreadable }
  })

/** `krudo run`: the tests, with every result recorded. */
export const run: Command = {
  name: 'run',
  summary: 'Run the tests with evidence on, so that "krudo done" can answer',
  help: `krudo run: run the tests with evidence on

Runs the tests of the scope with KRUDO_EVIDENCE set. Each test krudo registered
appends what it found: the claim, the executor, whether it passed, and whether
it is vacuous. krudo gathers that into krudo/evidence/latest.json, which
"krudo done" reads.

Usage:
  krudo run [--root <dir>] [--json] [package] [-- <command>]

Options:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --json         Print the evidence as JSON instead of a summary
  package        A package name or a path, to run that package only
  -- <command>   The test command to run. Default: "pnpm -r run test" at the root
                 of a pnpm workspace, "pnpm run test" in one package, else "npm test"

The test command's output is shown as it is. Its exit code becomes krudo's, and
krudo also exits 1 when no evidence was recorded.

Example:
  $ krudo run
  $ krudo run examples/cart -- pnpm --filter cart test`,
  main: async (args, cwd) => {
    const [own, command] = splitAt(args)
    const parsed = parse(own)
    if (parsed.positionals.length > 1) throw new UsageError({ message: 'run takes at most one package' })
    const workspace = await runEffect(
      resolveWorkspace({ start: cwd, root: parsed.root, target: parsed.positionals[0] })
    )
    const result = await runEffect(execute(workspace, command.length === 0 ? undefined : command))
    const { evidence, unreadable } = result
    if (evidence.records.length === 0) {
      err('krudo: no evidence was recorded. Are the tests registered with @krudo/vitest or @krudo/playwright?')
    }
    if (unreadable > 0) err(`krudo: ${unreadable} evidence line(s) could not be read`)
    out(
      parsed.json
        ? JSON.stringify({ code: result.code, ...evidence }, null, 2)
        : `evidence: ${latestFile(workspace.root)} (${evidence.records.length} records)`
    )
    return result.code === 0 && evidence.records.length > 0 ? 0 : 1
  }
}
