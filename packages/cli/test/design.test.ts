import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { runRole, type ModelPort, type ModelRequest, type PlannerOutput } from '@krudo/agents'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Evidence, Row } from '../src/evidencefacts.js'
import { makeDesign, designVerbs, planRulesOf } from '../src/design.js'
import { AGENT_AGREE_NEXT } from '../src/agree.js'
import { briefOf } from '../src/prepared.js'
import { commands, main, verbs as registry } from '../src/index.js'
import { type AskFn } from '../src/designgates.js'
import {
  decisionsOf,
  designDir,
  designDir as dirOf,
  readDesign,
  readDesignRules,
  readGateRun,
  record,
  renderTasksMd,
  saveDesign,
  saveGateRun,
  saveDesignRules,
  tickTasks,
  type Design
} from '../src/designstore.js'
import { inboxVerb } from '../src/inbox.js'
import { recallSearchVerb, type RecallResult } from '../src/recall.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-design-'))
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

/** A git repository on `main` that is a krudo root: a Go module with the rules file, a domain that keeps them. */
const repo = (files: Record<string, string> = {}): string => {
  const root = scratch()
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Kay')
  git(root, 'config', 'user.email', 'kay@x')
  write(root, 'go.mod', 'module github.com/x/mod\n\ngo 1.25\n')
  write(root, 'krudo/architecture/rules.yaml', RULES)
  write(root, 'internal/storage/store.go', 'package storage\n\nvar X = 1\n')
  write(root, 'internal/app/app.go', 'package app\n\nvar X = 1\n')
  // The domain declares the ports the proposals name, so the interfaces gate
  // finds their symbols in process when it reads the tree.
  write(
    root,
    'internal/domain/order.go',
    'package domain\n\nimport "github.com/x/mod/internal/app"\n\ntype Save interface {\n\tSave(key string) error\n}\n\ntype Load interface {\n\tLoad(key string) error\n}\n\nvar _ = app.X\n'
  )
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=Kay', '-c', 'user.email=kay@x', 'commit', '-q', '-m', 'init')
  return root
}

const PROPOSAL: PlannerOutput = {
  summary: 'The domain gets a Save port.',
  interfaces: [
    {
      name: 'Save',
      signature: 'Save(key string): Promise<void>',
      path: 'internal/domain/order.go',
      new: false,
      callers: 1,
      rules: ['domain/internal/storage']
    }
  ],
  phases: [
    {
      name: 'Port',
      goal: 'The domain saves through a port.',
      tasks: [
        {
          id: 'T1',
          title: 'Declare the port',
          paths: [{ path: 'internal/domain/order.go', new: false }],
          estimated_minutes: 45
        },
        {
          id: 'T2',
          title: 'Write the test',
          paths: [{ path: 'internal/domain/port_test.go', new: true }],
          estimated_minutes: 45
        }
      ]
    },
    {
      name: 'Review & acceptance',
      goal: 'Verify the implementation is complete and clean.',
      acceptance: true,
      tasks: [
        {
          id: 'T3',
          title: 'Run krudo rule lint and the tests; fix all findings',
          paths: [{ path: 'internal/domain/port_test.go', new: true }],
          estimated_minutes: 60,
          tdd_checklist: ['Run: go test ./...', 'Verify: exit 0, no findings'],
          acceptance_criteria: ['rule lint finds no new violation', 'the tests pass'],
          drift_policy: 'Stop immediately if files outside the listed set are required.'
        }
      ]
    }
  ],
  decisions: [{ question: 'Save at once?', options: ['At once'], recommendation: 'At once' }]
}

const REVIEW = { onCourse: true, summary: 'The port is declared.', findings: [] }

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

/** A port with no model behind it: every question fails. */
const failing: ModelPort = { ask: () => Effect.fail(new Error('no model is configured')) }

type Answer = Partial<Evidence<Row>>

/** A scripted `ask`: by symbol for callers, and the same for implementations; the default says no source is configured. */
const scriptedAsk = (
  callers: Readonly<Record<string, Answer>> = {},
  implementations: Readonly<Record<string, Answer>> = {}
): AskFn & { readonly asked: ReadonlyArray<string> } => {
  const asked: string[] = []
  const none: Answer = {
    rows: [],
    found: false,
    target: undefined,
    unverified: [{ reason: 'no source is configured', verifiedBy: 'a source in designs.sources' }],
    disagreements: [],
    failed: [],
    coverage: [],
    sources: []
  }
  const ask: AskFn = async (options) => {
    asked.push(`${options.question} ${options.target}`)
    const table = options.question === 'callers' ? callers : implementations
    return (table[options.target] ?? none) as Awaited<ReturnType<AskFn>>
  }
  Object.defineProperty(ask, 'asked', { get: () => [...asked] })
  return ask as AskFn & { readonly asked: ReadonlyArray<string> }
}

const found = (
  rows: ReadonlyArray<{ path: string; line?: number; name: string }>,
  target = { path: 'internal/domain/order.go', line: 1 }
): Answer => ({
  rows: rows.map((row) => ({ ...row, source: 'agent-lsp' })),
  found: true,
  target,
  unverified: [],
  disagreements: [],
  failed: [],
  coverage: [],
  sources: [{ source: 'agent-lsp', query: 'callers Save', revision: 'none', digest: 'f'.repeat(64) }]
})

const one = { path: 'internal/app/app.go', line: 7, name: 'wire' }
const serving = () =>
  scriptedAsk({ Save: found([one]) }, { Save: found([one], { path: 'internal/domain/order.go', line: 9 }) })

const verbs = (answers: ReadonlyArray<unknown> = [PROPOSAL], ask = scriptedAsk()) =>
  makeDesign({ runRole, modelPort: port(answers), ask })

const idOf = (root: string): string => readdirSync(join(root, 'krudo', 'designs'))[0]!

// ---------------------------------------------------------------------------
// planRulesOf
// ---------------------------------------------------------------------------

describe('planRulesOf', () => {
  it('a file with no ## Plan Rules heading: the rules come back unchanged and there is no section', () => {
    const text = '# How we work\n\nKeep ports small.\n'
    expect(planRulesOf(text)).toEqual({ rules: text, planRules: undefined })
  })

  it('a heading on the first line: everything after it is the section', () => {
    expect(planRulesOf('## Plan Rules\n\nEvery task targets 30-150 minutes.\n')).toEqual({
      rules: '',
      planRules: '## Plan Rules\n\nEvery task targets 30-150 minutes.'
    })
  })

  it('a heading mid-file: the rules keep the text before and after the section', () => {
    const text =
      '# How we work\n\nKeep ports small.\n\n## Plan Rules\n\n30-150 minutes per task.\n\n## After\n\nThe tail.\n'
    expect(planRulesOf(text)).toEqual({
      rules: '# How we work\n\nKeep ports small.\n\n## After\n\nThe tail.',
      planRules: '## Plan Rules\n\n30-150 minutes per task.'
    })
  })

  it('a ### sub-heading inside the section stays in the section', () => {
    const text = '# How we work\n\n## Plan Rules\n\n### Sizing\n\n30-150 minutes per task.\n'
    expect(planRulesOf(text)).toEqual({
      rules: '# How we work',
      planRules: '## Plan Rules\n\n### Sizing\n\n30-150 minutes per task.'
    })
  })

  it('a later ## heading ends the section', () => {
    const text = '## Plan Rules\n\n30-150 minutes per task.\n## Tail\n\nThe tail.\n'
    expect(planRulesOf(text)).toEqual({
      rules: '## Tail\n\nThe tail.',
      planRules: '## Plan Rules\n\n30-150 minutes per task.'
    })
  })
})

// ---------------------------------------------------------------------------
// design open
// ---------------------------------------------------------------------------

describe('krudo feature plan', () => {
  it('proposes a design: the five files are written with the state proposed, and every gate clean exits 0', async () => {
    const root = repo()
    const model = port([PROPOSAL])
    const { open } = makeDesign({ runRole, modelPort: model, ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'Let the domain save an order'], root)
    expect(answer.exit).toBe(0)
    const id = answer.result.design
    expect(id).toMatch(/^d_[0-9a-f]{12}$/)
    expect(answer.result).toMatchObject({
      state: 'proposed',
      goal: 'Let the domain save an order',
      revision: expect.stringMatching(/^[0-9a-f]{40}$/),
      gates: [
        { gate: 'touched-paths', status: 'clean' },
        { gate: 'layers', status: 'clean' },
        { gate: 'blast-radius', status: 'clean' },
        { gate: 'interfaces', status: 'clean' }
      ],
      items: [],
      next: `krudo feature agree ${id} shape`,
      report: `krudo/designs/${id}/`
    })
    expect(answer.result.callers).toEqual([
      { interface: 'Save', path: 'internal/domain/order.go', source: 'agent-lsp', rows: [one] }
    ])
    expect([...readdirSync(designDir(root, id))].sort()).toEqual([
      'decisions.jsonl',
      'design.md',
      'findings.json',
      'interfaces.md',
      'tasks.md'
    ])
    expect(decisionsOf(root, id).map((d) => [d.decision, d.channel])).toEqual([['opened', 'terminal']])
    expect(readDesign(root, id)).toMatchObject({
      ok: true,
      design: { state: 'proposed', summary: 'The domain gets a Save port.', baseCommit: answer.result.revision }
    })
    expect(readGateRun(root, id)?.items).toEqual([])
    expect(answer.text).toContain(`design ${id} proposed`)
    expect(answer.text).toContain(`next: krudo feature agree ${id} shape`)
    expect(answer.diagnostics).toEqual([])
  })

  it('the gates read the symbols of the tree: an interface whose file names no such symbol is a finding', async () => {
    // The tree holds no Save: the real table runNumbered builds knows no symbol
    // where the interface names one, and the gate says so.
    const root = repo({
      'internal/domain/order.go': 'package domain\n\nimport "github.com/x/mod/internal/app"\n\nvar _ = app.X\n'
    })
    const { open } = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: scriptedAsk() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.items.map((item) => [item.kind, item.gate, item.text])).toEqual([
      ['finding', 'interfaces', 'interface "Save" names no symbol of internal/domain/order.go in process'],
      ['unverified', 'blast-radius', 'who calls interface "Save" could not be asked: no source is configured']
    ])
    expect(answer.result.gates.find((g) => g.gate === 'interfaces')?.status).toBe('finding')
  })

  it('the Planner is asked once, with the goal, the architecture, the lint and the brief; its skill when one is bound', async () => {
    const root = repo({
      'package.json': '{"name":"@x/mod","type":"module"}\n',
      'krudo.config.ts': "export default { runners: [], skills: { planner: 'how-to-design' } }\n",
      'krudo/skills/how-to-design/SKILL.md':
        '---\nname: how-to-design\ndescription: How to design here.\n---\nPrefer a port.\n',
      'krudo/briefs/b_111111111111.json': JSON.stringify({
        id: 'b_111111111111',
        package: '@x/mod',
        openedAt: '2026-12-22T08:00:00.000Z',
        state: 'frozen',
        text: 'Let the domain save an order',
        rounds: [],
        questions: [],
        requirements: [
          {
            n: 1,
            name: 'A shopper can save an order',
            kind: 'limit-reached',
            feature: 'Orders',
            placement: { feature: 'Orders', existing: false, reason: 'a new feature' },
            why: '',
            status: 'agreed',
            agreed: true
          }
        ],
        overlapping: [],
        proposals: [],
        changeRequests: [],
        applied: [],
        ruleOverrides: []
      })
    })
    const model = port([PROPOSAL])
    const { open } = makeDesign({ runRole, modelPort: model, ask: serving() })
    const answer = await open.run(
      ['--json', '--root', root, 'Let the domain save an order', '--for', 'b_111111111111'],
      root
    )
    expect(answer.exit).toBe(0)
    expect(readDesign(root, idOf(root))!.ok && readDesign(root, idOf(root))).toMatchObject({
      ok: true,
      design: { brief: 'b_111111111111' }
    })
    const prompt = model.prompts[0]!
    for (const word of [
      'Prefer a port.',
      'Let the domain save an order',
      'A shopper can save an order',
      '## The architecture',
      'Layer domain',
      'internal/storage',
      'krudo rule lint at',
      'No violation of the rules at the head.',
      'internal/domain/order.go'
    ]) {
      expect(prompt, word).toContain(word)
    }
    expect(model.prompts).toHaveLength(1)
  })

  it('a ## Plan Rules section of krudo/AGENTS.md reaches the prompt once, as its own file, and out of the project rules', async () => {
    const root = repo({
      'krudo/AGENTS.md':
        '# How we work\n\nKeep ports small.\n\n## Plan Rules\n\nEvery task targets 30-150 minutes.\nPLAN_RULES_MARKER_7\n\n## After the rules\n\nThe tail of the file.\n'
    })
    const model = port([PROPOSAL])
    const { open } = makeDesign({ runRole, modelPort: model, ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    const prompt = model.prompts[0]!
    // The section reaches the prompt exactly once: no second copy inside the project rules.
    expect(prompt.split('PLAN_RULES_MARKER_7')).toHaveLength(2)
    // It arrives as its own named context file among the given files.
    const files = prompt.slice(prompt.indexOf('<!-- DATA: files -->'), prompt.indexOf('<!-- /DATA: files -->'))
    expect(files).toContain('krudo/AGENTS.md ## Plan Rules')
    expect(files).toContain('PLAN_RULES_MARKER_7')
    // The rest of the file is still the project rules, minus the section.
    const rulesBlock = prompt.slice(prompt.indexOf('### Project rules'), prompt.indexOf('<!-- DATA: files -->'))
    expect(rulesBlock).not.toContain('PLAN_RULES_MARKER_7')
    expect(rulesBlock).not.toContain('## Plan Rules')
    expect(rulesBlock).toContain('Keep ports small.')
    expect(rulesBlock).toContain('The tail of the file.')
  })

  it('with no source the blast-radius gate is unverified, the exit is 1, and the design is still written', async () => {
    const root = repo()
    const { open } = verbs()
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.items.map((item) => [item.n, item.kind, item.gate, item.verifiedBy])).toEqual([
      [1, 'unverified', 'blast-radius', 'a source in designs.sources']
    ])
    expect(answer.result.state).toBe('proposed')
    expect(existsSync(join(dirOf(root, answer.result.design), 'design.md'))).toBe(true)
  })

  it('the Planner refused: exit 1, the reasons named, and nothing written', async () => {
    const root = repo()
    const bad: PlannerOutput = {
      ...PROPOSAL,
      phases: [{ name: 'Port', goal: 'g', tasks: [{ id: 'T1', title: 'Nothing', paths: [] }] }]
    }
    const { open } = verbs([bad, bad, bad])
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('the Planner refused (3 attempts)')
    expect(answer.diagnostics.join('\n')).toContain('Task "T1" lists no path')
    expect(answer.result.design).toBe('')
    expect(existsSync(join(root, 'krudo', 'designs'))).toBe(false)
  })

  it('no model configured: exit 1, the reason named, and nothing written', async () => {
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('no model is configured')
    expect(existsSync(join(root, 'krudo', 'designs'))).toBe(false)
  })

  it('usage, each exit 2 and nothing written: no goal, two goals, a brief that is not there, no rules file', async () => {
    const root = repo()
    const { open } = verbs()
    expect((await open.run(['--json', '--root', root], root)).exit).toBe(2)
    expect((await open.run(['--json', '--root', root, 'a', 'b'], root)).exit).toBe(2)
    const brief = await open.run(['--json', '--root', root, 'Keep the domain clean', '--for', 'b_000000000000'], root)
    expect(brief.exit).toBe(2)
    expect(brief.diagnostics.join('\n')).toContain('b_000000000000')
    rmSync(join(root, 'krudo/architecture/rules.yaml'))
    const rules = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(rules.exit).toBe(2)
    expect(rules.diagnostics.join('\n')).toContain('krudo/architecture/rules.yaml')
    expect(existsSync(join(root, 'krudo', 'designs'))).toBe(false)
  })

  it('prints nothing itself (P4), and writes only under krudo/designs/<id>/', async () => {
    const root = repo()
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { open } = verbs()
    await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    expect(git(root, 'status', '--short', '--untracked-files=normal')).toBe('?? krudo/designs/')
  })
})

// ---------------------------------------------------------------------------
// Workspace failures are not read as nothing there (#59)
// ---------------------------------------------------------------------------

describe('a workspace that cannot be listed ends the verb; a root that is no workspace reads as nothing there', () => {
  /** A krudo root whose workspace holds one package directory that cannot be listed. */
  const lockedWorkspace = (): string => {
    const root = repo()
    write(root, 'pnpm-workspace.yaml', "packages:\n  - 'pkgs/*'\n")
    const locked = join(root, 'pkgs', 'locked')
    mkdirSync(locked, { recursive: true })
    chmodSync(locked, 0o000)
    return root
  }

  const unlock = (root: string): void => chmodSync(join(root, 'pkgs', 'locked'), 0o700)

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'design open ends with the listing failure, and the model is never asked',
    async () => {
      const root = lockedWorkspace()
      try {
        const { open } = makeDesign({ runRole, modelPort: failing, ask: scriptedAsk() })
        await expect(open.run(['--json', '--root', root, 'Keep the domain clean'], root)).rejects.toThrow(
          /EACCES|permission denied/
        )
      } finally {
        unlock(root)
      }
    }
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'the brief search ends with the listing failure instead of reading no brief',
    async () => {
      const root = lockedWorkspace()
      try {
        await expect(briefOf(root, 'b_000000000000')).rejects.toThrow(/EACCES|permission denied/)
      } finally {
        unlock(root)
      }
    }
  )

  it('a root that is no workspace reads as nothing there, and the verb goes on', async () => {
    // A plain folder: no package.json above it, no workspace file, no git.
    const nowhere = scratch()
    write(nowhere, 'krudo/architecture/rules.yaml', RULES)
    expect(await briefOf(nowhere, 'b_000000000000')).toMatchObject({
      ok: false,
      message: 'no brief b_000000000000 under the krudo root'
    })
    // Design open goes past the recall step to its model: the refusal is the
    // model's, not the workspace's.
    const { open } = makeDesign({ runRole, modelPort: failing, ask: scriptedAsk() })
    const answer = await open.run(['--json', '--root', nowhere, 'Keep the domain clean'], nowhere)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('no model is configured')
  })
})

// ---------------------------------------------------------------------------
// design lint and design list
// ---------------------------------------------------------------------------

describe('krudo feature lint and krudo feature list', () => {
  const opened = async (): Promise<{ root: string; id: string }> => {
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    return { root, id: answer.result.design }
  }

  it('design lint re-runs the gates at HEAD and writes nothing; a new violation is found; an unknown id is usage', async () => {
    const { root, id } = await opened()
    const { lint } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const clean = await lint.run(['--json', '--root', root, id], root)
    expect(clean.exit).toBe(0)
    expect(clean.result).toMatchObject({ design: id, items: [], report: '' })
    write(
      root,
      'internal/domain/order.go',
      'package domain\n\nimport "github.com/x/mod/internal/storage"\n\ntype Save interface {\n\tSave(key string) error\n}\n\nvar _ = storage.X\n'
    )
    const dirty = await lint.run(['--root', root, id], root)
    expect(dirty.exit).toBe(1)
    expect(dirty.text).toContain('internal/domain/order.go:3 imports internal/storage')
    const unknown = await lint.run(['--json', '--root', root, 'd_000000000000'], root)
    expect(unknown.exit).toBe(2)
    expect(unknown.diagnostics.join('\n')).toContain('no design d_000000000000')
  })

  it('design list names each design newest first with its state and next step, and an invalid folder with its reason', async () => {
    const { root, id } = await opened()
    mkdirSync(join(root, 'krudo', 'designs', 'd_ffffffffffff'), { recursive: true })
    const { list } = verbs()
    const answer = await list.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.designs.map((d) => [d.id, d.state, d.next])).toEqual([
      [id, 'proposed', `krudo feature agree ${id} shape`]
    ])
    expect(answer.result.invalid).toEqual([
      { path: 'krudo/designs/d_ffffffffffff', reason: 'krudo/designs/d_ffffffffffff/design.md is not there' }
    ])
    expect(answer.result.report).toBe('')
    expect(answer.text).toContain(`d_${id.slice(2)}  proposed`)
  })

  it('design list says how many tasks are done, next to the goal (D1)', async () => {
    const { root, id } = await opened()
    const { list } = verbs()
    // The proposal of the fixture has three tasks, all open.
    const before = await list.run(['--root', root], root)
    expect(before.text).toContain('(tasks 0/3)')
    expect(tickTasks(root, id, ['T1'])).toEqual({ ok: true, ticked: ['T1'] })
    const after = await list.run(['--root', root], root)
    expect(after.text).toContain('(tasks 1/3)')
  })
})

// ---------------------------------------------------------------------------
// design agree
// ---------------------------------------------------------------------------

describe('krudo feature agree', () => {
  const opened = async (): Promise<{ root: string; id: string }> => {
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: scriptedAsk() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    return { root, id: answer.result.design }
  }
  const agreeing = () => makeDesign({ runRole, modelPort: failing, ask: scriptedAsk() })

  /** A design the designstore reads as it is written: no interfaces, so the code gates fire nothing. */
  const seeded = (phases: Design['phases']): Design => ({
    id: 'd_0123456789ab',
    goal: 'Keep the domain clean',
    openedAt: '2027-01-01T00:00:00.000Z',
    baseCommit: 'abc123',
    source: 'planner',
    state: 'proposed',
    summary: 'The domain stays clean.',
    decisions: [],
    interfaces: [],
    phases
  })
  const seededRoot = (phases: Design['phases']): { root: string; id: string } => {
    const root = repo()
    const design = seeded(phases)
    saveDesign(root, design)
    record(root, design.id, {
      at: design.openedAt,
      actor: 'Kay',
      channel: 'terminal',
      decision: 'opened',
      targets: [design.goal]
    })
    return { root, id: design.id }
  }

  it('refused while an item is open, and the refusal is recorded; no model is called', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const answer = await agree.run(['--json', '--root', root, id, 'shape'], root)
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({ design: id, part: 'shape', agreed: false, state: 'proposed' })
    expect(answer.result.items.map((item) => item.kind)).toEqual(['unverified'])
    expect(decisionsOf(root, id).map((d) => [d.decision, d.channel, d.actor])).toEqual([
      ['opened', 'terminal', 'Kay'],
      ['agree refused', 'terminal', 'Kay']
    ])
    expect(readDesign(root, id)).toMatchObject({ ok: true, design: { state: 'proposed' } })
  })

  it('--pass <n> --reason passes the item; shape then tasks makes the design agreed; a later run still sees the pass', async () => {
    const { root, id } = await opened()
    const { agree, lint } = agreeing()
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(shape.exit).toBe(0)
    expect(shape.result).toMatchObject({
      agreed: true,
      state: 'shape-agreed',
      passed: [{ n: 1, reason: 'No source on this machine' }]
    })
    expect(shape.result.items[0]!.passed).toMatchObject({ reason: 'No source on this machine', by: 'Kay' })
    expect(shape.result.next).toBe(`krudo feature agree ${id} tasks`)
    expect(shape.result.report).toBe(`krudo/designs/${id}/decisions.jsonl`)
    const later = await lint.run(['--json', '--root', root, id], root)
    expect(later.exit).toBe(0)
    expect(later.result.items[0]!.passed?.reason).toBe('No source on this machine')
    const tasks = await agree.run(['--json', '--root', root, id, 'tasks'], root)
    expect(tasks.exit).toBe(0)
    expect(tasks.result).toMatchObject({ agreed: true, state: 'agreed', part: 'tasks' })
    expect(tasks.result.next).toBe(`krudo feature review ${id}`)
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual([
      'opened',
      'passed over',
      'shape agreed',
      'tasks agreed'
    ])
    const pass = decisionsOf(root, id)[1]!
    expect(pass).toMatchObject({ reason: 'No source on this machine', targets: ['blast-radius:Save:unverified'] })
  })

  it('a vacuous pass-over reason is refused as usage, and nothing is recorded', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const said = await agree.run(['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'ok'], root)
    expect(said.exit).toBe(2)
    expect(said.diagnostics.join('\n')).toContain('"ok" says nothing')
    expect(decisionsOf(root, id).filter((d) => d.decision === 'passed over')).toEqual([])
    // A three-word reason is a sentence: the batch goes through, and the batch is all or nothing.
    const sentence = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source here'],
      root
    )
    expect(sentence.exit, JSON.stringify(sentence.diagnostics)).toBe(0)
    expect(sentence.result.passed).toEqual([{ n: 1, reason: 'No source here' }])
    expect(decisionsOf(root, id).filter((d) => d.decision === 'passed over')).toHaveLength(1)
  })

  it('--pass with multiple items in one call: comma-separated, repeated flags, and range syntax', async () => {
    // A proposal with two interfaces → two blast-radius unverified items when no source is configured.
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: scriptedAsk() })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design
    expect(opened.result.items).toHaveLength(2)

    const { agree } = agreeing()

    // Comma-separated: pass both items at once.
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1,2', '--reason', 'No source here'],
      root
    )
    expect(shape.exit).toBe(0)
    expect(shape.result.passed).toHaveLength(2)
    expect(shape.result.passed![0]).toMatchObject({ n: 1 })
    expect(shape.result.passed![1]).toMatchObject({ n: 2 })
    expect(shape.result.items.every((item) => item.passed !== undefined)).toBe(true)
    expect(decisionsOf(root, id).filter((d) => d.decision === 'passed over')).toHaveLength(2)
  })

  it('--pass with repeated flags passes all named items in one call', async () => {
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: scriptedAsk() })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design

    const { agree } = agreeing()
    // Repeated flags: --pass 1 --pass 2.
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--pass', '2', '--reason', 'No source at all'],
      root
    )
    expect(shape.exit).toBe(0)
    expect(shape.result.passed).toHaveLength(2)
  })

  it('--pass naming an item already passed over passes only the new items; the first reason stands', async () => {
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: scriptedAsk() })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design

    const { agree } = agreeing()
    // Two items are open; passing one leaves the other open, so the design is not agreed yet.
    const first = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'First real reason'],
      root
    )
    expect(first.exit).toBe(1)
    expect(first.result.passed).toEqual([{ n: 1, reason: 'First real reason' }])
    // A second call names 1 again plus 2: 1 is already satisfied, so only 2 is passed now.
    const second = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1,2', '--reason', 'Second real reason'],
      root
    )
    expect(second.exit, JSON.stringify(second.diagnostics)).toBe(0)
    expect(second.result.passed).toEqual([{ n: 2, reason: 'Second real reason' }])
    expect(second.result.items[0]!.passed?.reason).toBe('First real reason')
    expect(second.result.items[1]!.passed?.reason).toBe('Second real reason')
    expect(decisionsOf(root, id).filter((d) => d.decision === 'passed over')).toHaveLength(2)
  })

  it('--pass 1 --reason a --pass 2 --reason b: each item its own reason, and the gates run once', async () => {
    // A proposal with two interfaces → two blast-radius unverified items when no source is configured.
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    // A fresh twin learns what one gate run asks the sources, so the batch call's
    // assertion needs no hardcoded count.
    const twinRoot = repo()
    const twinAsk = scriptedAsk()
    const twin = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: twinAsk })
    const twinOpened = await twin.open.run(['--json', '--root', twinRoot, 'Keep the domain clean'], twinRoot)
    const beforeLint = twinAsk.asked.length
    await twin.lint.run(['--json', '--root', twinRoot, twinOpened.result.design], twinRoot)
    const oneRun = twinAsk.asked.length - beforeLint
    expect(oneRun).toBeGreaterThan(0)

    const root = repo()
    const ask = scriptedAsk()
    const { open, agree } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design
    expect(opened.result.items).toHaveLength(2)
    const before = ask.asked.length

    const shape = await agree.run(
      [
        '--json',
        '--root',
        root,
        id,
        'shape',
        '--pass',
        '1',
        '--reason',
        'No source here',
        '--pass',
        '2',
        '--reason',
        'Never had a source'
      ],
      root
    )
    expect(shape.exit, JSON.stringify(shape.diagnostics)).toBe(0)
    expect(shape.result.passed).toEqual([
      { n: 1, reason: 'No source here' },
      { n: 2, reason: 'Never had a source' }
    ])
    expect(shape.result.items[0]!.passed?.reason).toBe('No source here')
    expect(shape.result.items[1]!.passed?.reason).toBe('Never had a source')
    const passedLines = decisionsOf(root, id).filter((d) => d.decision === 'passed over')
    expect(passedLines.map((d) => d.reason)).toEqual(['No source here', 'Never had a source'])
    // Two items in one call, but the sources are asked for one gate run only.
    expect(ask.asked.length - before).toBe(oneRun)
    expect(shape.text).toContain('No source here')
    expect(shape.text).toContain('Never had a source')
  })

  it('--reason-file gives one line per item, in order', async () => {
    // A proposal with two interfaces → two blast-radius unverified items when no source is configured.
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: scriptedAsk() })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design
    expect(opened.result.items).toHaveLength(2)

    const reasonsPath = join(root, 'reasons.txt')
    writeFileSync(reasonsPath, 'No source here\nNo source there\n')

    const { agree } = agreeing()
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1,2', '--reason-file', reasonsPath],
      root
    )
    expect(shape.exit, JSON.stringify(shape.diagnostics)).toBe(0)
    expect(shape.result.passed).toEqual([
      { n: 1, reason: 'No source here' },
      { n: 2, reason: 'No source there' }
    ])
    expect(
      decisionsOf(root, id)
        .filter((d) => d.decision === 'passed over')
        .map((d) => d.reason)
    ).toEqual(['No source here', 'No source there'])
  })

  it('a reason count that matches no rule is a usage error naming the three forms', async () => {
    // A proposal with two interfaces → two blast-radius unverified items when no source is configured.
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: scriptedAsk() })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design

    const { agree } = agreeing()
    const shape = await agree.run(
      [
        '--json',
        '--root',
        root,
        id,
        'shape',
        '--pass',
        '1',
        '--pass',
        '2',
        '--reason',
        'a',
        '--reason',
        'b',
        '--reason',
        'c'
      ],
      root
    )
    expect(shape.exit).toBe(2)
    const said = shape.diagnostics.join('\n')
    expect(said).toContain('one --reason for all')
    expect(said).toContain('one --reason per --pass')
    expect(said).toContain('--reason-file with one line per item')
  })

  it('--reason and --reason-file together refuse to run', async () => {
    // A proposal with two interfaces → two blast-radius unverified items when no source is configured.
    const twoInterfaces: PlannerOutput = {
      ...PROPOSAL,
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        },
        {
          name: 'Load',
          signature: 'Load(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          callers: 1,
          rules: []
        }
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([twoInterfaces]), ask: scriptedAsk() })
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design

    const reasonsPath = join(root, 'reasons.txt')
    writeFileSync(reasonsPath, 'One\n')

    const { agree } = agreeing()
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'a', '--reason-file', reasonsPath],
      root
    )
    expect(shape.exit).toBe(2)
    expect(shape.diagnostics.join('\n')).toContain('give the reasons with --reason or --reason-file, not both')
  })

  it('--pass <n> --reason passes the item; shape then tasks makes the design agreed; a later run still sees the pass', async () => {
    const { root, id } = await opened()
    const { agree, lint } = agreeing()
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(shape.exit).toBe(0)
    expect(shape.result).toMatchObject({ agreed: true, state: 'shape-agreed' })
    expect(shape.result.passed).toEqual([{ n: 1, reason: 'No source on this machine' }])
    expect(shape.result.items[0]!.passed).toMatchObject({ reason: 'No source on this machine', by: 'Kay' })
    expect(shape.result.next).toBe(`krudo feature agree ${id} tasks`)
    expect(shape.result.report).toBe(`krudo/designs/${id}/decisions.jsonl`)
    const later = await lint.run(['--json', '--root', root, id], root)
    expect(later.exit).toBe(0)
    expect(later.result.items[0]!.passed?.reason).toBe('No source on this machine')
    const tasks = await agree.run(['--json', '--root', root, id, 'tasks'], root)
    expect(tasks.exit).toBe(0)
    expect(tasks.result).toMatchObject({ agreed: true, state: 'agreed', part: 'tasks' })
    expect(tasks.result.next).toBe(`krudo feature review ${id}`)
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual([
      'opened',
      'passed over',
      'shape agreed',
      'tasks agreed'
    ])
    const pass = decisionsOf(root, id)[1]!
    expect(pass).toMatchObject({ reason: 'No source on this machine', targets: ['blast-radius:Save:unverified'] })
  })

  it('an agent asking about a design that is not there gets the usage error, not a refusal: the record is checked before the gate (R9)', async () => {
    const root = repo()
    const { agree } = agreeing()
    const agent = await agree.run(['--json', '--root', root, 'd_0123456789ab', 'shape'], root, { channel: 'agent' })
    expect(agent.exit).toBe(2)
    expect(agent.diagnostics.join('\n')).toContain('no design d_0123456789ab')
    expect(agent.result).not.toMatchObject({ blocked: true })
  })

  it('an agent is not refused before the design can be agreed at all: a missing rules file is a usage error too, and nothing is written', async () => {
    const { root, id } = await opened()
    rmSync(join(root, 'krudo/architecture/rules.yaml'))
    const { agree } = agreeing()
    const agent = await agree.run(['--json', '--root', root, id, 'shape'], root, { channel: 'agent' })
    expect(agent.exit).toBe(2)
    expect(agent.diagnostics.join('\n')).toContain('no rules file')
    expect(agent.result).not.toMatchObject({ blocked: true })
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
  })

  it('a design opened through an agent channel records how it was opened', async () => {
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root, { channel: 'agent' })
    expect(decisionsOf(root, answer.result.design).map((d) => [d.decision, d.channel])).toEqual([['opened', 'agent']])
  })

  it('through an agent channel the agree is blocked (R9); the word of the user records as elicitation', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const agent = await agree.run(['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'r'], root, {
      channel: 'agent'
    })
    expect(agent.exit).toBe(1)
    expect(agent.result).toMatchObject({ blocked: true })
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
    const answer = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source on this machine'],
      root,
      {
        channel: 'agent',
        agreedBy: 'elicitation'
      }
    )
    expect(answer.exit).toBe(0)
    expect(decisionsOf(root, id).map((d) => [d.decision, d.channel])).toEqual([
      ['opened', 'terminal'],
      ['passed over', 'elicitation'],
      ['shape agreed', 'elicitation']
    ])
  })

  it('--agent disqualifies the caller under R9 from a clean context, and nothing is recorded; without it the same call is only the usual refusal', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const agent = await agree.run(['--json', '--root', root, id, 'shape', '--agent'], root)
    expect(agent.exit).toBe(1)
    expect(agent.result).toMatchObject({ blocked: true, next: AGENT_AGREE_NEXT })
    expect(agent.result.next).toContain('--agent')
    expect(agent.diagnostics.join('\n')).toContain('--agent')
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
    // The same target without --agent from the same clean context is not blocked: it is refused by the gates.
    const user = await agree.run(['--json', '--root', root, id, 'shape'], root)
    expect(user.exit).toBe(1)
    expect(user.result).toMatchObject({ agreed: false, part: 'shape', state: 'proposed' })
    expect(user.result.blocked).toBeUndefined()
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'agree refused'])
  })

  it('a part that is already agreed is answered before the gates run: no gate run is written, and the next step is named', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const first = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(first.exit).toBe(0)
    const findings = join(root, 'krudo', 'designs', id, 'findings.json')
    const before = readFileSync(findings, 'utf8')

    const again = await agree.run(['--json', '--root', root, id, 'shape'], root)
    expect(again.exit).toBe(2)
    expect(again.diagnostics.join('\n')).toContain('already agreed')
    // The answer is a read: the next step of the design as it stands, and the gate run untouched.
    expect(again.diagnostics.join('\n')).toContain(`krudo feature agree ${id} tasks`)
    expect(readFileSync(findings, 'utf8')).toBe(before)
  })

  it('usage, each exit 2: a pass with no reason, a pass naming nothing, an unknown part, an unknown id, a part agreed twice', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const noReason = await agree.run(['--json', '--root', root, id, 'shape', '--pass', '1'], root)
    expect(noReason.exit).toBe(2)
    expect(noReason.diagnostics.join('\n')).toContain('--reason')
    const nothing = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '7', '--reason', 'No source on this machine'],
      root
    )
    expect(nothing.exit).toBe(2)
    expect(nothing.diagnostics.join('\n')).toContain('there is no item 7')
    expect((await agree.run(['--json', '--root', root, id, 'all'], root)).exit).toBe(2)
    expect((await agree.run(['--json', '--root', root, 'd_000000000000', 'shape'], root)).exit).toBe(2)
    const first = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(first.exit).toBe(0)
    const again = await agree.run(['--json', '--root', root, id, 'shape'], root)
    expect(again.exit).toBe(2)
    expect(again.diagnostics.join('\\n')).toContain('already agreed')
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'passed over', 'shape agreed'])
  })

  // -------------------------------------------------------------------------
  // the rules part: the user agrees what the Planner drafted
  // -------------------------------------------------------------------------

  const DRAFTED: PlannerOutput = {
    ...PROPOSAL,
    rules: [
      { id: 'R1', text: 'The cart total is rounded half-up.' },
      { id: 'R2', text: 'A removed item stays in the session for one retry.' }
    ]
  }

  it('agreeing rules with rules.yaml present records rules agreed, keeps the state, and answers agreed', async () => {
    const { root, id } = await opened()
    saveDesignRules(root, id, DRAFTED.rules!)
    const { agree } = agreeing()
    const answer = await agree.run(
      ['--json', '--root', root, id, 'rules', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(answer.exit, JSON.stringify(answer.diagnostics)).toBe(0)
    expect(answer.result).toMatchObject({ design: id, part: 'rules', agreed: true, state: 'proposed' })
    expect(answer.result.next).toBe(`krudo feature agree ${id} shape`)
    expect(decisionsOf(root, id).map((d) => [d.decision, d.targets])).toEqual([
      ['opened', ['Keep the domain clean']],
      ['passed over', ['blast-radius:Save:unverified']],
      ['rules agreed', ['rules']]
    ])
    expect(readDesign(root, id)).toMatchObject({ ok: true, design: { state: 'proposed' } })
  })

  it('agreeing rules twice is refused with the already-agreed message', async () => {
    const { root, id } = await opened()
    saveDesignRules(root, id, DRAFTED.rules!)
    const { agree } = agreeing()
    const first = await agree.run(
      ['--json', '--root', root, id, 'rules', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(first.exit).toBe(0)
    const second = await agree.run(['--json', '--root', root, id, 'rules'], root)
    expect(second.exit).toBe(2)
    expect(second.diagnostics.join('\n')).toContain(`the rules of design ${id} is already agreed`)
    expect(decisionsOf(root, id).filter((d) => d.decision === 'rules agreed')).toHaveLength(1)
  })

  it('agreeing rules with no rules.yaml answers the clean usage error, and nothing is written', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const answer = await agree.run(['--json', '--root', root, id, 'rules'], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain(
      `design ${id} has no rules.yaml: nothing to agree (the Planner drafts it in krudo feature plan, or write krudo/designs/${id}/rules.yaml)`
    )
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
    expect(existsSync(join(root, 'krudo', 'designs', id, 'rules.yaml'))).toBe(false)
  })

  it('agreeing rules with an empty rules list records rules agreed', async () => {
    const { root, id } = await opened()
    saveDesignRules(root, id, [])
    const { agree } = agreeing()
    const answer = await agree.run(
      ['--json', '--root', root, id, 'rules', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    expect(answer.exit, JSON.stringify(answer.diagnostics)).toBe(0)
    expect(answer.result).toMatchObject({ agreed: true, part: 'rules', state: 'proposed' })
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'passed over', 'rules agreed'])
  })

  it('through an agent channel the rules agree is blocked like every part (R9)', async () => {
    const { root, id } = await opened()
    saveDesignRules(root, id, DRAFTED.rules!)
    const { agree } = agreeing()
    const agent = await agree.run(['--json', '--root', root, id, 'rules', '--pass', '1', '--reason', 'r'], root, {
      channel: 'agent'
    })
    expect(agent.exit).toBe(1)
    expect(agent.result).toMatchObject({ blocked: true })
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
  })

  it('the plan verb writes the rules the scripted planner drafted; a plan without rules writes none', async () => {
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([DRAFTED]), ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    expect(answer.exit).toBe(0)
    expect(readDesignRules(root, answer.result.design)).toEqual({ ok: true, rules: DRAFTED.rules })
    const bareRoot = repo()
    const bare = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: serving() })
    const without = await bare.open.run(['--json', '--root', bareRoot, 'Keep the domain clean'], bareRoot)
    expect(without.exit).toBe(0)
    expect(existsSync(join(bareRoot, 'krudo', 'designs', without.result.design, 'rules.yaml'))).toBe(false)
  })

  it('agree tasks on an old-shape design: no sizing item anywhere, and the agreement goes through', async () => {
    const { root, id } = seededRoot([
      {
        name: 'Port',
        goal: 'The domain saves through a port.',
        tasks: [
          { id: 'T1', title: 'Declare the port', paths: [{ path: 'internal/domain/order.go', new: false }] },
          { id: 'T2', title: 'Write the test', paths: [{ path: 'internal/domain/port_test.go', new: true }] }
        ]
      }
    ])
    const { agree } = agreeing()
    const shape = await agree.run(['--json', '--root', root, id, 'shape'], root)
    expect(shape.exit).toBe(0)
    expect(shape.result.items.map((item) => item.gate)).not.toContain('plan-sizing')
    const tasks = await agree.run(['--json', '--root', root, id, 'tasks'], root)
    expect(tasks.exit, tasks.diagnostics.join('\n')).toBe(0)
    expect(tasks.result).toMatchObject({ agreed: true, part: 'tasks' })
    expect(tasks.result.items.map((item) => item.gate)).not.toContain('plan-sizing')
  })

  it('agree shape on a new-shape design: the sizing question is not asked yet', async () => {
    const { root, id } = await opened()
    const { agree } = agreeing()
    const answer = await agree.run(['--json', '--root', root, id, 'shape'], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.items.map((item) => item.gate)).toEqual(['blast-radius'])
  })

  it('agree tasks names the task with no estimated_minutes, and a pass-over agrees it', async () => {
    const missing: PlannerOutput = {
      ...PROPOSAL,
      phases: [
        {
          name: 'Port',
          goal: 'The domain saves through a port.',
          tasks: [{ id: 'T1', title: 'Declare the port', paths: [{ path: 'internal/domain/order.go', new: false }] }]
        },
        PROPOSAL.phases[1]!
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([missing]), ask: scriptedAsk() })
    const openedDesign = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = openedDesign.result.design
    const { agree } = agreeing()
    // The shape's unverified source check goes first, so only the sizing question is left for the tasks.
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source here'],
      root
    )
    expect(shape.exit).toBe(0)
    const refused = await agree.run(['--json', '--root', root, id, 'tasks'], root)
    expect(refused.exit).toBe(1)
    expect(refused.result).toMatchObject({ part: 'tasks', agreed: false })
    const sizing = refused.result.items.find((item) => item.gate === 'plan-sizing')
    expect(sizing).toMatchObject({ kind: 'finding', severity: 'warning', key: 'plan-sizing:T1:missing' })
    expect(sizing?.text).toBe('Task "T1" carries no estimated_minutes (target 30-150).')
    const agreed = await agree.run(
      ['--json', '--root', root, id, 'tasks', '--pass', '1', '--reason', 'Small task: one file, one afternoon'],
      root
    )
    expect(agreed.exit, agreed.diagnostics.join('\n')).toBe(0)
    expect(agreed.result).toMatchObject({ agreed: true, part: 'tasks' })
  })

  it('agree tasks names the task estimated outside 30-150, and a pass-over agrees it', async () => {
    const oversized: PlannerOutput = {
      ...PROPOSAL,
      phases: [
        {
          name: 'Port',
          goal: 'The domain saves through a port.',
          tasks: [
            {
              id: 'T1',
              title: 'Declare the port',
              paths: [{ path: 'internal/domain/order.go', new: false }],
              estimated_minutes: 200
            }
          ]
        },
        PROPOSAL.phases[1]!
      ]
    }
    const root = repo()
    const { open } = makeDesign({ runRole, modelPort: port([oversized]), ask: scriptedAsk() })
    const openedDesign = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = openedDesign.result.design
    const { agree } = agreeing()
    const shape = await agree.run(
      ['--json', '--root', root, id, 'shape', '--pass', '1', '--reason', 'No source here'],
      root
    )
    expect(shape.exit).toBe(0)
    const refused = await agree.run(['--json', '--root', root, id, 'tasks'], root)
    expect(refused.exit).toBe(1)
    const sizing = refused.result.items.find((item) => item.gate === 'plan-sizing')
    expect(sizing).toMatchObject({ kind: 'finding', severity: 'warning', key: 'plan-sizing:T1:outside' })
    expect(sizing?.text).toContain('200')
    expect(sizing?.text).toContain('30-150')
    const agreed = await agree.run(
      ['--json', '--root', root, id, 'tasks', '--pass', '1', '--reason', 'big on purpose'],
      root
    )
    expect(agreed.exit, agreed.diagnostics.join('\n')).toBe(0)
    expect(agreed.result).toMatchObject({ agreed: true, part: 'tasks' })
  })

  it('a sizing pass-over recorded by key stays passed: the next agree tasks run passes with no new --pass', async () => {
    const { root, id } = seededRoot([
      {
        name: 'Port',
        goal: 'The domain saves through a port.',
        tasks: [
          {
            id: 'T1',
            title: 'Declare the port',
            paths: [{ path: 'internal/domain/order.go', new: false }],
            instructions: 'Keep it small.'
          }
        ]
      }
    ])
    // An earlier agree tasks run passed the sizing item over and was refused for
    // another reason; the pass-over by key is what its findings.json remembers.
    saveGateRun(root, id, {
      at: '2027-01-01T00:00:00.000Z',
      revision: 'none',
      gates: [
        { gate: 'touched-paths', status: 'clean' },
        { gate: 'layers', status: 'clean' },
        { gate: 'blast-radius', status: 'clean' },
        { gate: 'interfaces', status: 'clean' }
      ],
      items: [],
      callers: [],
      coverage: [],
      sources: [],
      passedOver: [{ key: 'plan-sizing:T1:missing', reason: 'small task', at: '2027-01-01T00:00:00.000Z', by: 'Kay' }]
    })
    const { agree } = agreeing()
    const answer = await agree.run(['--json', '--root', root, id, 'tasks'], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(answer.result).toMatchObject({ agreed: true, part: 'tasks' })
    const sizing = answer.result.items.find((item) => item.gate === 'plan-sizing')
    expect(sizing?.n).toBe(1)
    expect(sizing?.passed).toMatchObject({ reason: 'small task', by: 'Kay' })
  })
})

// ---------------------------------------------------------------------------
// design review
// ---------------------------------------------------------------------------

describe('krudo feature review', () => {
  it('needs the shape agreed first', async () => {
    const root = repo()
    const { open, review } = verbs()
    const opened = await open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const answer = await review.run(['--json', '--root', root, opened.result.design], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain(`krudo feature agree ${opened.result.design} shape`)
  })

  it('a scripted review writes its summary and findings to findings.json, and asks the sources whether each interface is implemented', async () => {
    const root = repo()
    const ask = serving()
    const model = port([
      PROPOSAL,
      {
        ...REVIEW,
        onCourse: false,
        findings: [
          { path: 'internal/domain/order.go', line: 3, severity: 'warning', text: 'The port is not used yet.' }
        ]
      }
    ])
    const made = makeDesign({ runRole, modelPort: model, ask })
    const opened = await made.open.run(['--json', '--root', root, 'Keep the domain clean'], root)
    const id = opened.result.design
    expect((await made.agree.run(['--json', '--root', root, id, 'shape'], root)).exit).toBe(0)
    expect((await made.agree.run(['--json', '--root', root, id, 'tasks'], root)).exit).toBe(0)
    const answer = await made.review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.result).toMatchObject({
      design: id,
      onCourse: false,
      summary: 'The port is declared.',
      findings: [{ path: 'internal/domain/order.go', line: 3, severity: 'warning', text: 'The port is not used yet.' }],
      // Implemented as the change's contract gate reads it (decision 85): the symbol located in the file the design names.
      implementations: [{ interface: 'Save', status: 'implemented', where: 'internal/domain/order.go:9' }],
      unverified: [],
      report: `krudo/designs/${id}/findings.json`
    })
    // The gates ran at open and at each agreement; the review asks once more, then asks whether the interface is implemented.
    expect(ask.asked.slice(-2)).toEqual(['callers Save', 'implementations Save'])
    expect(readGateRun(root, id)?.review).toMatchObject({ onCourse: false, summary: 'The port is declared.' })
    expect(model.prompts[1]).toContain('## The design as agreed')
    expect(model.prompts[1]).toContain('- T1 Declare the port')
  })

  it('"implemented" is read as the change gate reads it (decision 85): located in the file the design names, with or without implementing types; elsewhere and unknown are said so, and are not unverified', async () => {
    const root = repo()
    const review = (): ModelPort => port([PROPOSAL, REVIEW])
    const agreed = async (made: ReturnType<typeof makeDesign>): Promise<string> => {
      const id = (await made.open.run(['--json', '--root', root, 'Keep the domain clean'], root)).result.design
      const shape = await made.agree.run(['--json', '--root', root, id, 'shape'], root)
      expect(shape.exit, shape.diagnostics.join('\n')).toBe(0)
      await made.agree.run(['--json', '--root', root, id, 'tasks'], root)
      return id
    }
    // A source that locates Save in its file and returns no implementing type: a function has none, and it is implemented all the same.
    const locatedOnly: AskFn = scriptedAsk(
      { Save: found([one]) },
      { Save: { ...found([]), target: { path: 'internal/domain/order.go', line: 9 } } }
    )
    const made = makeDesign({ runRole, modelPort: review(), ask: locatedOnly })
    const id = await agreed(made)
    const answer = await made.review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.implementations).toEqual([
      { interface: 'Save', status: 'implemented', where: 'internal/domain/order.go:9', detail: '' }
    ])
    expect(answer.result.unverified).toEqual([])
    // Located in another file than the design names: said so, with where.
    const elsewhere = makeDesign({
      runRole,
      modelPort: review(),
      ask: scriptedAsk({ Save: found([one]) }, { Save: found([], { path: 'internal/storage/store.go', line: 3 }) })
    })
    const elsewhereId = await agreed(elsewhere)
    const other = await elsewhere.review.run(['--json', '--root', root, elsewhereId], root)
    expect(other.result.implementations).toEqual([
      {
        interface: 'Save',
        status: 'elsewhere',
        where: 'internal/storage/store.go:3',
        detail: 'the design names internal/domain/order.go'
      }
    ])
    expect(other.result.unverified).toEqual([])
    // Every source looked and none knows the name: not implemented, which is an answer, not a check that could not run.
    const unknown = makeDesign({
      runRole,
      modelPort: review(),
      ask: scriptedAsk(
        { Save: found([one]) },
        {
          Save: {
            ...found([]),
            rows: [],
            found: false,
            target: undefined,
            unverified: [],
            failed: [{ source: 'agent-lsp', reason: 'found no symbol named Save' }]
          }
        }
      )
    })
    const unknownId = await agreed(unknown)
    const absent = await unknown.review.run(['--json', '--root', root, unknownId], root)
    expect(absent.result.implementations).toEqual([
      { interface: 'Save', status: 'missing', where: '', detail: 'found no symbol named Save' }
    ])
    expect(absent.result.unverified).toEqual([])
    expect(absent.text).toContain('Save  missing')
  })

  it('review: an elsewhere contract status passes where: "" to the model, not the wrong call-site path', async () => {
    const root = repo()
    // Save is located by go_to_implementation at internal/storage/store.go (elsewhere — not the design's path).
    const elsewhereAsk: AskFn = scriptedAsk(
      { Save: found([one]) },
      { Save: found([], { path: 'internal/storage/store.go', line: 1 }) }
    )
    const model = port([PROPOSAL, REVIEW])
    const made = makeDesign({ runRole, modelPort: model, ask: elsewhereAsk })
    const id = (await made.open.run(['--json', '--root', root, 'Keep the domain clean'], root)).result.design
    expect((await made.agree.run(['--json', '--root', root, id, 'shape'], root)).exit).toBe(0)
    expect((await made.agree.run(['--json', '--root', root, id, 'tasks'], root)).exit).toBe(0)
    await made.review.run(['--json', '--root', root, id], root)
    // The model's review prompt must NOT mention the wrong call-site path as the location of the interface.
    // Before the fix: "Save: missing at internal/storage/store.go:1"
    // After the fix:  "Save: missing" (where is cleared for non-implemented statuses)
    expect(model.prompts[1]).not.toContain('at internal/storage/store.go')
  })

  it('the role gate refuses a finding with no anchor in a touched file; no source leaves the implementation check unverified', async () => {
    const root = repo()
    const outside = {
      ...REVIEW,
      onCourse: false,
      findings: [{ path: 'internal/storage/store.go', line: 1, severity: 'error' as const, text: 'Elsewhere.' }]
    }
    const made = makeDesign({ runRole, modelPort: port([PROPOSAL, outside, outside, outside]), ask: serving() })
    const id = (await made.open.run(['--json', '--root', root, 'Keep the domain clean'], root)).result.design
    await made.agree.run(['--json', '--root', root, id, 'shape'], root)
    await made.agree.run(['--json', '--root', root, id, 'tasks'], root)
    const refused = await made.review.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    expect(refused.diagnostics.join('\n')).toContain(
      'internal/storage/store.go is not a touched file that exists at HEAD'
    )
    expect(refused.diagnostics[0]).toMatch(/^krudo: the review was refused \(3 attempts\):\n  - /)
    expect(readGateRun(root, id)?.review).toBeUndefined()
    const none = makeDesign({ runRole, modelPort: port([PROPOSAL, REVIEW]), ask: scriptedAsk() })
    const id2 = (await none.open.run(['--json', '--root', root, 'Keep the domain clean'], root)).result.design
    await none.agree.run(
      ['--json', '--root', root, id2, 'shape', '--pass', '1', '--reason', 'No source on this machine'],
      root
    )
    await none.agree.run(['--json', '--root', root, id2, 'tasks'], root)
    const unverified = await none.review.run(['--json', '--root', root, id2], root)
    expect(unverified.exit).toBe(1)
    expect(unverified.result.implementations).toMatchObject([{ interface: 'Save', status: 'unverified' }])
    expect(unverified.result.unverified[0]?.reason).toContain('whether interface "Save" is implemented')
  })
})

// ---------------------------------------------------------------------------
// design import
// ---------------------------------------------------------------------------

describe('krudo feature import', () => {
  it('reads an OpenSpec change, marks a cited path that is not there new, runs the gates, and calls no model', async () => {
    const root = repo()
    const change = scratch()
    write(
      change,
      'proposal.md',
      '# Add a save port\n\nThe domain saves through a port, never through the storage.\n\n## Why\n\nThe layer rule forbids the import.\n'
    )
    write(
      change,
      'design.md',
      '# Design\n\n## The port\n\nIn `internal/domain/order.go` the domain declares:\n\n```ts\nsave(key: string): Promise<void>\n```\n\n## The store\n\n```ts\nstore(key: string): Promise<void>\n```\n'
    )
    write(
      change,
      'tasks.md',
      '## Phase 1\n\n- [ ] 1.1 Declare the port in `internal/domain/order.go`\n- [ ] 1.2 Write the test in `internal/domain/port_test.go`\n'
    )
    const { import: bring } = makeDesign({
      runRole,
      modelPort: failing,
      ask: scriptedAsk({ save: found([one]) })
    })
    const answer = await bring.run(['--json', '--root', root, change], root)
    expect(answer.exit).toBe(1)
    const id = answer.result.design
    expect(answer.result.revision).toMatch(/^[0-9a-f]{40}$/)
    expect(readDesign(root, id)).toEqual({
      ok: true,
      design: expect.objectContaining({
        goal: 'Add a save port',
        source: 'import',
        // The proposal's headings are left out of the summary: they would nest inside design.md.
        summary: 'The domain saves through a port, never through the storage.\n\nThe layer rule forbids the import.',
        // An interface is named by its signature when the signature names one, else by the heading above it.
        interfaces: [
          {
            name: 'save',
            signature: 'save(key: string): Promise<void>',
            path: 'internal/domain/order.go',
            new: false,
            rules: []
          },
          { name: 'store', signature: 'store(key: string): Promise<void>', path: '', new: false, rules: [] }
        ],
        phases: [
          {
            name: 'Phase 1',
            goal: '',
            tasks: [
              {
                id: '1.1',
                title: 'Declare the port in internal/domain/order.go',
                paths: [{ path: 'internal/domain/order.go', new: false }]
              },
              {
                id: '1.2',
                title: 'Write the test in internal/domain/port_test.go',
                paths: [{ path: 'internal/domain/port_test.go', new: true }]
              }
            ]
          }
        ]
      })
    })
    expect(readFileSync(join(designDir(root, id), 'interfaces.md'), 'utf8')).toContain('- File: (none)')
    // The second block names no file: a D5 finding. The first is asked of the sources and is clean.
    expect(answer.result.items.map((item) => [item.kind, item.gate, item.text])).toEqual([
      ['finding', 'interfaces', 'interface "store" names no file'],
      // Nothing states the blast radius of the imported interface yet: the frontmatter has to say how many callers it has.
      ['finding', 'blast-radius', 'interface "save" is not new and claims no caller count; agent-lsp finds 1']
    ])
    expect(answer.result.callers.map((c) => [c.interface, c.source, c.note])).toEqual([
      ['save', 'agent-lsp', undefined],
      ['store', 'none', 'not at the head: ']
    ])
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['imported'])
  })

  it('reads the annotations design assign renders, so an exported tasks.md round-trips', async () => {
    const root = repo()
    const change = scratch()
    write(change, 'proposal.md', '# Add a save port\n\nThe domain saves through a port.\n')
    write(
      change,
      'design.md',
      '# Design\n\n## The port\n\nIn `internal/domain/order.go` the domain declares:\n\n```ts\nsave(key: string): Promise<void>\n```\n'
    )
    write(
      change,
      'tasks.md',
      [
        '## Phase 1',
        '',
        '- [ ] T1 Declare the port — shipper',
        '  - `internal/domain/order.go`',
        '  - depends on: T2',
        '  - serves: P1, P2',
        '- [ ] T2 Write the test — shipper',
        '  - new: `internal/domain/port_test.go`',
        ''
      ].join('\n')
    )
    const { import: bring } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await bring.run(['--json', '--root', root, change], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(1)
    const read = readDesign(root, answer.result.design)
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.design.phases[0]!.tasks).toEqual([
        {
          id: 'T1',
          title: 'Declare the port',
          paths: [{ path: 'internal/domain/order.go', new: false }],
          assignee: 'shipper',
          dependsOn: ['T2'],
          claims: ['P1', 'P2']
        },
        {
          id: 'T2',
          title: 'Write the test',
          paths: [{ path: 'internal/domain/port_test.go', new: true }],
          assignee: 'shipper'
        }
      ])
    }
  })

  it('a name in code in backticks is no path: an interface is filed at the path its prose cites', async () => {
    const root = repo()
    const change = scratch()
    write(change, 'proposal.md', '# Add a save port\n\nThe domain saves through a port.\n')
    write(
      change,
      'design.md',
      [
        '# Design',
        '',
        '## The port',
        '',
        'Calls `order.save` to persist it. Declared in `internal/domain/order.go`:',
        '',
        '```ts',
        'save(key: string): Promise<void>',
        '```',
        '',
        '## The store',
        '',
        'Calls `repo.save` to persist it:',
        '',
        '```ts',
        'store(key: string): Promise<void>',
        '```',
        ''
      ].join('\n')
    )
    write(change, 'tasks.md', '## Phase 1\n\n- [ ] 1.1 Declare the port in `internal/domain/order.go`\n')
    const { import: bring } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await bring.run(['--json', '--root', root, change], root)
    const read = readDesign(root, answer.result.design)
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.design.interfaces.map((i) => [i.name, i.path])).toEqual([
        ['save', 'internal/domain/order.go'],
        ['store', '']
      ])
    }
  })

  it('a task touches the paths it cites: a name in code is no path, and a bare name counts only where the tree holds a file of that name', async () => {
    const root = repo()
    const change = scratch()
    write(change, 'proposal.md', '# Add a save port\n\nThe domain saves through a port.\n')
    write(
      change,
      'design.md',
      '# Design\n\n## The port\n\nIn `internal/domain/order.go` the domain declares:\n\n```ts\nsave(key: string): Promise<void>\n```\n'
    )
    write(
      change,
      'tasks.md',
      [
        '## Phase 1',
        '',
        '- [ ] 1.1 Call `cart.total` after `internal/domain/order.go` changes',
        '- [ ] 1.2 Read `go.mod`',
        // A folder of that name is in the tree; it is no file.
        '- [ ] 1.3 Touch `internal`',
        ''
      ].join('\n')
    )
    const { import: bring } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await bring.run(['--json', '--root', root, change], root)
    const read = readDesign(root, answer.result.design)
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.design.phases[0]!.tasks).toEqual([
        {
          id: '1.1',
          title: 'Call cart.total after internal/domain/order.go changes',
          paths: [{ path: 'internal/domain/order.go', new: false }]
        },
        { id: '1.2', title: 'Read go.mod', paths: [{ path: 'go.mod', new: false }] },
        { id: '1.3', title: 'Touch internal', paths: [] }
      ])
    }
  })

  it('a folder without the three files is usage', async () => {
    const root = repo()
    const { import: bring } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await bring.run(['--json', '--root', root, scratch()], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\\n')).toContain('proposal.md')
  })

  it('imports a ticked checklist line with the task done, tolerant of an uppercase X', async () => {
    const root = repo()
    const change = scratch()
    write(change, 'proposal.md', '# Add a save port\n\nThe domain saves through a port.\n')
    write(
      change,
      'design.md',
      '# Design\n\n## The port\n\nIn `internal/domain/order.go` the domain declares:\n\n```ts\nsave(key: string): Promise<void>\n```\n'
    )
    write(
      change,
      'tasks.md',
      [
        '## Phase 1',
        '',
        '- [x] T1 Declare the port in `internal/domain/order.go`',
        '- [X] T2 Write the test in `internal/domain/port_test.go`',
        '- [ ] T3 Review the port in `internal/domain/review.md`',
        ''
      ].join('\n')
    )
    const { import: bring } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await bring.run(['--json', '--root', root, change], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(1)
    const read = readDesign(root, answer.result.design)
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.design.phases[0]!.tasks).toEqual([
        {
          id: 'T1',
          title: 'Declare the port in internal/domain/order.go',
          paths: [{ path: 'internal/domain/order.go', new: false }],
          done: true
        },
        {
          id: 'T2',
          title: 'Write the test in internal/domain/port_test.go',
          paths: [{ path: 'internal/domain/port_test.go', new: true }],
          done: true
        },
        {
          id: 'T3',
          title: 'Review the port in internal/domain/review.md',
          paths: [{ path: 'internal/domain/review.md', new: true }]
        }
      ])
    }
  })

  it('a ticked task survives a render and import round-trip', async () => {
    const root = repo()
    const change = scratch()
    // Empty phase goals: the import cannot recover a goal from tasks.md, so a non-empty one would mask the round-trip.
    const design: Design = {
      id: 'd-test',
      goal: 'Add a save port',
      openedAt: new Date().toISOString(),
      baseCommit: 'none',
      source: 'import',
      state: 'agreed',
      summary: 'A design with a ticked task.',
      decisions: [],
      interfaces: [],
      phases: [
        {
          name: 'Phase 1',
          goal: '',
          tasks: [
            {
              id: 'T1',
              title: 'Declare the port',
              paths: [{ path: 'internal/domain/order.go', new: false }],
              assignee: 'shipper',
              done: true
            },
            { id: 'T2', title: 'Write the test', paths: [{ path: 'internal/domain/port_test.go', new: true }] }
          ]
        }
      ]
    }
    write(change, 'proposal.md', '# Add a save port\n\nThe domain saves through a port.\n')
    write(
      change,
      'design.md',
      '# Design\n\n## The port\n\nIn `internal/domain/order.go` the domain declares:\n\n```ts\nsave(key: string): Promise<void>\n```\n'
    )
    write(change, 'tasks.md', renderTasksMd(design))
    const { import: bring } = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await bring.run(['--json', '--root', root, change], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(1)
    const read = readDesign(root, answer.result.design)
    expect(read.ok).toBe(true)
    if (read.ok) {
      // The exported body's '# Tasks' heading imports as a leading empty phase; the real phase is phases[1].
      expect(read.design.phases).toEqual([
        { name: 'Tasks', goal: '', tasks: [] },
        {
          name: 'Phase 1',
          goal: '',
          tasks: [
            {
              id: 'T1',
              title: 'Declare the port',
              paths: [{ path: 'internal/domain/order.go', new: false }],
              assignee: 'shipper',
              done: true
            },
            { id: 'T2', title: 'Write the test', paths: [{ path: 'internal/domain/port_test.go', new: true }] }
          ]
        }
      ])
    }
  })
})

// ---------------------------------------------------------------------------
// Registered: the registry, the dispatch, the help
// ---------------------------------------------------------------------------

describe('the design commands are registered', () => {
  it('the registry names the six verbs, and each dispatches to its own verb', () => {
    expect([
      registry['feature_plan'],
      registry['feature_list'],
      registry['feature_lint'],
      registry['feature_agree'],
      registry['feature_review'],
      registry['feature_import']
    ]).toEqual([
      designVerbs.open,
      designVerbs.list,
      designVerbs.lint,
      designVerbs.agree,
      designVerbs.review,
      designVerbs.import
    ])
    expect(commands.map((command) => command.name)).toEqual(
      expect.arrayContaining([
        'feature plan',
        'feature list',
        'feature lint',
        'feature agree',
        'feature review',
        'feature import'
      ])
    )
  })

  it('krudo feature shows its group help naming every verb; each --help exits 0 and says what it does', async () => {
    const outs: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      outs.push(String(t))
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const cwd = scratch()
    expect(await main(['feature'], cwd)).toBe(0)
    for (const word of [
      'feature plan',
      'feature list',
      'feature lint',
      'feature agree',
      'feature review',
      'feature import',
      'Only the user agrees'
    ]) {
      expect(outs[0], word).toContain(word)
    }
    for (const [name, verb] of [
      ['plan', 'Calls the model once'],
      ['list', 'No model is called'],
      ['lint', 'No model is called'],
      ['agree', 'Only the user agrees'],
      ['review', 'Calls the model once'],
      ['import', 'no model is called']
    ] as const) {
      outs.length = 0
      expect(await main(['feature', name, '--help'], cwd), name).toBe(0)
      expect(outs.join(''), name).toContain(verb)
      expect(outs.join(''), name).toContain('Exit codes')
    }
    expect(await main(['--help'], cwd)).toBe(0)
    expect(outs.join('')).toContain('krudo feature plan')
  })
})

// ---------------------------------------------------------------------------
// design assign (P8, decisions 105–107)
// ---------------------------------------------------------------------------

const SHIPPER = [
  '---',
  'description: Ships the cart changes.',
  'permissions:',
  '  edit:',
  '    - "internal/**"',
  '---',
  '',
  'Edit the domain, hand back a diff.',
  ''
].join('\n')

const ASSIGNMENT = {
  phases: [
    {
      name: 'Port',
      goal: 'The domain saves through a port.',
      tasks: [
        {
          id: 'T1',
          title: 'Declare the port',
          paths: [{ path: 'internal/domain/order.go', new: false }],
          assignee: 'shipper',
          dependsOn: []
        },
        {
          id: 'T2',
          title: 'Write the test',
          paths: [{ path: 'internal/domain/port_test.go', new: true }],
          assignee: 'shipper'
        }
      ]
    },
    {
      name: 'Review & acceptance',
      goal: 'Verify the implementation is complete and clean.',
      tasks: [
        {
          id: 'T3',
          title: 'Run krudo rule lint and the tests; fix all findings',
          paths: [{ path: 'internal/domain/port_test.go', new: true }],
          assignee: 'shipper'
        }
      ]
    }
  ]
}

const agreedDesign = async (): Promise<{ root: string; made: ReturnType<typeof makeDesign>; id: string }> => {
  const root = repo()
  const made = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: serving() })
  const id = (await made.open.run(['--json', '--root', root, 'Keep the domain clean'], root)).result.design
  const shape = await made.agree.run(['--json', '--root', root, id, 'shape'], root)
  expect(shape.exit, shape.diagnostics.join('\n')).toBe(0)
  const tasks = await made.agree.run(['--json', '--root', root, id, 'tasks'], root)
  expect(tasks.exit, tasks.diagnostics.join('\n')).toBe(0)
  return { root, made, id }
}

describe('krudo feature assign', () => {
  it('refuses a design that is not agreed, naming the agree step', async () => {
    const root = repo()
    const made = makeDesign({ runRole, modelPort: port([PROPOSAL]), ask: serving() })
    const id = (await made.open.run(['--json', '--root', root, 'Keep the domain clean'], root)).result.design
    const answer = await made.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.state).toBe('proposed')
    expect(answer.result.next).toContain(`krudo feature agree ${id} shape`)
  })

  it('assigns an agreed design: tasks.md holds the assignees, and the answer names the tree', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const assigning = makeDesign({ runRole, modelPort: port([ASSIGNMENT]), ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(answer.result.design).toBe(id)
    expect(answer.result.goal).toBe('Keep the domain clean')
    expect(answer.result.agents).toEqual(['shipper'])
    const tasksPath = `krudo/designs/${id}/tasks.md`
    const tasksMd = readFileSync(designDir(root, id) + '/tasks.md', 'utf8')
    const lineOf = (taskId: string): number =>
      tasksMd.split('\n').findIndex((line) => line.startsWith(`- [ ] ${taskId} `)) + 1
    expect(answer.result.tasks).toEqual([
      { phase: 'Port', name: 'T1 Declare the port', assignee: 'shipper', path: tasksPath, line: lineOf('T1') },
      { phase: 'Port', name: 'T2 Write the test', assignee: 'shipper', path: tasksPath, line: lineOf('T2') },
      {
        phase: 'Review & acceptance',
        name: 'T3 Run krudo rule lint and the tests; fix all findings',
        assignee: 'shipper',
        path: tasksPath,
        line: lineOf('T3')
      }
    ])
    const read = readDesign(root, id)
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.design.phases[0]!.tasks[0]).toMatchObject({ id: 'T1', assignee: 'shipper' })
      expect(read.design.phases[0]!.tasks[1]).toMatchObject({ id: 'T2', assignee: 'shipper' })
    }
    expect(tasksMd).toContain('assignee: shipper')
    expect(tasksMd).toContain('T1 Declare the port — shipper')
    expect(answer.result.next).toContain('krudo change open')
    expect(answer.result.next).toContain('--delivers')
  })

  it('the Orchestrator refused: the result names the design, its state and a next step, and nothing is written', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const ghost = {
      phases: [
        {
          name: 'Port',
          goal: 'The domain saves through a port.',
          tasks: [{ ...ASSIGNMENT.phases[0]!.tasks[0]!, assignee: 'ghost' }]
        }
      ]
    }
    const assigning = makeDesign({ runRole, modelPort: port([ghost, ghost, ghost]), ask: serving() })
    const before = unchanged(root, id)
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('the Orchestrator refused (3 attempts)')
    expect(answer.diagnostics.join('\n')).toContain('the roster holds no such agent')
    // The doors that read the result, not the diagnostics, learn which design and what to do next.
    expect(answer.result.design).toBe(id)
    expect(answer.result.state).toBe('agreed')
    expect(answer.result.next).toBe(`Run krudo feature assign ${id} again once the reasons are addressed.`)
    expect(answer.result.tasks).toEqual([])
    expect(unchanged(root, id)).toEqual(before)
  })

  it('names a ticked task by its real line: the checklist match reads [x] as well as [ ]', async () => {
    const { root, id } = await agreedDesign()
    // T1 was delivered by an agreed change: its checklist line is ticked.
    expect(tickTasks(root, id, ['T1'])).toEqual({ ok: true, ticked: ['T1'] })
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const assigning = makeDesign({ runRole, modelPort: port([ASSIGNMENT]), ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    const tasksMd = readFileSync(designDir(root, id) + '/tasks.md', 'utf8')
    expect(tasksMd).toContain('- [x] T1 ')
    const lineOf = (taskId: string): number =>
      tasksMd
        .split('\n')
        .findIndex((line) => line.startsWith(`- [ ] ${taskId} `) || line.startsWith(`- [x] ${taskId} `)) + 1
    expect(answer.result.tasks.map((task) => [task.name, task.line])).toEqual([
      ['T1 Declare the port', lineOf('T1')],
      ['T2 Write the test', lineOf('T2')],
      ['T3 Run krudo rule lint and the tests; fix all findings', lineOf('T3')]
    ])
    expect(answer.result.tasks[0]!.line).toBeGreaterThan(1)
  })

  it('a root that is no workspace holds no claims: the assignment goes through, and the prompt names no claims', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    // Neither a package.json nor a workspace file: the root resolves to no workspace, which holds no claims.
    expect(existsSync(join(root, 'package.json'))).toBe(false)
    const prompts: string[] = []
    const recording: ModelPort = {
      ask: (request: ModelRequest) =>
        Effect.sync(() => {
          prompts.push(request.prompt)
          return ASSIGNMENT
        })
    }
    const assigning = makeDesign({ runRole, modelPort: recording, ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(answer.result.agents).toEqual(['shipper'])
    expect(prompts[0]).toContain('## The claims of the brief\n\nNone.')
  })

  const unchanged = (root: string, id: string): ReadonlyArray<string> =>
    ['tasks.md', 'decisions.jsonl'].map((file) => readFileSync(designDir(root, id) + '/' + file, 'utf8'))

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a workspace whose claim files cannot be read ends the assignment with that failure and a next step, and writes nothing',
    async () => {
      const { root, id } = await agreedDesign()
      write(root, 'krudo/agents/shipper.md', SHIPPER)
      // A package.json makes the root a workspace whose claim files are read; one folder of it cannot be.
      write(root, 'package.json', '{ "name": "@test/mod", "type": "module" }\n')
      const locked = join(root, 'locked')
      mkdirSync(locked)
      const before = unchanged(root, id)
      const assigning = makeDesign({ runRole, modelPort: port([ASSIGNMENT]), ask: serving() })
      chmodSync(locked, 0o000)
      try {
        const answer = await assigning.assign.run(['--json', '--root', root, id], root)
        expect(answer.exit).toBe(1)
        expect(answer.diagnostics.join('\n')).toContain('EACCES')
        expect(answer.diagnostics.join('\n')).toContain(`krudo feature assign ${id} again`)
        expect(answer.result.tasks).toEqual([])
        // The doors that read the result, not the diagnostics, get the design and the next step too.
        expect(answer.result.design).toBe(id)
        expect(answer.result.state).toBe('agreed')
        expect(answer.result.next).toBe(`Run krudo feature assign ${id} again once the workspace can be read.`)
      } finally {
        // The folder must be removable again when the scratch root is cleaned up.
        chmodSync(locked, 0o700)
      }
      expect(unchanged(root, id)).toEqual(before)
    }
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a workspace that cannot be listed is a failure too, and is not read as a root that holds no claims',
    async () => {
      const { root, id } = await agreedDesign()
      write(root, 'krudo/agents/shipper.md', SHIPPER)
      // A workspace file makes the root a workspace of packages; one package cannot be listed.
      write(root, 'pnpm-workspace.yaml', "packages:\n  - 'pkgs/*'\n")
      const locked = join(root, 'pkgs', 'locked')
      mkdirSync(locked, { recursive: true })
      const before = unchanged(root, id)
      const asked: string[] = []
      const recording: ModelPort = {
        ask: (request: ModelRequest) =>
          Effect.sync(() => {
            asked.push(request.prompt)
            return ASSIGNMENT
          })
      }
      const assigning = makeDesign({ runRole, modelPort: recording, ask: serving() })
      chmodSync(locked, 0o000)
      try {
        const answer = await assigning.assign.run(['--json', '--root', root, id], root)
        // The model is never asked, since the claims are read first.
        expect(asked).toEqual([])
        expect(answer.exit).toBe(1)
        expect(answer.diagnostics.join('\n')).toContain(`krudo feature assign ${id} again`)
      } finally {
        chmodSync(locked, 0o700)
      }
      expect(unchanged(root, id)).toEqual(before)
    }
  )

  it('a claim file that cannot be loaded ends the assignment with the file and the message, and writes nothing', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    // A package.json makes the root a workspace whose claim files are read; one of them imports a module that is not there.
    write(root, 'package.json', '{ "name": "@test/mod", "type": "module" }\n')
    write(root, 'krudo/broken.feature.ts', "import './not-there.js'\n")
    const before = unchanged(root, id)
    const asked: string[] = []
    const recording: ModelPort = {
      ask: (request: ModelRequest) =>
        Effect.sync(() => {
          asked.push(request.prompt)
          return ASSIGNMENT
        })
    }
    const assigning = makeDesign({ runRole, modelPort: recording, ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    // The model is never asked, since the claims are read first.
    expect(asked).toEqual([])
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('krudo/broken.feature.ts')
    expect(answer.diagnostics.join('\n')).toContain('Cannot find module')
    expect(answer.result.tasks).toEqual([])
    expect(answer.result.design).toBe(id)
    expect(answer.result.next).toBe(`Run krudo feature assign ${id} again once the workspace can be read.`)
    expect(unchanged(root, id)).toEqual(before)
  })

  it('the assignment goes on the ledger, naming the agents; recall search finds it, and the first-pass rate does not move', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const assigning = makeDesign({ runRole, modelPort: port([ASSIGNMENT]), ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(decisionsOf(root, id).map((d) => [d.decision, d.targets])).toEqual([
      ['opened', ['Keep the domain clean']],
      ['shape agreed', ['shape']],
      ['tasks agreed', ['tasks']],
      ['assigned', ['shipper']]
    ])
    // Recall search and the inbox resolve a workspace; the fixture is a Go module, so it is given a package.json first.
    write(root, 'package.json', '{ "name": "@test/mod", "type": "module" }\n')
    const recalled = await recallSearchVerb.run(['--json', '--root', root, 'assigned'], root)
    expect((recalled.result as RecallResult).hits.map((hit) => [hit.kind, hit.title, hit.text])).toContainEqual([
      'decision',
      `design ${id}: assigned`,
      'assigned (Kay, terminal), about shipper'
    ])
    const inbox = await inboxVerb.run(['--root', root], root)
    expect(inbox.text).toContain('first-pass designs 1/1')
  })

  it('a proposal that rewords a task title or a phase changes no agreed word: the design keeps its own and gains the assignment', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const reworded = {
      phases: [
        {
          name: 'Basket',
          goal: 'A goal the user never agreed.',
          tasks: [
            { ...ASSIGNMENT.phases[0]!.tasks[0]!, title: 'Do something else entirely' },
            ASSIGNMENT.phases[0]!.tasks[1]!,
            ASSIGNMENT.phases[1]!.tasks[0]!
          ]
        }
      ]
    }
    const assigning = makeDesign({ runRole, modelPort: port([reworded]), ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(answer.result.tasks.map((task) => [task.phase, task.name, task.assignee])).toEqual([
      ['Port', 'T1 Declare the port', 'shipper'],
      ['Port', 'T2 Write the test', 'shipper'],
      ['Review & acceptance', 'T3 Run krudo rule lint and the tests; fix all findings', 'shipper']
    ])
    const read = readDesign(root, id)
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.design.phases.map((phase) => [phase.name, phase.goal])).toEqual([
        ['Port', 'The domain saves through a port.'],
        ['Review & acceptance', 'Verify the implementation is complete and clean.']
      ])
      expect(read.design.phases[0]!.tasks.map((task) => [task.id, task.title])).toEqual([
        ['T1', 'Declare the port'],
        ['T2', 'Write the test']
      ])
    }
    expect(readFileSync(designDir(root, id) + '/tasks.md', 'utf8')).toContain('T1 Declare the port — shipper')
  })

  it('the prompt carries the tasks, the roster and the edit globs', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const prompts: string[] = []
    const recording: ModelPort = {
      ask: (request: ModelRequest) =>
        Effect.sync(() => {
          prompts.push(request.prompt)
          if (prompts.length === 1) return PROPOSAL
          return ASSIGNMENT
        })
    }
    const assigning = makeDesign({ runRole, modelPort: recording, ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(prompts[1]).toContain('You are the Orchestrator')
    expect(prompts[1]).toContain('T1')
    expect(prompts[1]).toContain('internal/domain/order.go')
    expect(prompts[1]).toContain('shipper')
    expect(prompts[1]).toContain('edits: internal/**')
  })

  it('refuses a drifted assignment with the gate reasons, and writes nothing', async () => {
    const { root, id } = await agreedDesign()
    write(root, 'krudo/agents/shipper.md', SHIPPER)
    const drifted = {
      phases: [
        {
          name: 'Port',
          goal: 'The domain saves through a port.',
          tasks: [
            {
              id: 'T1',
              title: 'Declare the port',
              paths: [{ path: 'internal/domain/order.go', new: false }],
              assignee: 'ghost'
            },
            {
              id: 'T2',
              title: 'Write the test',
              paths: [{ path: 'internal/domain/port_test.go', new: true }],
              assignee: 'shipper'
            }
          ]
        }
      ]
    }
    const before = readFileSync(designDir(root, id) + '/tasks.md', 'utf8')
    const assigning = makeDesign({ runRole, modelPort: port([drifted, drifted, drifted]), ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('ghost')
    expect(readFileSync(designDir(root, id) + '/tasks.md', 'utf8')).toBe(before)
  })

  it('refuses a design with no agent to assign to, before any model is called', async () => {
    const { root, id } = await agreedDesign()
    const assigning = makeDesign({ runRole, modelPort: failing, ask: serving() })
    const answer = await assigning.assign.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.text).toContain('roster')
    expect(answer.result.next).toContain('krudo/agents')
  })
})
