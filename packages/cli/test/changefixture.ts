import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { runRole, type ModelPort, type ModelRequest, type PlannerInterface } from '@krudo/agents'
import { afterEach, vi } from 'vitest'
import type { GhPort } from '../src/github.js'
import type { AskFn } from '../src/designgates.js'
import { type Design, readDesign, saveDesign } from '../src/designstore.js'
import type { Target } from '../src/changestore.js'
import { resolveTarget } from '../src/changegates.js'
import type { Evidence, Row } from '../src/evidencefacts.js'
import { fingerprint, LOCK_VERSION, type LockFile } from '../src/lock.js'
import { readClaimSource } from '../src/source.js'

// ---------------------------------------------------------------------------
// A git repository that is a krudo root: a Go module with the rules file, a package that uses krudo, and a skipped test outside the diff
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-change-')))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const RULES = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`

const STORAGE_IMPORT = 'package domain\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n'
const CLEAN = 'package domain\n\nvar _ = 1\n'
const SAVES = 'package domain\n\nfunc Save(key string) error {\n\treturn nil\n}\n'
const SKIPPED = 'package domain\n\nimport "testing"\n\nfunc TestA(t *testing.T) {\n\tt.Skip("nope")\n}\n'

const CLAIM = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App } from './f.js'
export const r = requirement('I can do it', F).pipe(
  executor(App, {
    act: Effect.void,
    observe: (result) =>
      Effect.gen(function* () {
        yield* assert.deepEqual(result, { ok: true })
      })
  })
)
`

const CLAIM_NOTHING = `import { Effect } from 'effect'
import { executor, requirement } from '@krudo/core'
import { F, App } from './f.js'
export const r2 = requirement('I can do it too', F).pipe(
  executor(App, {
    act: Effect.void,
    observe: () => Effect.void
  })
)
`

/** A lock that holds the one claim of a file, as agreed. */
const lockOf = (claimText: string, id: string, file: string): string => {
  const read = readClaimSource(`/nowhere/${file}`, claimText)
  if ('error' in read) throw new Error(read.error)
  const src = read.claims[0]!
  const fp = fingerprint({ id, name: src.name, givens: src.givens, executors: src.executors.map((e) => e.tag) }, src)
  const lock: LockFile = {
    version: LOCK_VERSION,
    claims: {
      [id]: {
        id,
        file,
        hash: fp.hash,
        name: fp.name,
        givens: fp.givens,
        registrations: fp.registrations,
        observes: fp.observes,
        agreed: { by: 'Kay', at: '2026-12-23T09:00:00.000Z', through: 'terminal' },
        history: [],
        notProven: []
      }
    }
  }
  return `${JSON.stringify(lock, null, 2)}\n`
}

interface Repo {
  readonly root: string
  readonly base: string
}

/** A git repository on `main`, checked out on `feat`. `claims: false` leaves the claim file out: krudo done would load it through the test loader. */
const repo = (files: Record<string, string> = {}, options: { claims?: boolean; config?: string } = {}): Repo => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Kay')
  git(root, 'config', 'user.email', 'kay@x')
  write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
  write(root, 'krudo/architecture/rules.yaml', RULES)
  write(root, 'tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n')
  write(root, 'package.json', '{"name":"@x/mod","type":"module"}\n')
  write(root, 'krudo/index.ts', 'export {}\n')
  write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
  write(root, 'internal/app/app.go', 'package app\n\nvar X = 1\n')
  write(root, 'internal/app/app_test.go', SKIPPED)
  write(root, 'internal/domain/order.go', CLEAN)
  write(root, 'internal/domain/old.go', STORAGE_IMPORT)
  if (options.claims !== false) {
    write(root, 'krudo/r.ts', CLAIM)
    write(root, 'krudo/lock.json', lockOf(CLAIM, 'r', 'krudo/r.ts'))
  }
  if (options.config !== undefined) write(root, 'krudo.config.ts', options.config)
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=Kay', '-c', 'user.email=kay@x', 'commit', '-q', '-m', 'init')
  const base = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '-q', '-b', 'feat')
  return { root, base }
}

/** Changes files on the current branch and commits; `null` deletes. Returns the head. */
const change = (root: string, files: Record<string, string | null>, message = 'feat'): string => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(root, path))
    else write(root, path, text)
  }
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=Kay', '-c', 'user.email=kay@x', 'commit', '-q', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

const noGh = async (): Promise<{ readonly ok: false; readonly message: string }> => ({
  ok: false,
  message: 'gh is not asked here'
})

/** The branch target of a repository, resolved. */
const targetOf = async (root: string): Promise<Target> => {
  const resolved = await resolveTarget(root, 'branch:feat', noGh)
  if (!resolved.ok) throw new Error(resolved.message)
  return resolved.target
}

/** A `gh` that answers for pull request 12 of the repository, its head where the branch stands. */
const ghFor = (root: string, number = 12): GhPort & { readonly calls: ReadonlyArray<ReadonlyArray<string>> } => {
  const calls: Array<ReadonlyArray<string>> = []
  const view = async (): Promise<{ readonly ok: true; readonly stdout: string }> => ({
    ok: true as const,
    stdout: JSON.stringify({
      number,
      title: 'Add a save port',
      url: `https://github.com/x/mod/pull/${number}`,
      state: 'OPEN',
      baseRefName: 'main',
      headRefName: 'feat',
      baseRefOid: git(root, 'rev-parse', 'main'),
      headRefOid: git(root, 'rev-parse', 'feat')
    })
  })
  const port: GhPort = async (args) => {
    calls.push(args)
    if (args[0] === 'pr' && args[1] === 'view') return view()
    return { ok: true, stdout: '' }
  }
  Object.defineProperty(port, 'calls', { get: () => [...calls] })
  return port as GhPort & { readonly calls: ReadonlyArray<ReadonlyArray<string>> }
}

/** A design saved under the root, with the one interface and the one task the tests need. */
const saveTheDesign = (
  root: string,
  options: { state?: Design['state']; iface?: Partial<PlannerInterface>; taskPaths?: ReadonlyArray<string> } = {}
): Design => {
  const design: Design = {
    id: 'd_0123456789ab',
    goal: 'Let the domain save',
    openedAt: '2026-12-23T10:00:00.000Z',
    baseCommit: 'none',
    source: 'planner',
    state: options.state ?? 'agreed',
    summary: 'The domain saves.',
    decisions: [],
    interfaces: [
      {
        name: 'Save',
        signature: 'Save(key string): Promise<void>',
        path: 'internal/domain/order.go',
        new: false,
        callers: 0,
        rules: [],
        ...options.iface
      }
    ],
    phases: [
      {
        name: 'One',
        goal: '',
        tasks: [
          {
            id: 'T1',
            title: 'Save',
            paths: (options.taskPaths ?? ['internal/domain/order.go']).map((path) => ({ path, new: false }))
          }
        ]
      }
    ]
  }
  saveDesign(root, design)
  return design
}

/** The design the tests saved, as `readDesign` gives it. */
const theDesign = (root: string): Design => {
  const read = readDesign(root, 'd_0123456789ab')
  if (!read.ok) throw new Error(read.message)
  return read.design
}

/**
 * A design of nine tasks, saved under the root: T1 owns the order file the
 * tests change, and T2 to T9 own files of their own, each with an interface —
 * the many-workers story one change answers for one task of.
 */
const saveNineTaskDesign = (root: string): Design => {
  const others = Array.from({ length: 8 }, (_, i) => i + 2)
  const design: Design = {
    id: 'd_0123456789ab',
    goal: 'Let the domain save',
    openedAt: '2026-12-23T10:00:00.000Z',
    baseCommit: 'none',
    source: 'planner',
    state: 'agreed',
    summary: 'The domain saves.',
    decisions: [],
    interfaces: [
      {
        name: 'Save',
        signature: 'Save(key string): Promise<void>',
        path: 'internal/domain/order.go',
        new: false,
        callers: 0,
        rules: []
      },
      ...others.map((n) => ({
        name: `Next${n}`,
        signature: `Next${n}(key string): Promise<void>`,
        path: `internal/domain/t${n}.go`,
        new: true,
        rules: []
      }))
    ],
    phases: [
      {
        name: 'All',
        goal: '',
        tasks: [
          { id: 'T1', title: 'Save', paths: [{ path: 'internal/domain/order.go', new: false }] },
          ...others.map((n) => ({
            id: `T${n}`,
            title: `Next ${n}`,
            paths: [{ path: `internal/domain/t${n}.go`, new: true }]
          }))
        ]
      }
    ]
  }
  saveDesign(root, design)
  return design
}

const BRIEF = {
  id: 'b_0123456789ab',
  package: '@x/mod',
  openedAt: '2026-12-23T09:00:00.000Z',
  state: 'frozen',
  text: 'Save an order',
  rounds: [],
  questions: [],
  requirements: [
    {
      n: 1,
      name: 'A shopper can save an order',
      kind: 'limit-reached',
      feature: 'Orders',
      why: '',
      status: 'agreed',
      agreed: true
    }
  ],
  overlapping: [],
  proposals: [],
  changeRequests: [],
  applied: [],
  ruleOverrides: [],
  runs: [{ at: '2026-12-23T09:30:00.000Z', showed: 'failed' as const }]
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

type Answer = Partial<Evidence<Row>>

const NONE: Answer = {
  rows: [],
  found: false,
  target: undefined,
  unverified: [{ reason: 'no source is configured', verifiedBy: 'a source in designs.sources' }],
  disagreements: [],
  failed: [],
  coverage: [],
  sources: []
}

const STALE: Answer = {
  ...NONE,
  unverified: [{ reason: 'stale: the sources answer for another revision', verifiedBy: 'the head checked out' }]
}

const located = (path: string, line: number): Answer => ({
  rows: [],
  found: true,
  target: { path, line },
  unverified: [],
  disagreements: [],
  failed: [],
  coverage: [],
  sources: [{ source: 'agent-lsp', query: 'implementations Save', revision: 'none', digest: 'f'.repeat(64) }]
})

/** A scripted `ask`: answers by `<question> <target>` and, as the real one does, refuses a revision other than the working tree's before it answers. */
const scriptedAsk = (table: Readonly<Record<string, Answer>> = {}) => {
  const asked: Array<{ question: string; target: string; revision: string; wanted: string }> = []
  const ask: AskFn = async (options) => {
    asked.push({
      question: options.question,
      target: options.target,
      revision: options.revision,
      wanted: options.wanted
    })
    if (options.wanted !== options.revision) return STALE as Awaited<ReturnType<AskFn>>
    return (table[`${options.question} ${options.target}`] ?? NONE) as Awaited<ReturnType<AskFn>>
  }
  return { ask, asked }
}

/** A source that knows where Save is declared: the design's interface is implemented. */
const serving = (): AskFn => scriptedAsk({ 'implementations Save': located('internal/domain/order.go', 3) }).ask

/** A port that answers in order, and records every prompt it was asked. */
const port = (answers: ReadonlyArray<unknown>): ModelPort & { readonly prompts: ReadonlyArray<string> } => {
  const prompts: string[] = []
  let index = 0
  const ask = (request: ModelRequest): Effect.Effect<unknown, unknown> =>
    Effect.sync(() => {
      prompts.push(request.prompt)
      const answer = answers[index++]
      if (answer instanceof Error) throw answer
      return answer
    })
  return {
    ask,
    get prompts() {
      return [...prompts]
    }
  }
}

/** A port with no model behind it: every question fails, and each is counted. */
const failing = (): ModelPort & { readonly count: () => number } => {
  let asked = 0
  return Object.assign(
    {
      ask: () => {
        asked++
        return Effect.fail(new Error('no model is configured'))
      }
    },
    { count: () => asked }
  )
}

/** What the Summarizer answers over the fixture's diff. */
const SUMMARY = {
  summary: 'The domain learns to save.',
  files: [{ path: 'internal/domain/order.go', digest: 'Declares Save.' }]
}

/** What the Reviewer answers over the fixture's diff: nothing to report. */
const REVIEW = { findings: [] }

/** What the Explainer answers. */
const ANSWER = {
  relation: 'conflicts' as const,
  answer: 'Save returns nil for every key.',
  citations: [{ path: 'internal/domain/order.go', line: 3 }]
}

export {
  ANSWER,
  BRIEF,
  CLAIM,
  CLAIM_NOTHING,
  CLEAN,
  REVIEW,
  RULES,
  SAVES,
  SKIPPED,
  STORAGE_IMPORT,
  SUMMARY,
  change,
  failing,
  ghFor,
  git,
  located,
  noGh,
  port,
  repo,
  saveNineTaskDesign,
  saveTheDesign,
  scriptedAsk,
  scratch,
  serving,
  targetOf,
  theDesign,
  write,
  runRole
}
