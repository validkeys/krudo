import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { extractJsonText } from '@krudo/ai'
import type { ModelRequest } from '@krudo/agents'

// ---------------------------------------------------------------------------
// headlessAgentAsk — ask a role's question through a coding agent
// ---------------------------------------------------------------------------

/** The command a headless agent runs when the project names none. */
export const defaultHeadlessCommand = 'opencode run "$(cat {promptFile})"'

/** How long a headless agent may think, in milliseconds. */
const HEADLESS_TIMEOUT_MS = 600_000

/**
 * Asks one role's question through a headless coding agent, instead of the
 * model provider.
 *
 * The question is written to a temporary file and the command — run through
 * the shell, with `{promptFile}` replaced by that file's path — prints the
 * answer to stdout. The reply is read back as JSON: a code fence or prose
 * around the object is unwrapped the same way a model's answer is. What comes
 * back is still only a proposal: the role's schema and its gate check it, and
 * runRole retries or refuses as with any other port failure.
 *
 * Fails when the command cannot run, exits non-zero, or its reply holds no
 * JSON object.
 */
export const headlessAgentAsk = (request: ModelRequest, command: string | undefined): Effect.Effect<unknown, Error> =>
  Effect.try({
    try: () => {
      const dir = mkdtempSync(join(tmpdir(), 'krudo-headless-'))
      const promptFile = join(dir, 'prompt.txt')
      try {
        writeFileSync(promptFile, request.prompt, 'utf8')
        const template = command ?? defaultHeadlessCommand
        const shellLine = template.split('{promptFile}').join(promptFile)
        const run = spawnSync(shellLine, {
          shell: true,
          encoding: 'utf8',
          timeout: HEADLESS_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024
        })
        if (run.error !== undefined) {
          throw new Error(`${request.role}: the headless agent could not run: ${run.error.message}`)
        }
        if (run.status !== 0) {
          const why = (run.stderr ?? '').trim().split('\n').slice(0, 5).join('\n')
          throw new Error(`${request.role}: the headless agent exited ${run.status}${why === '' ? '' : `: ${why}`}`)
        }
        const text = (run.stdout ?? '').trim()
        if (text === '') {
          throw new Error(`${request.role}: the headless agent printed nothing`)
        }
        // A reply may be bare JSON, or wrapped in a fence or prose.
        const json = extractJsonText(text) ?? (text.startsWith('{') && text.endsWith('}') ? text : undefined)
        if (json === undefined) {
          throw new Error(`${request.role}: the headless agent's reply holds no JSON object to read`)
        }
        try {
          return JSON.parse(json) as unknown
        } catch (e) {
          throw new Error(
            `${request.role}: the headless agent's reply is not valid JSON: ${e instanceof Error ? e.message : String(e)}`
          )
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    catch: (e: unknown) => new Error(e instanceof Error ? e.message : String(e))
  })
