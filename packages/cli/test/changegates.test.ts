import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PlannerInterface } from '@krudo/agents'
import { runEffect } from '../src/command.js'
import { type ChangeRawItem, type Target } from '../src/changestore.js'
import { resolveTarget, runChangeGates, type ChangeGateFacts } from '../src/changegates.js'
import { type Design, readDesign, saveDesign } from '../src/designstore.js'
import { doneVerb, toObject, verdictOf } from '../src/done.js'
import type { Evidence, Row } from '../src/evidencefacts.js'
import { fingerprint, LOCK_VERSION, type LockFile } from '../src/lock.js'
import { readClaimSource } from '../src/source.js'
import { resolveWorkspace } from '../src/workspace.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-changegates-')))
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

/** A git repository on `main`, checked out on `feat`: a Go module with the rules file, a package that uses krudo, and a skipped test outside the diff. */
const repo = (
  files: Record<string, string> = {},
  options: { claims?: boolean } = {}
): { root: string; base: string } => {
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

const NOT_KNOWN: Answer = {
  ...NONE,
  unverified: [],
  failed: [{ source: 'agent-lsp', reason: 'found no symbol named Save' }]
}

/** A scripted `ask`: answers by `<question> <target>` and, as the real one does, refuses a revision other than the working tree's before it answers. */
const scriptedAsk = (table: Readonly<Record<string, Answer>> = {}) => {
  const asked: Array<{ question: string; target: string; revision: string; wanted: string }> = []
  const ask: ChangeGateFacts['ask'] = async (options) => {
    asked.push({
      question: options.question,
      target: options.target,
      revision: options.revision,
      wanted: options.wanted
    })
    if (options.wanted !== options.revision) return STALE as Awaited<ReturnType<ChangeGateFacts['ask']>>
    return (table[`${options.question} ${options.target}`] ?? NONE) as Awaited<ReturnType<ChangeGateFacts['ask']>>
  }
  return { ask, asked }
}

const gates = (overrides: Partial<ChangeGateFacts> & Pick<ChangeGateFacts, 'root' | 'target'>) =>
  runChangeGates({
    changeId: 'c_0123456789ab',
    design: undefined,
    brief: undefined,
    review: undefined,
    withReview: false,
    configured: [],
    languages: undefined,
    ask: scriptedAsk().ask,
    ...overrides
  })

const ofGate = (run: Awaited<ReturnType<typeof runChangeGates>>, gate: string): ReadonlyArray<ChangeRawItem> =>
  run.ok ? run.items.filter((item) => item.gate === gate) : []

const BRIEF = {
  id: 'b_0123456789ab',
  package: '@x/mod',
  openedAt: '2026-12-23T09:00:00.000Z',
  state: 'frozen',
  text: 'Save an order',
  rounds: [],
  questions: [],
  requirements: [],
  overlapping: [],
  proposals: [],
  changeRequests: [],
  applied: [],
  ruleOverrides: [],
  runs: [{ at: '2026-12-23T09:30:00.000Z', showed: 'failed' as const }]
}

// ---------------------------------------------------------------------------
// The target (decision 64)
// ---------------------------------------------------------------------------

describe('a target resolves to two revisions and its files', () => {
  it('branch:<name> is measured from its merge-base with the default branch; the files carry how they differ', async () => {
    const { root, base } = repo()
    const head = change(root, {
      'internal/domain/new.go': CLEAN,
      'internal/app/app.go': null,
      'internal/domain/order.go': 'package domain\n\nvar _ = 2\n'
    })
    expect(await resolveTarget(root, 'branch:feat', noGh)).toEqual({
      ok: true,
      target: {
        given: 'branch:feat',
        kind: 'branch',
        base,
        head,
        baseLabel: 'main',
        headLabel: 'feat',
        files: [
          { path: 'internal/app/app.go', status: 'D' },
          { path: 'internal/domain/new.go', status: 'A' },
          { path: 'internal/domain/order.go', status: 'M' }
        ],
        pullRequest: undefined
      } satisfies Target
    })
  })

  it('a range names both revisions, as they were given and as they resolve', async () => {
    const { root, base } = repo()
    const head = change(root, { 'internal/domain/new.go': CLEAN })
    expect(await resolveTarget(root, 'main..feat', noGh)).toMatchObject({
      ok: true,
      target: { given: 'main..feat', kind: 'range', base, head, baseLabel: 'main', headLabel: 'feat' }
    })
    expect(await resolveTarget(root, `${base}..${head}`, noGh)).toMatchObject({
      ok: true,
      target: { base, head, baseLabel: base, headLabel: head }
    })
  })

  it('what cannot be resolved is a message: an unknown revision, a bare word, a...b, a range that changes nothing, a branch with no default branch, no git', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/new.go': CLEAN })
    for (const [given, word] of [
      ['branch:nope', 'unknown revision "nope"'],
      ['main..nope', 'unknown revision "nope"'],
      ['feat', 'is not a target'],
      ['main...feat', 'is not a range'],
      ['..feat', 'is not a range'],
      ['main..', 'is not a range'],
      ['main..main', 'nothing differs between main and main'],
      ['branch:main', 'nothing differs between main and main']
    ] as const) {
      const resolved = await resolveTarget(root, given, noGh)
      expect(resolved.ok, given).toBe(false)
      expect(resolved.ok ? '' : resolved.message, given).toContain(word)
    }
    git(root, 'branch', '-q', '-m', 'main', 'trunk')
    const noDefault = await resolveTarget(root, 'branch:feat', noGh)
    expect(noDefault.ok).toBe(false)
    expect(noDefault.ok ? '' : noDefault.message).toContain('no default branch')
    const notGit = await resolveTarget(scratch(), 'a..b', noGh)
    expect(notGit.ok).toBe(false)
    expect(notGit.ok ? '' : notGit.message).toContain('not a repository with commits')
  })

  it('pr:<n> is read through gh: the pull request, the head it names and the merge-base with its base, the files from git', async () => {
    const { root, base } = repo()
    const head = change(root, { 'internal/domain/new.go': CLEAN })
    const calls: ReadonlyArray<string>[] = []
    const gh = async (args: ReadonlyArray<string>) => {
      calls.push(args)
      return {
        ok: true as const,
        stdout: JSON.stringify({
          number: 12,
          title: 'Add a domain file',
          url: 'https://github.com/x/mod/pull/12',
          state: 'OPEN',
          baseRefName: 'main',
          headRefName: 'feat',
          baseRefOid: base,
          headRefOid: head
        })
      }
    }
    expect(await resolveTarget(root, 'pr:12', gh)).toEqual({
      ok: true,
      target: {
        given: 'pr:12',
        kind: 'pr',
        base,
        head,
        baseLabel: 'main',
        headLabel: 'feat',
        files: [{ path: 'internal/domain/new.go', status: 'A' }],
        pullRequest: {
          number: 12,
          title: 'Add a domain file',
          url: 'https://github.com/x/mod/pull/12',
          state: 'OPEN',
          baseRef: 'main',
          headRef: 'feat'
        }
      } satisfies Target
    })
    expect(calls[0]?.slice(0, 4)).toEqual(['pr', 'view', '12', '--json'])
  })

  it('a pull request whose head this repository does not hold resolves, with no files known; a failing gh, a bad number and an answer with no head are messages', async () => {
    const { root, base } = repo()
    const view = (headRefOid: string) => async () => ({
      ok: true as const,
      stdout: JSON.stringify({
        number: 12,
        title: 'From afar',
        url: 'u',
        state: 'OPEN',
        baseRefName: 'main',
        headRefName: 'feat',
        baseRefOid: base,
        headRefOid
      })
    })
    expect(await resolveTarget(root, 'pr:12', view('f'.repeat(40)))).toMatchObject({
      ok: true,
      target: { head: 'f'.repeat(40), files: [], pullRequest: { title: 'From afar' } }
    })
    expect(await resolveTarget(root, 'pr:12', async () => ({ ok: false as const, message: 'gh: no login' }))).toEqual({
      ok: false,
      message: 'pr:12 could not be read: gh: no login'
    })
    const bad = await resolveTarget(root, 'pr:twelve', view('f'.repeat(40)))
    expect(bad.ok).toBe(false)
    expect(bad.ok ? '' : bad.message).toContain('the number comes after pr:')
    const noHead = await resolveTarget(root, 'pr:12', async () => ({ ok: true as const, stdout: '{"number":12}' }))
    expect(noHead.ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// C1–C3
// ---------------------------------------------------------------------------

describe('the rules, guard and scope gates', () => {
  it('C1: a violation new in the diff is a rules finding with its rule, file and line; the same one at the base is grandfathered; an import not placed is unverified', async () => {
    const { root } = repo()
    const head = change(root, {
      'internal/domain/bad.go': STORAGE_IMPORT,
      // The old violation is in the diff and still there: measured from the base, it is the baseline's.
      'internal/domain/old.go':
        'package domain\n\n// a comment moves the import\n\nimport "github.com/x/mod/internal/storage"\n\nvar _ = storage.X\n',
      'scripts/alias.ts': "import { config } from '@/config'\nexport const x = config\n"
    })
    const run = await gates({ root, target: await targetOf(root) })
    expect(run.ok).toBe(true)
    if (!run.ok) return
    expect(run.gates).toEqual([
      { gate: 'rules', status: 'finding' },
      { gate: 'guard', status: 'clean' },
      { gate: 'scope', status: 'not-linked' },
      { gate: 'contract', status: 'not-linked' },
      { gate: 'claims', status: 'not-linked' }
    ])
    expect(run.items).toEqual([
      expect.objectContaining({
        kind: 'finding',
        gate: 'rules',
        key: 'rules:domain/internal/storage:internal/domain/bad.go:internal/storage',
        path: 'internal/domain/bad.go',
        line: 3,
        rule: 'domain/internal/storage',
        severity: 'error',
        text: 'internal/domain/bad.go:3 imports internal/storage, which the layer domain forbids: The domain depends only on its own ports.'
      }),
      expect.objectContaining({
        kind: 'unverified',
        gate: 'rules',
        key: 'rules:scripts/alias.ts:unverified',
        path: 'scripts/alias.ts',
        text: 'the imports of scripts/alias.ts could not all be placed (a tsconfig path alias), so the rules gate could not run on it'
      })
    ])
    expect(run.coverage.map((c) => [c.language, c.files])).toEqual([
      ['go', 2],
      ['ts', 1]
    ])
    expect(run.sources.map((s) => [s.source, s.revision])).toEqual([
      ['tree-sitter', head],
      ['tree-sitter', expect.stringMatching(/^[0-9a-f]{40}$/)]
    ])
    expect(run.revision).toBe(head)
  })

  it('C2: the fouls over the diff, in Go and in a claim file, with their file and line; the same foul outside the diff is none', async () => {
    const { root } = repo()
    change(root, {
      'internal/domain/order_test.go': SKIPPED,
      'krudo/r2.ts': CLAIM_NOTHING,
      'krudo/sleep.test.ts': "import { Effect } from 'effect'\n\nit('waits', () => Effect.sleep(10))\n"
    })
    const run = await gates({ root, target: await targetOf(root) })
    expect(run.ok).toBe(true)
    if (!run.ok) return
    const guard = ofGate(run, 'guard')
    // By file, then line: the same diff gives the same list.
    expect(guard.map((item) => [item.rule, item.path, item.line, item.key])).toEqual([
      ['skipped-test', 'internal/domain/order_test.go', 6, 'guard:skipped-test:internal/domain/order_test.go:6'],
      ['observe-asserts-nothing', 'krudo/r2.ts', undefined, 'guard:observe-asserts-nothing:krudo/r2.ts:r2'],
      ['unagreed-claim', 'krudo/r2.ts', undefined, 'guard:unagreed-claim:krudo/r2.ts:r2'],
      ['sleep', 'krudo/sleep.test.ts', 3, 'guard:sleep:krudo/sleep.test.ts:3']
    ])
    expect(guard[0]!.text).toBe('skipped-test: t.Skip("nope") — test is skipped')
    expect(guard[2]!.text).toContain('claim was added but never agreed')
    // internal/app/app_test.go is skipped too, and untouched by the diff: not this change's business.
    expect(run.items.some((item) => item.path === 'internal/app/app_test.go')).toBe(false)
    expect(run.gates.find((g) => g.gate === 'guard')?.status).toBe('finding')
  })

  it('C3: with an agreed design, a path of the diff that no task touches is drift; a design not agreed is one finding; no design is not-linked', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/bad.go': STORAGE_IMPORT })
    const target = await targetOf(root)
    saveTheDesign(root, { state: 'agreed' })
    const agreed = await gates({ root, target, design: theDesign(root) })
    expect(ofGate(agreed, 'scope')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'scope:internal/domain/bad.go:drift',
        path: 'internal/domain/bad.go',
        text: 'internal/domain/bad.go is changed, and no task of design d_0123456789ab touches it'
      })
    ])
    saveTheDesign(root, { state: 'proposed' })
    const proposed = await gates({ root, target, design: theDesign(root) })
    expect(ofGate(proposed, 'scope')).toEqual([
      expect.objectContaining({
        key: 'scope:d_0123456789ab:not-agreed',
        text: 'the linked design d_0123456789ab is proposed, not agreed: krudo design agree d_0123456789ab shape'
      })
    ])
    const none = await gates({ root, target })
    expect(none.ok && none.gates.find((g) => g.gate === 'scope')?.status).toBe('not-linked')
  })
})

/** The design the tests saved, as `readDesign` gives it. */
const theDesign = (root: string): Design => {
  const read = readDesign(root, 'd_0123456789ab')
  if (!read.ok) throw new Error(read.message)
  return read.design
}

// ---------------------------------------------------------------------------
// C4, C5 and the review check
// ---------------------------------------------------------------------------

describe('the contract and claims gates, and the review check', () => {
  /** A repository whose branch declares Save where the design says it lives. */
  // No claim file here: krudo done would load it through the test loader, which is not what C5 is about.
  const designed = (iface: Partial<PlannerInterface> = {}): { root: string; head: string; base: string } => {
    const { root, base } = repo({}, { claims: false })
    const head = change(root, {
      'internal/domain/order.go': 'package domain\n\nfunc Save(key string) error { return nil }\n'
    })
    saveTheDesign(root, { iface })
    return { root, head, base }
  }

  it('C4: located in the file the design names is implemented; in another file, or not known, is a finding; no source is unverified', async () => {
    const { root, head } = designed()
    const target = await targetOf(root)
    const clean = scriptedAsk({ 'implementations Save': located('internal/domain/order.go', 3) })
    const run = await gates({ root, target, design: theDesign(root), ask: clean.ask })
    expect(run.ok && run.contract).toEqual([
      { interface: 'Save', status: 'implemented', where: 'internal/domain/order.go:3', detail: '' }
    ])
    expect(ofGate(run, 'contract')).toEqual([])
    // The source is asked about the head; the working tree is the head here.
    expect(clean.asked).toEqual([{ question: 'implementations', target: 'Save', revision: head, wanted: head }])
    const elsewhere = await gates({
      root,
      target,
      design: theDesign(root),
      ask: scriptedAsk({ 'implementations Save': located('internal/storage/store.go', 1) }).ask
    })
    expect(ofGate(elsewhere, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'contract:Save:elsewhere',
        text: 'interface "Save" is declared at internal/storage/store.go:1, and the design names internal/domain/order.go'
      })
    ])
    const unknown = await gates({
      root,
      target,
      design: theDesign(root),
      ask: scriptedAsk({ 'implementations Save': NOT_KNOWN }).ask
    })
    expect(ofGate(unknown, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'contract:Save:not-implemented',
        text: 'interface "Save" is not implemented at the head: found no symbol named Save'
      })
    ])
    const none = await gates({ root, target, design: theDesign(root) })
    expect(ofGate(none, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'unverified',
        key: 'contract:Save:unverified',
        text: 'whether interface "Save" is implemented could not be asked: no source is configured'
      })
    ])
    expect(none.ok && none.gates.find((g) => g.gate === 'contract')?.status).toBe('unverified')
  })

  it('C4: the sources answer for the working tree: with the tree at another commit the check is stale and unverified, while the tree gates still read the head', async () => {
    const { root, head } = designed()
    const target = await targetOf(root)
    git(root, 'checkout', '-q', 'main')
    const scripted = scriptedAsk({ 'implementations Save': located('internal/domain/order.go', 3) })
    const run = await gates({ root, target, design: theDesign(root), ask: scripted.ask })
    expect(ofGate(run, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'unverified',
        text: 'whether interface "Save" is implemented could not be asked: stale: the sources answer for another revision'
      })
    ])
    expect(scripted.asked[0]).toMatchObject({ revision: git(root, 'rev-parse', 'HEAD'), wanted: head })
    // The rules gate read the committed tree at the head, not the working tree.
    expect(run.ok && run.coverage.map((c) => [c.language, c.files])).toEqual([['go', 1]])
  })

  it('C4: an interface whose file is not at the head is a finding, new or not', async () => {
    const { root } = designed({ path: 'internal/domain/save.go', new: true })
    const run = await gates({ root, target: await targetOf(root), design: theDesign(root) })
    expect(run.ok && run.contract).toEqual([
      { interface: 'Save', status: 'new', where: '', detail: 'the file is not at the head' }
    ])
    expect(ofGate(run, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        text: 'interface "Save" is marked new, and internal/domain/save.go is not at the head'
      })
    ])
  })

  it('a head the repository does not hold leaves every tree gate unverified, naming what would verify it', async () => {
    const { root, base } = designed()
    const afar = await resolveTarget(root, 'pr:12', async () => ({
      ok: true as const,
      stdout: JSON.stringify({
        number: 12,
        title: 'Afar',
        url: 'u',
        state: 'OPEN',
        baseRefName: 'main',
        headRefName: 'feat',
        baseRefOid: base,
        headRefOid: 'f'.repeat(40)
      })
    }))
    const run = await gates({
      root,
      target: afar.ok ? afar.target : (undefined as never),
      design: theDesign(root),
      withReview: true
    })
    expect(run.ok && run.gates.map((g) => [g.gate, g.status])).toEqual([
      ['rules', 'unverified'],
      ['guard', 'unverified'],
      ['scope', 'unverified'],
      ['contract', 'unverified'],
      ['claims', 'not-linked'],
      ['review', 'unverified']
    ])
    expect(run.ok && run.items.find((item) => item.gate === 'rules')).toMatchObject({
      key: `rules:${'f'.repeat(40)}:unreadable`,
      verifiedBy: 'git fetch fffffff into this repository, or check it out'
    })
  })

  it('C5: with a linked brief, krudo done is judged over the working tree and its reasons are findings; claimsBeforeCode is reported; another tree is unverified', async () => {
    const { root, head, base } = designed()
    const target = await targetOf(root)
    const noEvidence = await gates({ root, target, brief: BRIEF as never, design: theDesign(root) })
    expect(noEvidence.ok && noEvidence.claims).toEqual({
      brief: 'b_0123456789ab',
      done: false,
      claimsBeforeCode: true,
      reasons: ['there is no evidence yet: run "krudo run" first']
    })
    expect(ofGate(noEvidence, 'claims')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'claims:there is no evidence yet: run "krudo run" first',
        text: 'krudo done does not pass: there is no evidence yet: run "krudo run" first'
      })
    ])
    // With evidence and no claim to judge, done passes: the verdict is krudo done's own.
    // The evidence is recorded after every file was written, so none of them is stale against it.
    write(
      root,
      'krudo/evidence/latest.json',
      JSON.stringify({ at: new Date().toISOString(), root, records: [], known: {} })
    )
    const passes = await gates({ root, target, brief: BRIEF as never, design: theDesign(root) })
    expect(passes.ok && passes.claims?.done).toBe(true)
    expect(passes.ok && passes.gates.find((g) => g.gate === 'claims')?.status).toBe('clean')
    const { verdict } = await verdictOf(await runEffect(resolveWorkspace({ start: root })))
    expect(verdict.done).toBe(true)
    git(root, 'checkout', '-q', 'main')
    const stale = await gates({ root, target, brief: BRIEF as never, design: theDesign(root) })
    expect(ofGate(stale, 'claims')).toEqual([
      expect.objectContaining({
        kind: 'unverified',
        key: `claims:${head}:stale`,
        text: `krudo done reads the working tree, which is at ${base.slice(0, 7)} and not at the head ${head.slice(0, 7)} of the change`
      })
    ])
  })

  it('the review check: unverified until a review exists at the head, clean with one, unverified again when the head moves; open does not ask for it', async () => {
    const { root, head } = designed()
    const target = await targetOf(root)
    const review = { at: '2026-12-23T10:05:00.000Z', revision: head, summary: 'Saves.', digest: [], findings: [] }
    const none = await gates({ root, target, withReview: true })
    expect(none.ok && none.gates.find((g) => g.gate === 'review')).toEqual({ gate: 'review', status: 'unverified' })
    expect(none.ok && none.items.find((item) => item.gate === 'review')).toMatchObject({
      key: `review:none:${head}`,
      verifiedBy: 'krudo change review c_0123456789ab'
    })
    const some = await gates({ root, target, withReview: true, review })
    expect(some.ok && some.gates.find((g) => g.gate === 'review')).toEqual({ gate: 'review', status: 'clean' })
    const moved = await gates({ root, target, withReview: true, review: { ...review, revision: 'e'.repeat(40) } })
    expect(moved.ok && moved.gates.find((g) => g.gate === 'review')?.status).toBe('unverified')
    const opened = await gates({ root, target })
    expect(opened.ok && opened.gates.map((g) => g.gate)).not.toContain('review')
  })
})

// ---------------------------------------------------------------------------
// verdictOf: krudo done's own judgement, changing nothing
// ---------------------------------------------------------------------------

describe('verdictOf', () => {
  it('gives the verdict krudo done reports, and nothing of what the verb does beside', async () => {
    const workspace = join(import.meta.dirname, 'fixtures/workspace')
    const shop = join(workspace, 'packages/shop')
    const { verdict, diagnostics } = await verdictOf(
      await runEffect(resolveWorkspace({ start: workspace, root: shop }))
    )
    const reported = await doneVerb.run(['--root', shop, '--json'], workspace)
    expect(toObject(verdict)).toEqual(reported.result)
    expect(diagnostics.length).toBe(1)
  })
})
