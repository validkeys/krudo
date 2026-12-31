import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { UsageError } from './command.js'

// ---------------------------------------------------------------------------
// Git: paths, revisions and the working tree (§4b) — read only
// ---------------------------------------------------------------------------

/** Runs git in `root` and returns its stdout as it is; undefined when git refuses or is not there. */
const git = (root: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024
    })
  } catch {
    return undefined
  }
}

const SHA = /^[0-9a-f]{40}$/

/**
 * A git revision as krudo takes one from a caller: a sha, a branch or tag name
 * (feature/x, v1.0.0), HEAD~N, HEAD^N, HEAD@{N} and remote-tracking refs
 * (origin/main). This is a syntax check only — git refuses any revision that
 * does not exist, and that error propagates unchanged; we never re-validate it.
 */
export const REVISION_PATTERN = /^[A-Za-z0-9][-A-Za-z0-9._/^~@{}]*$/

/** Throws a UsageError (exit 2) when `value` does not match REVISION_PATTERN. The refusal message is the one every door shares. */
export const throwIfNotRevision = (value: string): void => {
  if (!REVISION_PATTERN.test(value)) {
    throw new UsageError({ message: `not a revision: "${value}"` })
  }
}

/** The commit a revision names, or undefined when the revision does not exist or this is not a git repository. */
export const revParse = (root: string, revision: string): string | undefined => {
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`])?.trim()
  return out !== undefined && SHA.test(out) ? out : undefined
}

/** The commit HEAD points at; undefined outside a git repository or before the first commit. */
export const headSha = (root: string): string | undefined => revParse(root, 'HEAD')

/** The default branch of the repository: the remote's HEAD, else `main` or `master`, local or remote. */
export const defaultBranch = (root: string): { readonly name: string; readonly ref: string } | undefined => {
  const remoteHead = git(root, ['symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD'])?.trim()
  if (remoteHead !== undefined && remoteHead !== '' && revParse(root, remoteHead) !== undefined) {
    return { name: remoteHead, ref: remoteHead }
  }
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
    if (revParse(root, ref) !== undefined) return { name: ref, ref }
  }
  return undefined
}

/** The commit HEAD and `ref` diverge from; undefined when they share no history. */
export const mergeBase = (root: string, ref: string): string | undefined => mergeBaseOf(root, 'HEAD', ref)

/** The commit two revisions diverge from; undefined when they share no history or either is not there. */
export const mergeBaseOf = (root: string, a: string, b: string): string | undefined => {
  const out = git(root, ['merge-base', a, b])?.trim()
  return out !== undefined && SHA.test(out) ? out : undefined
}

/** A file two revisions differ in: its path at the head of the range (the new path of a copy), and how it differs — `A` added, `M` modified, `D` deleted, `T` type changed. */
export interface ChangedFile {
  readonly path: string
  readonly status: string
}

/**
 * Every file that differs between two revisions, by path under the krudo root,
 * in sort order. A rename is a deletion and an addition, so every path named is
 * one the tree at either end holds.
 */
export const diffNames = (root: string, base: string, head: string): ReadonlyArray<ChangedFile> => {
  const out = git(root, ['diff', '--name-status', '--no-renames', '-z', base, head, '--', '.']) ?? ''
  const parts = out.split('\0').filter((part) => part !== '')
  const files: Array<ChangedFile> = []
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i]!, path: parts[i + 1]! })
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

/** A range's diff as git prints it, with three lines of context around each change; '' when it cannot be read. */
export const diffText = (root: string, base: string, head: string): string =>
  git(root, ['-c', 'core.quotePath=false', 'diff', '--unified=3', '--no-renames', base, head, '--', '.']) ?? ''

/** The path a `diff --git a/<path> b/<path>` head names. */
const pathOfHead = (line: string): string => line.slice(line.lastIndexOf(' b/') + 3)

/**
 * A range's diff by file: each file's text from its `diff --git` head on,
 * with its hunks. A file git names in the range and then says nothing more
 * about (a mode change) is still a section.
 */
export const diffByFile = (root: string, base: string, head: string): Map<string, string> => {
  const sections = new Map<string, string>()
  let path: string | undefined
  let body: Array<string> = []
  const flush = (): void => {
    if (path !== undefined) sections.set(path, `${body.join('\n').trimEnd()}\n`)
  }
  for (const line of diffText(root, base, head).split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      path = pathOfHead(line)
      body = [line]
    } else if (path !== undefined) {
      body.push(line)
    }
  }
  flush()
  return sections
}

/** The lines a range changed in one file at its head: inclusive ranges, in the order of the diff. */
export type ChangedRange = readonly [number, number]

/**
 * The lines the diff changed in each file at the head of a range, read from
 * the hunk heads of `git diff --unified=0`. A deleted file has no lines. A
 * file whose hunks cannot be parsed is absent.
 */
export const changedLines = (root: string, base: string, head: string): Map<string, Array<ChangedRange>> => {
  const byPath = new Map<string, Array<ChangedRange>>()
  const out =
    git(root, ['-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-renames', base, head, '--', '.']) ?? ''
  let path: string | undefined
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ ')) {
      const named = line.slice(4).trim()
      path = named === '/dev/null' ? undefined : named.replace(/^b\//, '')
      if (path !== undefined && !byPath.has(path)) byPath.set(path, [])
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk === null || path === undefined) continue
    const from = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (count > 0) byPath.get(path)!.push([from, from + count - 1])
  }
  return byPath
}

/** Every file of the tree at a revision, relative to the krudo root and in posix form. */
export const filesAt = (root: string, revision: string): ReadonlyArray<string> =>
  (git(root, ['ls-tree', '-r', '--name-only', '-z', revision, '--', '.']) ?? '')
    .split('\0')
    .filter((path) => path !== '')

/** The text of one file at a revision, exactly as committed; undefined when it is not there. */
export const readBlob = (root: string, revision: string, path: string): string | undefined =>
  git(root, ['show', `${revision}:./${path}`])

/** One batch read of a revision's blobs failed: git is missing, refused, said something on stderr, or answered out of frame. */
export class GitError extends Error {}

/**
 * Parses one `git cat-file --batch` answer stream against the requests
 * that were written to it, and returns one entry per request, in the
 * requests' order: the blob's bytes, or undefined where git holds
 * nothing for the request (`<request> missing`). cat-file --batch
 * answers in the order of the requests (git-cat-file(1)), so answers
 * zip with requests by position; this parser is that zip, and any
 * framing it cannot account for is a GitError, never a silent shift.
 */
export const parseGitCatFileBatch = (out: Buffer, requests: ReadonlyArray<string>): Array<Buffer | undefined> => {
  const answers: Array<Buffer | undefined> = []
  const outOfFrame = (detail: string): GitError => new GitError(`git cat-file --batch answered out of frame: ${detail}`)
  let at = 0
  for (const request of requests) {
    // Header state: the answer's head runs to the next newline; a stream that ends mid-header is git's to have broken.
    const lineEnd = out.indexOf(0x0a, at)
    if (lineEnd === -1) throw outOfFrame(`the stream ended before "${request}"'s header`)
    const header = out.subarray(at, lineEnd).toString('utf8')
    at = lineEnd + 1
    if (header === `${request} missing`) {
      answers.push(undefined)
      continue
    }
    const found = /^[0-9a-f]{40,64} (?:blob|commit|tag|tree) (\d+)$/.exec(header)
    if (found === null) throw outOfFrame(`unexpected header "${header}" where "${request}" was asked`)
    const size = Number(found[1])
    if (at + size > out.length) throw outOfFrame(`"${header}" promises ${size} bytes the stream does not hold`)
    // Content state: the next `size` bytes are the answer — subarray, so the bytes stay git's instead of a copy.
    answers.push(out.subarray(at, at + size))
    at += size
    // Git frames every answer with exactly one trailing newline, so a byte
    // here that is not one means the stream already desynced: tolerating it
    // would land every later answer on the wrong request, which is worse
    // than stopping.
    if (out[at] !== 0x0a) throw outOfFrame(`no newline after "${request}"'s content`)
    at += 1
  }
  if (at !== out.length) throw outOfFrame(`${out.length - at} bytes follow the ${requests.length} answers`)
  return answers
}

/**
 * The blobs of many paths at one revision, read through one
 * `git cat-file --batch` process: a Map keyed by path, a path git
 * holds nothing for absent — the caller decides that policy, exactly
 * as `readBlob`'s undefined did. Content is raw bytes; callers call
 * `.toString('utf8')` explicitly. The answers come back in the order
 * of the requests (git-cat-file(1)), which parseGitCatFileBatch pins.
 *
 * Two bounds worth knowing: a pass whose answers exceed `maxBuffer`
 * fails as a GitError (the same ceiling the per-file reads applied to
 * each file); and a path holding a newline cannot be framed at all —
 * the protocol delimits requests with newlines and escapes nothing —
 * so such a path is refused as a GitError and `readBlob` stays its
 * reader.
 */
export const batchReadBlobs = (root: string, revision: string, paths: ReadonlyArray<string>): Map<string, Buffer> => {
  const blobs = new Map<string, Buffer>()
  // Nothing asked, nothing spawned: an empty pass is an empty Map.
  if (paths.length === 0) return blobs
  // Refused here, loudly, rather than let an unframeable request corrupt the
  // framing of every answer after it.
  const unframeable = paths.find((path) => path.includes('\n'))
  if (unframeable !== undefined)
    throw new GitError(`a path holding a newline cannot be asked of git cat-file --batch: "${unframeable}"`)
  const requests = paths.map((path) => `${revision}:./${path}`)
  // spawnSync is the no-leak shape the solution asks for: the call returns only
  // after the child has exited, so there is no handle to release and nothing to
  // leak on interruption — one process per call, never one per file (issue 30).
  const run = spawnSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: `${requests.join('\n')}\n`,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  if (run.error !== undefined) throw new GitError(`git cat-file --batch could not run: ${run.error.message}`)
  if (run.status !== 0)
    throw new GitError(`git cat-file --batch failed (${run.status}): ${run.stderr.toString('utf8').trim()}`)
  // Git has nothing to say on a clean batch run, so stderr output on exit 0 is
  // a failure signal in its own right — mapped here, not merely quoted.
  if (run.stderr.length > 0) throw new GitError(`git cat-file --batch failed: ${run.stderr.toString('utf8').trim()}`)
  const answers = parseGitCatFileBatch(run.stdout, requests)
  // The count assertion the ordering guarantee rests on: one parsed answer per
  // request, so the fold below never shifts a blob onto a neighbouring path.
  if (answers.length !== requests.length)
    throw new GitError(`git cat-file --batch answered ${answers.length} times for ${requests.length} requests`)
  paths.forEach((path, at) => {
    const blob = answers[at]
    // A path git holds nothing for stays absent; the caller decides what that means.
    if (blob !== undefined) blobs.set(path, blob)
  })
  return blobs
}

/** Directories that hold dependencies or build output under a name no source directory takes. A dot directory is never walked. */
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'vendor', 'venv', '__pycache__'])

/** Walks a directory for its source files when git cannot list them. */
const walk = (dir: string, root: string, out: Array<string>): void => {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, root, out)
    else if (entry.isFile())
      out.push(
        full
          .split(sep)
          .join('/')
          .slice(root.split(sep).join('/').length + 1)
      )
  }
}

/**
 * Every file of the working tree, relative to the krudo root and in posix
 * form: tracked and untracked files git lists, or a walk of the directory
 * when there is no git. Dependencies and build output are left out. The
 * resolvers read the whole tree; `sourceFiles` picks what has a language.
 */
export const worktreeFiles = (root: string): ReadonlyArray<string> => {
  const listed = git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'])
  const files =
    listed !== undefined
      ? listed.split('\0').filter((path) => path !== '')
      : (() => {
          const out: Array<string> = []
          walk(root, root, out)
          return out
        })()
  return [...new Set(files)].filter((path) => existsSync(join(root, path))).sort()
}

/** The text of a working-tree file; undefined when it cannot be read. */
export const readWorktree = (root: string, path: string): string | undefined => {
  try {
    const abs = join(root, path)
    return statSync(abs).isFile() ? readFileSync(abs, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/** True when a directory is where krudo keeps its own files for a project. */
const usesKrudo = (dir: string): boolean =>
  existsSync(join(dir, 'krudo.config.ts')) ||
  existsSync(join(dir, 'krudo', 'architecture', 'rules.yaml')) ||
  existsSync(join(dir, 'krudo', 'AGENTS.md'))

/**
 * The krudo root for a command that reads code rather than claims: `--root`
 * when given; else the nearest directory upward that uses krudo; else the
 * git repository's top; else where the command ran. Unlike `resolveWorkspace`
 * this assumes no Node project: a Go repository is a krudo root too. The root
 * is canonicalised — a root reached through a symlink is the same root as the
 * real path.
 */
export const codeRoot = (start: string, root?: string | undefined): string => {
  if (root !== undefined && root !== '') return canonical(resolve(start, root))
  let dir = realpathSync(start)
  for (;;) {
    if (usesKrudo(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const top = git(start, ['rev-parse', '--show-toplevel'])?.trim()
  return top !== undefined && top !== '' ? canonical(top) : realpathSync(start)
}

/** A folder as the system names it: macOS hands out `/var/…` where it reports `/private/var/…` for one folder. A folder that is not there is kept as given. */
export const canonical = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** A path under the krudo root, in posix form; undefined when it is the root itself or lies outside it. */
export const underRoot = (root: string, absolute: string): string | undefined => {
  const rel = relative(root, absolute).split(sep).join('/')
  return rel === '' || rel.startsWith('../') || rel === '..' || isAbsolute(rel) ? undefined : rel
}
