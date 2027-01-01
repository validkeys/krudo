import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { PlannerInterface, RuleVerdict } from '@krudo/agents'
import type { Evidence, Row } from '../src/evidencefacts.js'
import { runEffect } from '../src/command.js'
import { type ChangeRawItem, type ChangeReview, type Target } from '../src/changestore.js'
import { resolveTarget, runChangeGates, type ChangeGateFacts } from '../src/changegates.js'
import { record as recordDesign, saveDesignRules } from '../src/designstore.js'
import { doneVerb, toObject, verdictOf } from '../src/done.js'
import { resolveWorkspace } from '../src/workspace.js'
import {
  BRIEF,
  CLAIM,
  CLAIM_NOTHING,
  CLEAN,
  RULES,
  SAVES,
  SKIPPED,
  STORAGE_IMPORT,
  change,
  git,
  noGh,
  repo,
  saveNineTaskDesign,
  saveTheDesign,
  scriptedAsk,
  scratch,
  targetOf,
  theDesign,
  write
} from './changefixture.js'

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

const gates = (overrides: Partial<ChangeGateFacts> & Pick<ChangeGateFacts, 'root' | 'target'>) =>
  runChangeGates({
    changeId: 'c_0123456789ab',
    design: undefined,
    delivers: undefined,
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

  it('a pull request whose base this repository does not hold is refused with the fetch guidance, not an empty diff', async () => {
    const { root } = repo()
    const head = change(root, { 'internal/domain/new.go': CLEAN })
    const base = '9'.repeat(40)
    const gh = async () => ({
      ok: true as const,
      stdout: JSON.stringify({
        number: 12,
        title: 'From a base afar',
        url: 'u',
        state: 'OPEN',
        baseRefName: 'main',
        headRefName: 'feat',
        baseRefOid: base,
        headRefOid: head
      })
    })
    const refused = await resolveTarget(root, 'pr:12', gh)
    expect(refused.ok).toBe(false)
    expect(refused.ok ? '' : refused.message).toContain(`pr:12`)
    expect(refused.ok ? '' : refused.message).toContain(base.slice(0, 7))
    expect(refused.ok ? '' : refused.message).toContain(
      `git fetch ${base.slice(0, 7)} into this repository, or check it out`
    )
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
      // scripts/alias.ts is a claim file, and no brief is linked: the guard answers unverified for it (B3).
      { gate: 'guard', status: 'unverified' },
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
      }),
      expect.objectContaining({
        kind: 'unverified',
        gate: 'guard',
        key: 'guard:claims-without-brief',
        text: 'claim files changed without a linked brief; observe-changed could not run'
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

  it("C2: the fouls over the diff's tests, in Go and in a claim file, with their file and line; the same foul outside the diff is none", async () => {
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
    // By file, then line: the same diff gives the same list. The claims-without-brief
    // item names no file of its own, so it sorts first.
    expect(guard.map((item) => [item.rule, item.path, item.line, item.key])).toEqual([
      [undefined, undefined, undefined, 'guard:claims-without-brief'],
      ['skipped-test', 'internal/domain/order_test.go', 6, 'guard:skipped-test:internal/domain/order_test.go:6'],
      ['observe-asserts-nothing', 'krudo/r2.ts', undefined, 'guard:observe-asserts-nothing:krudo/r2.ts:r2'],
      ['unagreed-claim', 'krudo/r2.ts', undefined, 'guard:unagreed-claim:krudo/r2.ts:r2'],
      ['sleep', 'krudo/sleep.test.ts', 3, 'guard:sleep:krudo/sleep.test.ts:3']
    ])
    expect(guard[1]!.text).toBe('skipped-test: t.Skip("nope") — test is skipped')
    expect(guard[3]!.text).toContain('claim was added but never agreed')
    // internal/app/app_test.go is skipped too, and untouched by the diff: not this change's business.
    expect(run.items.some((item) => item.path === 'internal/app/app_test.go')).toBe(false)
    expect(run.gates.find((g) => g.gate === 'guard')?.status).toBe('finding')
  })

  it('C2 reads tests only: a timer, a retry setting and SQL strings in application code are no finding; a timer in a test file still is', async () => {
    const { root } = repo()
    change(root, {
      'src/app/search.ts':
        'export const debounce = (fn: () => void): void => {\n  setTimeout(fn, 250)\n}\nexport const http = { retries: 3, timeout: 250 }\n',
      'src/db/users.ts': "export const listUsers = 'SELECT id, name FROM users ORDER BY name'\n",
      'src/wait.test.ts': "import { it } from 'vitest'\n\nit('waits', () => {\n  setTimeout(() => {}, 5)\n})\n"
    })
    const run = await gates({ root, target: await targetOf(root) })
    expect(run.ok).toBe(true)
    if (!run.ok) return
    // The fouls describe tests: in application code a timer, a retry setting and a query string are the code itself.
    // The .ts application files are claim files with no brief linked: the claims-without-brief item sorts first.
    expect(ofGate(run, 'guard').map((item) => [item.rule, item.path, item.line])).toEqual([
      [undefined, undefined, undefined],
      ['sleep', 'src/wait.test.ts', 4]
    ])
  })

  it("C2 still reads a claim that lives outside krudo/: its fouls are the change's, as they are under krudo/", async () => {
    const { root } = repo()
    change(root, { 'src/features/r9.ts': CLAIM_NOTHING })
    const run = await gates({ root, target: await targetOf(root) })
    expect(run.ok).toBe(true)
    if (!run.ok) return
    // The claim file outside krudo/ is still a claim file with no brief linked: the
    // claims-without-brief item sorts first.
    expect(ofGate(run, 'guard').map((item) => [item.rule, item.path])).toEqual([
      [undefined, undefined],
      ['observe-asserts-nothing', 'src/features/r9.ts'],
      ['unagreed-claim', 'src/features/r9.ts']
    ])
  })

  it('C3: with an agreed design, a path of the diff that no task touches is drift; a design not agreed is one finding; no design is not-linked', async () => {
    const { root } = repo()
    change(root, {
      'internal/domain/bad.go': STORAGE_IMPORT,
      // krudo's own records, committed by a repository that has not ignored them: never drift, for no task lists them.
      'krudo/changes/c_000000000000/target.json': '{}',
      'krudo/designs/d_000000000000/design.md': '---\n---\n',
      'krudo/briefs/b_000000000000.json': '{}',
      'krudo/evidence/latest.json': '{}'
    })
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
        text: 'the linked design d_0123456789ab is proposed, not agreed: krudo feature agree d_0123456789ab shape'
      })
    ])
    const none = await gates({ root, target })
    expect(none.ok && none.gates.find((g) => g.gate === 'scope')?.status).toBe('not-linked')
  })

  it('D1: a change that delivers T1 of nine tasks is held to T1 alone: its drift and one contract answer, not the work of the other eight', async () => {
    const { root } = repo({}, { claims: false })
    change(root, { 'internal/domain/order.go': 'package domain\n\nfunc Save(key string) error { return nil }\n' })
    const design = saveNineTaskDesign(root)
    const target = await targetOf(root)
    const scripted = scriptedAsk({ 'implementations Save': located('internal/domain/order.go', 3) })
    const delivered = await gates({ root, target, design, delivers: ['T1'], ask: scripted.ask })
    expect(delivered.ok && delivered.contract).toEqual([
      { interface: 'Save', status: 'implemented', where: 'internal/domain/order.go:3', detail: '' }
    ])
    expect(ofGate(delivered, 'scope')).toEqual([])
    expect(ofGate(delivered, 'contract')).toEqual([])
    // The sources were asked about the delivered interface alone.
    expect(scripted.asked).toHaveLength(1)
    // Without --delivers the same change answers for every task of the design, as it always did.
    const whole = await gates({ root, target, design })
    expect(whole.ok && whole.contract).toHaveLength(9)
    expect(ofGate(whole, 'contract')).toHaveLength(9)
    expect(whole.ok && whole.gates.find((g) => g.gate === 'contract')?.status).toBe('finding')
    expect(ofGate(whole, 'scope')).toEqual([])
    // A path a delivered task does not touch is drift, though another task of the design does touch it.
    // The commit stages t2.go alone: the design's records sit untracked, and a record file of the
    // linked design in the diff is the tamper finding the scope gate names (B1), not this test's business.
    write(root, 'internal/domain/t2.go', 'package domain\n\nvar _ = 1\n')
    git(root, 'add', 'internal/domain/t2.go')
    git(root, '-c', 'user.name=Kay', '-c', 'user.email=kay@x', 'commit', '-q', '-m', 'feat')
    const moved = await gates({ root, target: await targetOf(root), design, delivers: ['T1'] })
    expect(ofGate(moved, 'scope')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'scope:internal/domain/t2.go:drift',
        text: 'internal/domain/t2.go is changed, and no delivered task of design d_0123456789ab touches it'
      })
    ])
    const same = await gates({ root, target: await targetOf(root), design })
    expect(ofGate(same, 'scope')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// B1, B2: the linked design's own record files, and the rules the diff deletes
// ---------------------------------------------------------------------------

describe('the tamper and removed-rule checks', () => {
  const TWO = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
      - targets: ["internal/app"]
        rationale: The domain never calls the application.
        remediation: Emit an event and let internal/app subscribe
`

  const WITHOUT_STORAGE = `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/app"]
        rationale: The domain never calls the application.
        remediation: Emit an event and let internal/app subscribe
`

  it('B1: a record file of the linked design in the diff is a tamper finding, agreed or not', async () => {
    const { root } = repo()
    change(root, { 'krudo/designs/d_0123456789ab/tasks.md': '---\n---\n\n- [x] T1 widened by hand\n' })
    const target = await targetOf(root)
    saveTheDesign(root)
    const run = await gates({ root, target, design: theDesign(root) })
    expect(ofGate(run, 'scope')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        gate: 'scope',
        key: 'scope:krudo/designs/d_0123456789ab/tasks.md:tampered',
        path: 'krudo/designs/d_0123456789ab/tasks.md',
        severity: 'error',
        text: 'krudo/designs/d_0123456789ab/tasks.md is changed by the diff: the record files of design d_0123456789ab are exempt from the scope gate, and a change could widen them before it is checked'
      })
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'scope')?.status).toBe('finding')
    // Tampering is about the diff, not the design's state: a proposed design says it
    // too, and the tamper finding comes before the not-agreed one.
    saveTheDesign(root, { state: 'proposed' })
    const proposed = await gates({ root, target, design: theDesign(root) })
    expect(ofGate(proposed, 'scope').map((item) => item.key)).toEqual([
      'scope:krudo/designs/d_0123456789ab/tasks.md:tampered',
      'scope:d_0123456789ab:not-agreed'
    ])
  })

  it('B1: no design linked, the same edit is nothing: the tamper check is the linked design alone', async () => {
    const { root } = repo()
    change(root, { 'krudo/designs/d_0123456789ab/tasks.md': '---\n---\n' })
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'scope')).toEqual([])
    expect(run.ok && run.gates.find((g) => g.gate === 'scope')?.status).toBe('not-linked')
  })

  it("B1: another design's record files are not held: the linked design's alone are", async () => {
    const { root } = repo()
    change(root, { 'krudo/designs/d_other/tasks.md': '---\n---\n', 'internal/domain/other.go': CLEAN })
    const target = await targetOf(root)
    saveTheDesign(root)
    const run = await gates({ root, target, design: theDesign(root) })
    expect(ofGate(run, 'scope')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'scope:internal/domain/other.go:drift',
        text: 'internal/domain/other.go is changed, and no task of design d_0123456789ab touches it'
      })
    ])
  })

  it('B2: a rule the diff deletes from the rules file is a finding with no path and no line', async () => {
    const { root } = repo({ 'krudo/architecture/rules.yaml': TWO })
    change(root, { 'krudo/architecture/rules.yaml': WITHOUT_STORAGE })
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'rules')).toEqual([
      {
        kind: 'finding',
        gate: 'rules',
        key: 'rules:removed:domain/internal/storage',
        severity: 'error',
        text: 'rule domain/internal/storage is deleted from krudo/architecture/rules.yaml by this diff'
      }
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'rules')?.status).toBe('finding')
  })

  it('B2: the whole rules file deleted is one finding per id the base held', async () => {
    const { root } = repo()
    change(root, { 'krudo/architecture/rules.yaml': null })
    // The rules file is read from the working tree: one that parses is restored
    // uncommitted, while the head keeps the deletion the gates answer for.
    write(root, 'krudo/architecture/rules.yaml', RULES)
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'rules')).toEqual([
      {
        kind: 'finding',
        gate: 'rules',
        key: 'rules:removed:domain/internal/storage',
        severity: 'error',
        text: 'rule domain/internal/storage is deleted from krudo/architecture/rules.yaml by this diff'
      }
    ])
  })

  it('B2: a rule added and none deleted is no removed-rule item', async () => {
    const { root } = repo()
    change(root, { 'krudo/architecture/rules.yaml': TWO })
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'rules')).toEqual([])
    expect(run.ok && run.gates.find((g) => g.gate === 'rules')?.status).toBe('clean')
  })

  it('B2: a rules file the head does not load is unverified: deleted rules could not be named', async () => {
    const { root } = repo()
    change(root, { 'krudo/architecture/rules.yaml': 'version: v1alpha1\nlayers: []\n' })
    write(root, 'krudo/architecture/rules.yaml', RULES)
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'rules')).toEqual([
      {
        kind: 'unverified',
        gate: 'rules',
        key: 'rules:removed:unparsed',
        severity: 'error',
        text: 'the rules file at the head does not load, so deleted rules could not be named',
        verifiedBy: 'a rules file that parses at both main and feat'
      }
    ])
  })

  it('B2: a base this repository does not hold is unverified, and the lint does not die with nothing-differs', async () => {
    const { root } = repo()
    change(root, { 'krudo/architecture/rules.yaml': WITHOUT_STORAGE })
    // A target resolved elsewhere, carried here: its base is not a commit this repository holds.
    const target = await targetOf(root)
    const run = await gates({ root, target: { ...target, base: 'f'.repeat(40) } })
    expect(run.ok).toBe(true)
    expect(ofGate(run, 'rules')).toEqual([
      {
        kind: 'unverified',
        gate: 'rules',
        key: 'rules:removed:unverified',
        severity: 'error',
        text: 'the base of the diff is not a commit this repository holds, so deleted rules could not be named',
        verifiedBy: 'git fetch main into this repository, or check it out'
      }
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'rules')?.status).toBe('unverified')
  })

  it('B1: each of design.md, interfaces.md, tasks.md and rules.yaml of the linked design is a tamper finding', async () => {
    for (const file of ['design.md', 'interfaces.md', 'tasks.md', 'rules.yaml']) {
      const { root } = repo()
      change(root, { [`krudo/designs/d_0123456789ab/${file}`]: '---\n---\n' })
      const target = await targetOf(root)
      saveTheDesign(root)
      const run = await gates({ root, target, design: theDesign(root) })
      expect(ofGate(run, 'scope'), file).toEqual([
        expect.objectContaining({
          kind: 'finding',
          gate: 'scope',
          key: `scope:krudo/designs/d_0123456789ab/${file}:tampered`,
          path: `krudo/designs/d_0123456789ab/${file}`,
          severity: 'error'
        })
      ])
      expect(run.ok && run.gates.find((g) => g.gate === 'scope')?.status, file).toBe('finding')
    }
  })
})

// ---------------------------------------------------------------------------
// B3: claim files changed without a brief
// ---------------------------------------------------------------------------

describe('the guard answers when claim files changed without a brief', () => {
  // A change the lock still agrees with: the note sits outside every promise the fingerprint keeps.
  const commented = (): string => `${CLAIM}\n// a note the diff makes, outside every promise\n`

  it('B3: a claim file changed with no brief is one unverified guard item, and the gate answers unverified', async () => {
    const { root } = repo()
    change(root, { 'krudo/r.ts': commented() })
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'guard')).toEqual([
      {
        kind: 'unverified',
        gate: 'guard',
        key: 'guard:claims-without-brief',
        severity: 'error',
        text: 'claim files changed without a linked brief; observe-changed could not run',
        verifiedBy: 'link a brief with --brief <id> and re-run'
      }
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'guard')?.status).toBe('unverified')
  })

  it('B3: the same diff with a brief linked is no such item: the brief answers instead', async () => {
    const { root } = repo()
    change(root, { 'krudo/r.ts': commented() })
    const run = await gates({ root, target: await targetOf(root), brief: BRIEF as never })
    expect(ofGate(run, 'guard')).toEqual([])
  })

  it('B3: a diff touching no claim file is no such item', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order_test.go': SKIPPED })
    const run = await gates({ root, target: await targetOf(root) })
    expect(ofGate(run, 'guard').map((item) => [item.kind, item.rule])).toEqual([['finding', 'skipped-test']])
  })
})

// ---------------------------------------------------------------------------
// A5: the rules-verdict gate
// ---------------------------------------------------------------------------

describe('the rules-verdict gate: the review answers every agreed rule', () => {
  const RULES: ReadonlyArray<{ id: string; text: string }> = [
    { id: 'R1', text: 'Save rejects an empty key.' },
    { id: 'R2', text: 'Errors carry a code.' }
  ]
  const reviewAt = (revision: string, verdicts: ReadonlyArray<RuleVerdict>): ChangeReview => ({
    at: '2026-12-23T10:05:00.000Z',
    revision,
    summary: 'Saves.',
    digest: [],
    findings: [],
    ruleVerdicts: verdicts
  })
  const kept = (id: string, line: number): RuleVerdict => ({
    id,
    kept: true,
    evidence: `internal/domain/order.go:${line} the change keeps the rule`
  })
  /** A diff that changes the order file. */
  const saved = (): string => {
    const { root } = repo({}, { claims: false })
    change(root, { 'internal/domain/order.go': SAVES })
    return root
  }
  const writeRules = (root: string, rules: ReadonlyArray<{ id: string; text: string }> = RULES): void => {
    saveDesignRules(root, 'd_0123456789ab', rules)
  }
  const agreeRules = (root: string): void => {
    recordDesign(root, 'd_0123456789ab', {
      at: '2026-12-23T10:30:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'rules agreed',
      targets: []
    })
  }

  it('a review at the head whose verdicts keep every rule with a changed-line citation is clean', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    writeRules(root)
    agreeRules(root)
    const run = await gates({
      root,
      target,
      design,
      withReview: true,
      review: reviewAt(target.head, [kept('R1', 3), kept('R2', 4)])
    })
    expect(run.ok && run.gates.find((g) => g.gate === 'rules-verdict')).toEqual({
      gate: 'rules-verdict',
      status: 'clean'
    })
    expect(ofGate(run, 'rules-verdict')).toEqual([])
  })

  it('a kept:false verdict is a rules-verdict finding: the gate answers finding', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    writeRules(root)
    agreeRules(root)
    const run = await gates({
      root,
      target,
      design,
      withReview: true,
      review: reviewAt(target.head, [
        { id: 'R1', kept: false, evidence: 'internal/domain/order.go:3 the change drops the rule' },
        { id: 'R2', kept: false, evidence: 'internal/domain/order.go:4 and this one too' }
      ])
    })
    expect(ofGate(run, 'rules-verdict')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        gate: 'rules-verdict',
        key: 'rules-verdict:R1',
        severity: 'error',
        text: 'rule R1 is not kept: Save rejects an empty key.'
      }),
      expect.objectContaining({
        kind: 'finding',
        gate: 'rules-verdict',
        key: 'rules-verdict:R2',
        severity: 'error',
        text: 'rule R2 is not kept: Errors carry a code.'
      })
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'rules-verdict')?.status).toBe('finding')
  })

  it('a kept:true verdict whose evidence cites no changed line of the diff is unverified', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    writeRules(root)
    agreeRules(root)
    const run = await gates({
      root,
      target,
      design,
      withReview: true,
      review: reviewAt(target.head, [
        { id: 'R1', kept: true, evidence: 'the change plainly keeps the rule' },
        kept('R2', 4)
      ])
    })
    expect(ofGate(run, 'rules-verdict')).toEqual([
      expect.objectContaining({
        kind: 'unverified',
        gate: 'rules-verdict',
        key: 'rules-verdict:R1:uncited',
        severity: 'error',
        text: 'the verdict for rule R1 cites no changed line of the diff',
        verifiedBy: 'krudo change review c_0123456789ab'
      })
    ])
    expect(run.ok && run.gates.find((g) => g.gate === 'rules-verdict')?.status).toBe('unverified')
  })

  it('a review at an older revision counts for nothing: every rule answers unverified at the head', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    writeRules(root)
    agreeRules(root)
    const run = await gates({
      root,
      target,
      design,
      withReview: true,
      review: reviewAt('e'.repeat(40), [kept('R1', 3), kept('R2', 4)])
    })
    expect(ofGate(run, 'rules-verdict').map((item) => [item.kind, item.key])).toEqual([
      ['unverified', 'rules-verdict:R1:none'],
      ['unverified', 'rules-verdict:R2:none']
    ])
    expect(ofGate(run, 'rules-verdict')[0]).toMatchObject({
      severity: 'error',
      text: 'rule R1 has no verdict at the head: the review has not answered it',
      verifiedBy: 'krudo change review c_0123456789ab'
    })
  })

  it('no review at all: every rule answers unverified, and the item names what verifies it', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    writeRules(root)
    agreeRules(root)
    const run = await gates({ root, target, design, withReview: true })
    expect(ofGate(run, 'rules-verdict').map((item) => [item.kind, item.key])).toEqual([
      ['unverified', 'rules-verdict:R1:none'],
      ['unverified', 'rules-verdict:R2:none']
    ])
    expect(ofGate(run, 'rules-verdict')[0]).toMatchObject({
      text: 'rule R1 has no verdict at the head: the review has not answered it',
      verifiedBy: 'krudo change review c_0123456789ab'
    })
  })

  it('no design linked: the gate answers not-linked', async () => {
    const root = saved()
    const target = await targetOf(root)
    const run = await gates({ root, target, withReview: true })
    expect(run.ok && run.gates.find((g) => g.gate === 'rules-verdict')).toEqual({
      gate: 'rules-verdict',
      status: 'not-linked'
    })
    expect(ofGate(run, 'rules-verdict')).toEqual([])
  })

  it('a design linked but its rules never agreed is not-linked: an absent file holds no rules', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    const run = await gates({ root, target, design, withReview: true })
    expect(run.ok && run.gates.find((g) => g.gate === 'rules-verdict')?.status).toBe('not-linked')
    expect(ofGate(run, 'rules-verdict')).toEqual([])
  })

  it('rules agreed but rules.yaml deleted afterwards is still not-linked, and no verdicts are required (the ledger agreed, the file holds none)', async () => {
    const root = saved()
    const target = await targetOf(root)
    const design = saveTheDesign(root)
    writeRules(root)
    agreeRules(root)
    rmSync(join(root, 'krudo/designs/d_0123456789ab/rules.yaml'))
    const run = await gates({
      root,
      target,
      design,
      withReview: true,
      review: reviewAt(target.head, [kept('R1', 3), kept('R2', 4)])
    })
    expect(run.ok && run.gates.find((g) => g.gate === 'rules-verdict')?.status).toBe('not-linked')
    expect(ofGate(run, 'rules-verdict')).toEqual([])
  })
})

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
    expect(run.ok && run.contract).toEqual([{ interface: 'Save', status: 'new', where: '', detail: 'marked new' }])
    expect(ofGate(run, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        text: 'interface "Save" is marked new, and internal/domain/save.go is not at the head'
      })
    ])
  })

  it('C4: an interface marked new whose file is already at the head produces status new without querying a source', async () => {
    // `internal/domain/order.go` IS in the tree (the `designed()` helper commits it).
    const { root } = designed({ new: true }) // path defaults to 'internal/domain/order.go'
    const scripted = scriptedAsk()
    const run = await gates({ root, target: await targetOf(root), design: theDesign(root), ask: scripted.ask })
    // The source must NOT have been asked (no call to scripted.ask for this interface).
    expect(scripted.asked).toHaveLength(0)
    expect(run.ok && run.contract).toEqual([{ interface: 'Save', status: 'new', where: '', detail: 'marked new' }])
    expect(ofGate(run, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'finding',
        key: 'contract:Save:not-at-head',
        text: 'interface "Save" is marked new; its symbol is not yet expected at the head'
      })
    ])
  })

  it('C4: an interface whose name is not a valid identifier is unverified and does not query a source', async () => {
    const { root } = designed({ name: 'DELETE /cart/items' })
    const scripted = scriptedAsk()
    const run = await gates({ root, target: await targetOf(root), design: theDesign(root), ask: scripted.ask })
    expect(scripted.asked).toHaveLength(0)
    expect(run.ok && run.contract).toEqual([
      {
        interface: 'DELETE /cart/items',
        status: 'unverified',
        where: '',
        detail: 'name is not a valid symbol identifier'
      }
    ])
    expect(ofGate(run, 'contract')).toEqual([
      expect.objectContaining({
        kind: 'unverified',
        key: 'contract:DELETE /cart/items:not-an-identifier',
        text: 'interface "DELETE /cart/items" has a name that is not a valid symbol identifier; the source check was skipped'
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
      ['rules-verdict', 'not-linked'],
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
