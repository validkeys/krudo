import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// ---------------------------------------------------------------------------
// The GitHub CLI as a port
// ---------------------------------------------------------------------------

/** What one `gh` call gave: its stdout, or why it could not run. */
export type GhAnswer = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly message: string }

/**
 * The seam between krudo and the GitHub CLI. `change open` reads a pull
 * request through it and `--post` writes a review through it; a test scripts
 * it, so no test reaches GitHub.
 */
export type GhPort = (args: ReadonlyArray<string>, cwd: string) => Promise<GhAnswer>

const execFileAsync = promisify(execFile)

/** The first line of what a failed `gh` said, or of the error itself. */
const messageOf = (error: unknown): string => {
  const failure = error as { stderr?: string; message?: string; code?: string | number }
  const said = (failure?.stderr ?? '').split('\n').find((line) => line.trim() !== '')
  if (said !== undefined) return said.trim()
  return failure?.message !== undefined ? String(failure.message).split('\n')[0]! : String(error)
}

/** The real port: `gh` run in the krudo root, asked for nothing on its own account. */
export const gh: GhPort = async (args, cwd) => {
  try {
    const { stdout } = await execFileAsync('gh', [...args], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    return { ok: true, stdout }
  } catch (error) {
    const failure = error as { code?: string | number }
    if (failure?.code === 'ENOENT') {
      return {
        ok: false,
        message: 'the gh command is not installed: a pull request is read and reviewed through it'
      }
    }
    return { ok: false, message: messageOf(error) }
  }
}
