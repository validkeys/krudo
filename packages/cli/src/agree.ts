import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { type Command, err, parse, runEffect, UsageError } from './command.js'
import { claimFiles, relativeTo, resolveWorkspace } from './workspace.js'
import {
  type AgreeRecord,
  agree as agreeEntries,
  fingerprint,
  lockFile,
  readLock,
  recordNotProven,
  writeLock
} from './lock.js'
import { readClaimSource } from './source.js'
import { emit, type Verb, type VerbContext } from './verb.js'

// ---------------------------------------------------------------------------
// howSent: determine the channel the agreement came through
// ---------------------------------------------------------------------------

/** Known host markers. Each entry maps an env var key to a host name. */
const HOST_MARKERS: ReadonlyArray<{ readonly envKey: string; readonly host: string }> = [
  // Claude Code sets CLAUDE_CODE_ENTRYPOINT or similar env vars.
  // We check TERM_PROGRAM for 'claude-code' or CLAUDECODE env var.
  { envKey: 'CLAUDECODE', host: 'claude-code' }
  // Other hosts (Cursor, Windsurf, etc.) go here.
]

/** Determines the host that is making the call, if any. */
const detectHost = (): string | undefined => {
  for (const { envKey, host } of HOST_MARKERS) {
    if (process.env[envKey] !== undefined) return host
  }
  return undefined
}

/**
 * Determine how the agreement was made: terminal, agent, or elicitation.
 * The table of host markers was checked on 2026-12-11; the official reference
 * at code.claude.com/docs was not reachable from the planning machine.
 */
export const howSent = (context?: VerbContext): AgreeRecord['through'] => {
  if (context?.agreedBy === 'elicitation') return 'elicitation'
  if (context?.channel === 'agent') return 'agent'
  if (detectHost() !== undefined) return 'agent'
  return 'terminal'
}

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
}

// ---------------------------------------------------------------------------
// Verb
// ---------------------------------------------------------------------------

/**
 * The verb for `krudo agree` (the brief-less root form).
 * Brief forms land in m7, m8 and m9.
 */
export const agreeVerb: Verb<AgreeResult> = {
  name: 'agree',
  run: async (args, cwd, context?: VerbContext) => {
    // Handle --not-proven form BEFORE the shared parse(), which rejects unknown options.
    const notProvenIdx = args.indexOf('--not-proven')
    if (notProvenIdx !== -1) {
      return runNotProven(args, cwd)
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

    for (const pkg of workspace.packages) {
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

      if (pkgError) {
        hasError = true
        // Don't write this package's lock.
        continue
      }

      const by = readBy(pkg.path)
      const agreeRecord: AgreeRecord = { by, at, through }
      const results = await agreeEntries({ pkgPath: pkg.path, entries, agreed: agreeRecord })
      for (const r of results) {
        agreed.push(r)
      }
      files.push(lockFile(pkg.path))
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
const runNotProven = async (
  args: ReadonlyArray<string>,
  cwd: string
): Promise<import('./verb.js').VerbResult<AgreeResult>> => {
  const { parseArgs } = await import('node:util')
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

  for (const pkg of workspace.packages) {
    const lock = readLock(pkg.path)
    if (!lock) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'terminal' },
        text: '',
        diagnostics: [`krudo: ${claimKey}: not in lock — agree it first with "krudo agree"`]
      }
    }
    if (!lock.claims[claimKey]) {
      return {
        exit: 1,
        result: { agreed: [], files: [], through: 'terminal' },
        text: '',
        diagnostics: [`krudo: ${claimKey}: not in lock — agree it first with "krudo agree"`]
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
// Command
// ---------------------------------------------------------------------------

/** `krudo agree`: freeze the claims in scope as the agreed state. */
export const agree: Command = {
  name: 'agree',
  summary: 'Write the agreed state for the claims in scope',
  help: `krudo agree: write the agreed state for the claims in scope

Reads every claim file in scope and writes krudo/lock.json with a fingerprint
of each claim's name, givens, observes and registrations. The lock is committed
to version control so a pull request shows what changed.

A package path is relative to the current directory.

Usage:
  krudo agree [--root <dir>] [package]
  krudo agree --not-proven <claim> <boundary> --reason <text> --owner <name>

Options:
  --root <dir>                        The workspace root. Default: found upward from the current directory
  package                             A package name, or a path relative to the current directory
  --not-proven <claim> <boundary>     Record that a boundary is knowingly unproven
    --reason <text>                     Why it is not proven (required)
    --owner <name>                      Who made the call (required)

The brief-less form (above) freezes every claim in scope exactly as it stands.
Only the user runs it.

The --not-proven form writes a record for one boundary of one claim. That boundary
is then no longer a reason "done" is false, and no longer a foul for guard. It is
shown wherever claims are listed.

A project rule can also be loosened for one claim with a not-proven record (narrowing)
or for the whole project with an entry in krudo.config.ts.

Exit codes: 0 when all claims were agreed, 1 when a claim file could not be read, 2 for a usage error.

Example:
  $ krudo agree
  agreed   shop.r  (examples/shop/krudo/SHOP-R.r.ts)
  wrote    examples/shop/krudo/lock.json

  $ krudo agree --not-proven shop.r Api --reason "API not built yet" --owner "alice"
  recorded  shop.r at Api: not proven (API not built yet, owner: alice)`,
  main: async (args, cwd) => {
    // Don't use the shared `parse()` here — it doesn't know about --not-proven, --reason, or --owner.
    const json = args.includes('--json')
    try {
      const result = await agreeVerb.run(args, cwd)
      return emit(result, json)
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}\n\n${agree.help}`)
        return 2
      }
      throw e
    }
  }
}
