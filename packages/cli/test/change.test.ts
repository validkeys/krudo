import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ANSWER,
  BRIEF,
  REVIEW,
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
  runRole,
  saveNineTaskDesign,
  saveTheDesign,
  scriptedAsk,
  serving,
  targetOf,
  write
} from './changefixture.js'
import { decisionsOf, changeDir, readChange, readRun } from '../src/changestore.js'
import {
  decisionsOf as designDecisionsOf,
  readDesign,
  record as recordDesign,
  saveDesign,
  saveDesignRules
} from '../src/designstore.js'
import { changeVerbs, makeChange } from '../src/change.js'
import { AGENT_AGREE_NEXT } from '../src/agree.js'
import { commands, main, verbs as registry } from '../src/index.js'

// Every verb resolves the target again and reads the tree at its head through git, so a scenario is a dozen git calls.
vi.setConfig({ testTimeout: 60_000 })

// ---------------------------------------------------------------------------
// Making the verbs
// ---------------------------------------------------------------------------

type Deps = Parameters<typeof makeChange>[0]

/** The real verbs over a scripted port with no model behind it, a source that knows Save, and a gh that is never asked. */
const made = (overrides: Partial<Deps> = {}): ReturnType<typeof makeChange> =>
  makeChange({ runRole, modelPort: failing(), ask: serving(), gh: noGh, ...overrides })

// ---------------------------------------------------------------------------
// change open
// ---------------------------------------------------------------------------

describe('krudo change open', () => {
  it('C13: the blocking gates run with no model: a clean change is written with its three files and every gate clean, exit 0; the port is never asked', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    const model = failing()
    const { open } = made({ modelPort: model })
    const answer = await open.run(['--json', '--root', root, 'branch:feat'], root)
    expect(answer.exit).toBe(0)
    expect(model.count()).toBe(0)
    const id = answer.result.change
    expect(id).toMatch(/^c_[0-9a-f]{12}$/)
    const target = await targetOf(root)
    expect(answer.result).toMatchObject({
      state: 'opened',
      target,
      links: {},
      revision: target.head,
      gates: [
        { gate: 'rules', status: 'clean' },
        { gate: 'guard', status: 'clean' },
        { gate: 'scope', status: 'not-linked' },
        { gate: 'contract', status: 'not-linked' },
        { gate: 'claims', status: 'not-linked' }
      ],
      items: [],
      contract: [],
      next: `krudo change review ${id}`,
      report: `krudo/changes/${id}/`
    })
    expect([...readdirSync(changeDir(root, id))].sort()).toEqual(['decisions.jsonl', 'findings.json', 'target.json'])
    expect(readChange(root, id)).toEqual({
      ok: true,
      change: {
        id,
        openedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        state: 'opened',
        target
      }
    })
    expect(decisionsOf(root, id).map((d) => [d.decision, d.channel, d.actor, d.targets])).toEqual([
      ['opened', 'terminal', 'Kay', ['branch:feat']]
    ])
    expect(readRun(root, id)).toMatchObject({ revision: target.head, items: [] })
    expect(readRun(root, id)?.review).toBeUndefined()
    expect(answer.text).toContain(`change ${id} opened: branch:feat`)
    expect(answer.text).toContain(
      'gates: rules clean · guard clean · scope not linked · contract not linked · claims not linked'
    )
    expect(answer.text).toContain(`next: krudo change review ${id}`)
    expect(answer.diagnostics).toEqual([])
  })

  it('a finding is written with the change and the exit is 1; next names the lint', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/bad.go': STORAGE_IMPORT, 'internal/domain/order_test.go': SKIPPED })
    const { open } = made()
    const answer = await open.run(['--json', '--root', root, 'branch:feat'], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.gates.map((g) => g.status)).toEqual([
      'finding',
      'finding',
      'not-linked',
      'not-linked',
      'not-linked'
    ])
    // Numbered in the order of the gates: the rules, then the guard.
    expect(answer.result.items.map((item) => [item.n, item.kind, item.gate])).toEqual([
      [1, 'finding', 'rules'],
      [2, 'finding', 'guard']
    ])
    expect(answer.result.next).toBe(`Fix what the gates named, then run krudo change lint ${answer.result.change}`)
    expect(existsSync(join(changeDir(root, answer.result.change), 'target.json'))).toBe(true)
  })

  it('the verbs that take what the change records refuse --delivers as usage: it is recorded by change open alone', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open, list, lint, review, ask, agree, reject } = made()
    const id = (await open.run(['--json', '--root', root, 'branch:feat'], root)).result.change
    const answers = [
      await list.run(['--json', '--root', root, '--delivers', 'T9'], root),
      await lint.run(['--json', '--root', root, id, '--delivers', 'T9'], root),
      await review.run(['--json', '--root', root, id, '--delivers', 'T9'], root),
      await ask.run(
        ['--json', '--root', root, id, 'What of Save?', '--at', 'internal/domain/order.go:3', '--delivers', 'T9'],
        root
      ),
      await agree.run(['--json', '--root', root, id, '--delivers', 'T2,T9'], root),
      await reject.run(['--json', '--root', root, id, '--reason', 'Not yet.', '--delivers', 'T9'], root)
    ]
    for (const answer of answers) {
      expect(answer.exit, JSON.stringify(answer.diagnostics)).toBe(2)
      expect(answer.diagnostics.join('\n')).toContain('--delivers belongs to krudo change open')
    }
    // The refusals decided nothing: the record holds the open alone.
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
  })

  it('the verbs that take what the change records refuse --design and --brief as usage: the links are made by change open alone', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open, list, lint, review, ask, agree, reject } = made()
    const id = (await open.run(['--json', '--root', root, 'branch:feat'], root)).result.change
    for (const flag of ['--design', '--brief']) {
      const answers = [
        await list.run(['--json', '--root', root, flag, 'd_0123456789ab'], root),
        await lint.run(['--json', '--root', root, id, flag, 'd_0123456789ab'], root),
        await review.run(['--json', '--root', root, id, flag, 'd_0123456789ab'], root),
        await ask.run(
          ['--json', '--root', root, id, 'What of Save?', '--at', 'internal/domain/order.go:3', flag, 'd_0123456789ab'],
          root
        ),
        await agree.run(['--json', '--root', root, id, flag, 'd_0123456789ab'], root),
        await reject.run(['--json', '--root', root, id, '--reason', 'Not yet.', flag, 'd_0123456789ab'], root)
      ]
      for (const answer of answers) {
        expect(answer.exit, JSON.stringify(answer.diagnostics)).toBe(2)
        expect(answer.diagnostics.join('\n')).toContain(`${flag} belongs to krudo change open`)
      }
    }
    // Both strays at once: the first refusal names --design alone.
    const both = await lint.run(
      ['--json', '--root', root, id, '--design', 'd_0123456789ab', '--brief', 'b_0123456789ab'],
      root
    )
    expect(both.exit, JSON.stringify(both.diagnostics)).toBe(2)
    expect(both.diagnostics).toHaveLength(1)
    expect(both.diagnostics.join('\n')).toContain('--design belongs to krudo change open')
    // The refusals decided nothing: the record holds the open alone.
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
  })

  it('--design and --brief link the change; an id that is not there is usage', async () => {
    const { root } = repo({ 'krudo/briefs/b_0123456789ab.json': JSON.stringify(BRIEF) })
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open } = made()
    const answer = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--brief', 'b_0123456789ab'],
      root
    )
    expect(answer.exit).toBe(1)
    expect(answer.result.links).toEqual({ design: 'd_0123456789ab', brief: 'b_0123456789ab' })
    expect(answer.result.gates.map((g) => [g.gate, g.status])).toEqual([
      ['rules', 'clean'],
      ['guard', 'clean'],
      ['scope', 'clean'],
      ['contract', 'clean'],
      ['claims', 'finding']
    ])
    expect(answer.result.claims).toMatchObject({ brief: 'b_0123456789ab', done: false, claimsBeforeCode: true })
    expect(readChange(root, answer.result.change)).toMatchObject({
      ok: true,
      change: { design: 'd_0123456789ab', brief: 'b_0123456789ab' }
    })
    const noDesign = await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_000000000000'], root)
    expect(noDesign.exit).toBe(2)
    expect(noDesign.diagnostics.join('\n')).toContain('no design d_000000000000')
    const noBrief = await open.run(['--json', '--root', root, 'branch:feat', '--brief', 'b_000000000000'], root)
    expect(noBrief.exit).toBe(2)
    expect(noBrief.diagnostics.join('\n')).toContain('no brief b_000000000000')
  })

  it('--delivers is recorded with the change, and refused before anything is written: no design, an empty list, an unknown task, a repeated id (D1)', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open, lint, list } = made()
    const delivered = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'],
      root
    )
    const id = delivered.result.change
    expect(delivered.exit).toBe(0)
    expect(delivered.result.links).toEqual({ design: 'd_0123456789ab', delivers: ['T1'] })
    expect(readChange(root, id)).toMatchObject({ ok: true, change: { design: 'd_0123456789ab', delivers: ['T1'] } })
    expect(delivered.text).toContain('linked to design d_0123456789ab and delivers T1')
    // What it delivers stays on the record wherever its links show.
    expect((await lint.run(['--json', '--root', root, id], root)).result.links).toEqual({
      design: 'd_0123456789ab',
      delivers: ['T1']
    })
    const listed = await list.run(['--json', '--root', root], root)
    expect(listed.result.changes.find((c) => c.id === id)?.delivers).toEqual(['T1'])
    expect((await list.run(['--root', root], root)).text).toContain(`(design d_0123456789ab, delivers T1)`)

    const folders = join(root, 'krudo', 'changes')
    const before = readdirSync(folders).length
    const noDesign = await open.run(['--json', '--root', root, 'branch:feat', '--delivers', 'T1'], root)
    expect(noDesign.exit).toBe(2)
    expect(noDesign.diagnostics.join('\n')).toContain('--delivers needs --design')
    const blank = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', '  '],
      root
    )
    expect(blank.exit).toBe(2)
    expect(blank.diagnostics.join('\n')).toContain('--delivers takes comma-separated task ids')
    const unknown = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1,T9'],
      root
    )
    expect(unknown.exit).toBe(2)
    expect(unknown.diagnostics.join('\n')).toContain('T9 is not a task of design d_0123456789ab (its tasks: T1)')
    const twice = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1,T1'],
      root
    )
    expect(twice.exit).toBe(2)
    expect(twice.diagnostics.join('\n')).toContain('--delivers names T1 twice')
    expect(readdirSync(folders)).toHaveLength(before)
  })

  it('a change that delivers T1 of nine tasks has one contract answer, not nine, and the other tasks make no findings', async () => {
    const { root } = repo({}, { claims: false })
    change(root, { 'internal/domain/order.go': SAVES })
    saveNineTaskDesign(root)
    const { open } = made()
    const delivered = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'],
      root
    )
    expect(delivered.exit).toBe(0)
    expect(delivered.result.contract.map((c) => [c.interface, c.status])).toEqual([['Save', 'implemented']])
    expect(delivered.result.gates.map((g) => [g.gate, g.status])).toEqual([
      ['rules', 'clean'],
      ['guard', 'clean'],
      ['scope', 'clean'],
      ['contract', 'clean'],
      ['claims', 'not-linked']
    ])
    // The same change without --delivers answers for every task of the design, as it always did.
    const whole = await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)
    expect(whole.exit).toBe(1)
    expect(whole.result.contract).toHaveLength(9)
    expect(whole.result.gates.find((g) => g.gate === 'contract')?.status).toBe('finding')
  })

  it('pr:<n> is read through gh and the pull request is kept', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    const gh = ghFor(root)
    const { open } = made({ gh })
    const answer = await open.run(['--json', '--root', root, 'pr:12'], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.target).toMatchObject({
      given: 'pr:12',
      kind: 'pr',
      baseLabel: 'main',
      headLabel: 'feat',
      pullRequest: { number: 12, title: 'Add a save port', state: 'OPEN' }
    })
    expect(answer.text).toContain('change c_')
    expect(answer.text).toContain('pr:12')
  })

  it('usage, each exit 2 and nothing written: no target, two, a target that does not resolve, no rules file', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    const { open } = made()
    const none = await open.run(['--json', '--root', root], root)
    expect(none.exit).toBe(2)
    expect(none.diagnostics.join('\n')).toContain('change open takes one target')
    expect((await open.run(['--json', '--root', root, 'branch:feat', 'pr:12'], root)).exit).toBe(2)
    const bad = await open.run(['--json', '--root', root, 'feat'], root)
    expect(bad.exit).toBe(2)
    expect(bad.diagnostics.join('\n')).toContain('is not a target')
    const closed = made({ gh: async () => ({ ok: false, message: 'gh: no login' }) })
    expect((await closed.open.run(['--json', '--root', root, 'pr:12'], root)).diagnostics.join('\n')).toContain(
      'gh: no login'
    )
    const noRules = repo()
    change(noRules.root, { 'internal/domain/order.go': SAVES, 'krudo/architecture/rules.yaml': null })
    const rules = await open.run(['--json', '--root', noRules.root, 'branch:feat'], noRules.root)
    expect(rules.exit).toBe(2)
    expect(rules.diagnostics.join('\n')).toContain('krudo/architecture/rules.yaml')
    expect(existsSync(join(root, 'krudo', 'changes'))).toBe(false)
    expect(existsSync(join(noRules.root, 'krudo', 'changes'))).toBe(false)
  })

  it('prints nothing itself (P4), writes only under krudo/changes/<id>/, and records the channel it came through', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { open } = made()
    const answer = await open.run(['--json', '--root', root, 'branch:feat'], root, { channel: 'agent' })
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    expect(decisionsOf(root, answer.result.change).map((d) => [d.decision, d.channel])).toEqual([['opened', 'agent']])
    expect(git(root, 'status', '--short', '--untracked-files=normal')).toBe('?? krudo/changes/')
  })
})

// ---------------------------------------------------------------------------
// change lint and change list
// ---------------------------------------------------------------------------

describe('krudo change lint and krudo change list', () => {
  const opened = async (files: Record<string, string | null>, options: { root?: string } = {}) => {
    const { root } = options.root ? { root: options.root } : repo()
    change(root, files)
    const { open } = made()
    const answer = await open.run(['--json', '--root', root, 'branch:feat'], root)
    return { root, id: answer.result.change }
  }

  it('change lint runs the gates again at the head the target now has, asks for the review, and writes nothing', async () => {
    const { root, id } = await opened({ 'internal/domain/order.go': SAVES })
    const before = [...readdirSync(changeDir(root, id))].map((f) => readFileSync(join(changeDir(root, id), f), 'utf8'))
    change(root, { 'internal/domain/bad.go': STORAGE_IMPORT })
    const { lint } = made()
    const answer = await lint.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.change).toBe(id)
    expect(answer.result.revision).toBe(git(root, 'rev-parse', 'HEAD'))
    expect(answer.result.gates.map((g) => [g.gate, g.status])).toEqual([
      ['rules', 'finding'],
      ['guard', 'clean'],
      ['scope', 'not-linked'],
      ['contract', 'not-linked'],
      ['rules-verdict', 'not-linked'],
      ['claims', 'not-linked'],
      ['review', 'unverified']
    ])
    expect(answer.result.items.map((item) => [item.n, item.gate, item.kind])).toEqual([
      [1, 'rules', 'finding'],
      [2, 'review', 'unverified']
    ])
    expect(answer.result.report).toBe('')
    expect(answer.result.next).toContain(`krudo change review ${id}`)
    expect(
      [...readdirSync(changeDir(root, id))].map((f) => readFileSync(join(changeDir(root, id), f), 'utf8'))
    ).toEqual(before)
    const unknown = await lint.run(['--json', '--root', root, 'c_000000000000'], root)
    expect(unknown.exit).toBe(2)
    expect(unknown.diagnostics.join('\n')).toContain('no change c_000000000000')
  })

  it('change list names each change newest first with its state and next step, and a folder that cannot be read with its reason', async () => {
    const { root, id } = await opened({ 'internal/domain/order.go': SAVES })
    // A second change over a violation: its recorded run holds an open finding, so the lint takes it further, not a review.
    change(root, { 'internal/domain/bad.go': STORAGE_IMPORT })
    const { open, list } = made()
    const dirty = (await open.run(['--json', '--root', root, 'branch:feat'], root)).result.change
    mkdirSync(join(root, 'krudo', 'changes', 'junk'), { recursive: true })
    const answer = await list.run(['--json', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result.changes.map((c) => [c.id, c.target, c.state, c.next])).toEqual([
      [dirty, 'branch:feat', 'opened', `krudo change lint ${dirty}`],
      [id, 'branch:feat', 'opened', `krudo change review ${id}`]
    ])
    expect(answer.result.invalid).toEqual([
      { path: 'krudo/changes/junk', reason: '"junk" is not a change id (c_ and twelve hex characters)' }
    ])
    expect(answer.result.report).toBe('')
    expect(answer.text).toContain(`c_${id.slice(2)}  opened`)
    expect(answer.text).toContain(`next: krudo change lint ${dirty}`)
    expect(answer.text).toContain(`next: krudo change review ${id}`)
  })
})

// ---------------------------------------------------------------------------
// change review
// ---------------------------------------------------------------------------

describe('krudo change review', () => {
  const elsewhere = () => ({ path: 'internal/app/app.go', line: 3, severity: 'error' as const, text: 'Elsewhere.' })
  const opened = async (options: Parameters<typeof repo>[1] = {}) => {
    const { root } = repo({}, options)
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open } = made({ ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)
    expect(answer.exit).toBe(0)
    return { root, id: answer.result.change }
  }

  it('a scripted Summarizer and Reviewer write summary.md and the review; the prompts carry the diff, the design, the blocking checks and the changed lines; their skills when bound', async () => {
    const { root, id } = await opened({
      config: "export default { runners: [], skills: { summarize: 'how-to-summarize', review: 'how-to-review' } }\n"
    })
    write(
      root,
      'krudo/skills/how-to-summarize/SKILL.md',
      '---\nname: how-to-summarize\ndescription: How to summarise here.\n---\nLead with the shopper.\n'
    )
    write(
      root,
      'krudo/skills/how-to-review/SKILL.md',
      '---\nname: how-to-review\ndescription: How to review here.\n---\nName the blast radius.\n'
    )
    const model = port([SUMMARY, REVIEW])
    const { review } = made({ modelPort: model })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(0)
    const head = git(root, 'rev-parse', 'HEAD')
    expect(answer.result).toMatchObject({
      change: id,
      state: 'opened',
      revision: head,
      summary: 'The domain learns to save.',
      digest: [{ path: 'internal/domain/order.go', digest: 'Declares Save.' }],
      findings: [],
      report: `krudo/changes/${id}/summary.md`
    })
    expect(answer.result.gates.find((g) => g.gate === 'review')?.status).toBe('clean')
    expect(readRun(root, id)?.review).toMatchObject({ revision: head, summary: 'The domain learns to save.' })
    expect(readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')).toContain('# Change ' + id + ': branch:feat')
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'reviewed'])
    // Two model calls, in order: the summary, then the review.
    expect(model.prompts).toHaveLength(2)
    for (const word of [
      'Lead with the shopper.',
      'branch:feat',
      '+func Save(key string) error {',
      'Let the domain save',
      '## The design it is linked to'
    ]) {
      expect(model.prompts[0], word).toContain(word)
    }
    for (const word of [
      'Name the blast radius.',
      'Save(key string): Promise<void>',
      '+func Save(key string) error {',
      'Every blocking check is clean.',
      '3-5'
    ]) {
      expect(model.prompts[1], word).toContain(word)
    }
    expect(answer.text).toContain('change c_')
    expect(answer.text).toContain('The domain learns to save.')
  })

  it('with --delivers the Reviewer is held to the delivered tasks alone: the prompt lists T1 and its interface, and no other task', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveNineTaskDesign(root)
    const { open } = made({ ask: serving() })
    const id = (
      await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'], root)
    ).result.change
    const model = port([SUMMARY, REVIEW])
    const { review } = made({ modelPort: model, ask: serving() })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(model.prompts).toHaveLength(2)
    const reviewer = model.prompts[1]!
    // The design the Reviewer is held to holds the delivered task and its interface, and nothing else.
    expect(reviewer).toContain('### Interface Save (internal/domain/order.go')
    expect(reviewer).toContain('- T1 Save: internal/domain/order.go')
    for (const absent of ['Next2', 'Next9', '### Interface Next', '- T2 ', '- T9 ']) {
      expect(reviewer, absent).not.toContain(absent)
    }
    // The summary says what the change delivers.
    expect(readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')).toContain('Delivers: T1')
  })

  const agreeRules = (root: string, options: { rules?: boolean } = {}): void => {
    if (options.rules !== false) {
      saveDesignRules(root, 'd_0123456789ab', [
        { id: 'R1', text: 'Save rejects an empty key.' },
        { id: 'R2', text: 'Errors carry a code.' }
      ])
    }
    recordDesign(root, 'd_0123456789ab', {
      at: '2026-12-23T10:30:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'rules agreed',
      targets: []
    })
  }

  it('with the linked design\u2019s rules agreed, the Reviewer is asked to answer each, and the verdicts are kept in the review', async () => {
    const { root, id } = await opened()
    agreeRules(root)
    const verdicts = [
      { id: 'R1', kept: true, evidence: 'internal/domain/order.go:4 the change keeps the rule' },
      { id: 'R2', kept: true, evidence: 'internal/domain/order.go:3 the change keeps the rule' }
    ]
    const model = port([SUMMARY, { findings: [], ruleVerdicts: verdicts }])
    const { review } = made({ modelPort: model })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    // The prompt carries the agreed rules, each with its id and text.
    expect(model.prompts[1]).toContain('## Rules to verify')
    expect(model.prompts[1]).toContain('- R1: Save rejects an empty key.')
    expect(model.prompts[1]).toContain('- R2: Errors carry a code.')
    // The review keeps what the Reviewer answered about each.
    expect(readRun(root, id)?.review).toMatchObject({ ruleVerdicts: verdicts })
  })

  it('with the design linked but its rules never agreed, the prompt has no rules section and the review carries no verdicts', async () => {
    const { root, id } = await opened()
    const model = port([SUMMARY, REVIEW])
    const { review } = made({ modelPort: model })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(0)
    expect(model.prompts[1]).not.toContain('## Rules to verify')
    const saved = readRun(root, id)?.review
    expect(saved !== undefined && 'ruleVerdicts' in saved).toBe(false)
  })

  it('with the rules agreed but rules.yaml absent, the Reviewer sees no rules: the file holds none', async () => {
    const { root, id } = await opened()
    agreeRules(root, { rules: false })
    const model = port([SUMMARY, REVIEW])
    const { review } = made({ modelPort: model })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(0)
    expect(model.prompts[1]).not.toContain('## Rules to verify')
    const saved = readRun(root, id)?.review
    expect(saved !== undefined && 'ruleVerdicts' in saved).toBe(false)
  })

  it('a Reviewer that answers no rule while rules were agreed is refused: the review ends refused with its reasons', async () => {
    const { root, id } = await opened()
    agreeRules(root)
    const { review } = made({ modelPort: port([SUMMARY, REVIEW, REVIEW, REVIEW]) })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics[0]).toMatch(/^krudo: the review was refused \(3 attempts\): the Reviewer\n  - /)
    expect(answer.diagnostics.join('\n')).toContain('no verdict for rule "R1"')
    expect(answer.diagnostics.join('\n')).toContain('no verdict for rule "R2"')
    expect(readRun(root, id)?.review).toBeUndefined()
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
  })

  it('a finding off the diff refuses the review: exit 1, the reasons named, the last review stays', async () => {
    const { root, id } = await opened()
    const good = made({ modelPort: port([SUMMARY, REVIEW]) })
    expect((await good.review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    const before = readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')
    const elsewhere = { path: 'internal/app/app.go', line: 3, severity: 'error' as const, text: 'Elsewhere.' }
    const { review } = made({
      modelPort: port([
        SUMMARY,
        { findings: [elsewhere] },
        SUMMARY,
        { findings: [elsewhere] },
        SUMMARY,
        { findings: [elsewhere] }
      ])
    })
    const refused = await review.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    expect(refused.diagnostics[0]).toMatch(/^krudo: the review was refused \(3 attempts\): the Reviewer\n  - /)
    expect(refused.diagnostics.join('\n')).toContain('"internal/app/app.go" is not a file of the diff')
    expect(readRun(root, id)?.review?.summary).toBe('The domain learns to save.')
    expect(readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')).toBe(before)
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'reviewed'])
  })

  const refusedThreeTimes = (): ReturnType<typeof made> =>
    made({
      modelPort: port([
        SUMMARY,
        { findings: [elsewhere()] },
        SUMMARY,
        { findings: [elsewhere()] },
        SUMMARY,
        { findings: [elsewhere()] }
      ])
    })

  it('with no model the review cannot run: exit 1, the text says no answer came, next names the retry and the config, no report is claimed, and no summary is written', async () => {
    const { root, id } = await opened()
    const { review } = made({ modelPort: failing() })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toMatch(
      /^krudo: the review could not run: the Summarizer got no answer it could read \(1 attempt\)\n  - /m
    )
    expect(answer.diagnostics.join('\n')).toContain('no model is configured')
    expect(answer.diagnostics.join('\n')).not.toContain('the review was refused')
    expect(answer.result.next).toBe(
      `krudo change review ${id} again; krudo setup config ai:show shows the model and its key`
    )
    expect(answer.result.report).toBe('')
    expect(existsSync(join(changeDir(root, id), 'summary.md'))).toBe(false)
  })

  it('when the Reviewer refuses a change that has no review, the Summarizer’s answer is kept and marked as no review', async () => {
    const { root, id } = await opened()
    const answer = await refusedThreeTimes().review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics[0]).toMatch(/^krudo: the review was refused \(3 attempts\): the Reviewer\n  - /)
    expect(answer.result.next).toBe(`krudo change review ${id}`)
    expect(answer.result.report).toBe('')
    expect(answer.result.summary).toBe('The domain learns to save.')
    expect(answer.result.digest).toEqual([{ path: 'internal/domain/order.go', digest: 'Declares Save.' }])
    expect(answer.result.effort).toMatchObject({ summarizer: { attempts: 1 }, reviewer: { attempts: 3 } })
    expect(readRun(root, id)?.review).toBeUndefined()
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
    const summaryMd = readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')
    expect(summaryMd).toContain('The domain learns to save.')
    expect(summaryMd).toContain(
      '**The review did not finish.** This is not a review: krudo change agree waits for one. The Reviewer refused (3 attempts):'
    )
    expect(summaryMd).toContain('\n  - "internal/app/app.go" is not a file of the diff')
    expect(summaryMd).toContain('the Reviewer 3 times')
    expect(summaryMd).not.toContain('Reviewed at')
  })

  it('when the Reviewer refuses and the change has a review, the last one and its summary.md stay', async () => {
    const { root, id } = await opened()
    const refused = refusedThreeTimes()
    expect((await refused.review.run(['--json', '--root', root, id], root)).exit).toBe(1)
    const unfinished = readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')
    expect(unfinished).toContain('did not finish')
    expect(
      (await made({ modelPort: port([SUMMARY, REVIEW]) }).review.run(['--json', '--root', root, id], root)).exit
    ).toBe(0)
    const reviewed = readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')
    expect(reviewed).not.toBe(unfinished)
    expect((await refusedThreeTimes().review.run(['--json', '--root', root, id], root)).exit).toBe(1)
    expect(readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')).toBe(reviewed)
    expect(readRun(root, id)?.review?.summary).toBe('The domain learns to save.')
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'reviewed'])
  })

  it('the review records how many times each role was asked and how long each took', async () => {
    const { root, id } = await opened()
    const { review } = made({ modelPort: port([SUMMARY, REVIEW]) })
    let now = 1_700_000_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 2500))
    try {
      const answer = await review.run(['--json', '--root', root, id], root)
      expect(answer.exit).toBe(0)
      expect(answer.result.effort).toMatchObject({ summarizer: { attempts: 1 }, reviewer: { attempts: 1 } })
      const { summarizer, reviewer } = answer.result.effort!
      expect(summarizer!.seconds).toBe(3)
      expect(reviewer!.seconds).toBe(3)
      expect(readRun(root, id)?.review?.effort).toEqual(answer.result.effort)
      expect(readFileSync(join(changeDir(root, id), 'summary.md'), 'utf8')).toContain(
        'The Summarizer was asked 1 time in 3 s; the Reviewer 1 time in 3 s.'
      )
    } finally {
      clock.mockRestore()
    }
  })

  it('a head the repository does not hold refuses the review before any model is asked', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    const { open } = made({ gh: ghFor(root) })
    const opened_ = await open.run(['--json', '--root', root, 'pr:12'], root)
    expect(opened_.exit).toBe(0)
    // The pull request moves to a head this repository does not have.
    const moved = made({
      gh: async (args) =>
        args[1] === 'view'
          ? {
              ok: true,
              stdout: JSON.stringify({
                number: 12,
                title: 't',
                url: 'u',
                state: 'OPEN',
                baseRefName: 'main',
                headRefName: 'feat',
                baseRefOid: git(root, 'rev-parse', 'main'),
                headRefOid: 'f'.repeat(40)
              })
            }
          : { ok: true, stdout: '' },
      modelPort: port([SUMMARY, REVIEW])
    })
    const answer = await moved.review.run(['--json', '--root', root, opened_.result.change], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('cannot be read')
    expect(existsSync(join(changeDir(root, opened_.result.change), 'summary.md'))).toBe(false)
  })

  it('an advisory finding makes the exit 1; the finding is in the answer with its anchor', async () => {
    const { root, id } = await opened()
    const finding = {
      path: 'internal/domain/order.go',
      line: 4,
      severity: 'warning' as const,
      text: 'Save returns nil for now.'
    }
    const { review } = made({ modelPort: port([SUMMARY, { findings: [finding] }]) })
    const answer = await review.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(answer.result.findings).toEqual([finding])
    expect(answer.text).toContain('internal/domain/order.go:4')
    expect(answer.text).toContain('Save returns nil for now.')
  })
})

// ---------------------------------------------------------------------------
// change ask
// ---------------------------------------------------------------------------

describe('krudo change ask', () => {
  const opened = async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open } = made({ ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)
    return { root, id: answer.result.change }
  }

  it('a scripted Explainer answers with its relation to the contract and citations that resolve; nothing is written', async () => {
    const { root, id } = await opened()
    const model = port([ANSWER])
    const { ask } = made({ modelPort: model })
    const before = [...readdirSync(changeDir(root, id))].map((f) => readFileSync(join(changeDir(root, id), f), 'utf8'))
    const answer = await ask.run(
      ['--json', '--root', root, id, 'Does Save reject an empty key?', '--at', 'internal/domain/order.go:3-5'],
      root
    )
    expect(answer.exit).toBe(0)
    expect(answer.result).toMatchObject({
      change: id,
      state: 'opened',
      revision: git(root, 'rev-parse', 'HEAD'),
      question: 'Does Save reject an empty key?',
      at: { path: 'internal/domain/order.go', from: 3, to: 5 },
      quote: 'func Save(key string) error {\n\treturn nil\n}',
      relation: 'conflicts',
      answer: 'Save returns nil for every key.',
      citations: [{ path: 'internal/domain/order.go', line: 3 }],
      contract: { design: 'd_0123456789ab' },
      report: ''
    })
    expect(answer.result.sources).toEqual([
      {
        source: 'git',
        query: 'lines 3-5 of internal/domain/order.go',
        revision: git(root, 'rev-parse', 'HEAD'),
        digest: expect.stringMatching(/^[0-9a-f]{64}$/)
      }
    ])
    expect(
      [...readdirSync(changeDir(root, id))].map((f) => readFileSync(join(changeDir(root, id), f), 'utf8'))
    ).toEqual(before)
    expect(model.prompts[0]).toContain('Does Save reject an empty key?')
    expect(model.prompts[0]).toContain('internal/domain/order.go:3-5')
    expect(model.prompts[0]).toContain('Save(key string): Promise<void>')
    expect(model.prompts[0]).toContain('+func Save')
  })

  it('with --delivers the Explainer is held to the delivered tasks alone: the prompt lists the delivered interface, and no other', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveNineTaskDesign(root)
    const { open } = made({ ask: serving() })
    const id = (
      await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'], root)
    ).result.change
    const model = port([ANSWER])
    const { ask } = made({ modelPort: model, ask: serving() })
    const answer = await ask.run(
      ['--json', '--root', root, id, 'Does Save reject an empty key?', '--at', 'internal/domain/order.go:3-5'],
      root
    )
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(model.prompts).toHaveLength(1)
    const explainer = model.prompts[0]!
    // The design the Explainer is held to holds the delivered task's interface, and nothing else.
    expect(explainer).toContain('### Interface Save (internal/domain/order.go')
    for (const absent of ['Next2', 'Next9', '### Interface Next']) {
      expect(explainer, absent).not.toContain(absent)
    }
  })

  it('without --delivers the Explainer answers from every interface of the design, as it always did', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveNineTaskDesign(root)
    const { open } = made({ ask: serving() })
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    const model = port([ANSWER])
    const { ask } = made({ modelPort: model, ask: serving() })
    const answer = await ask.run(
      ['--json', '--root', root, id, 'Does Save reject an empty key?', '--at', 'internal/domain/order.go:3-5'],
      root
    )
    expect(answer.exit, answer.diagnostics.join('\n')).toBe(0)
    expect(model.prompts).toHaveLength(1)
    const explainer = model.prompts[0]!
    // Without delivers, every interface of the design is the contract, as it always was.
    expect(explainer).toContain('### Interface Save')
    expect(explainer).toContain('### Interface Next2')
    expect(explainer).toContain('### Interface Next9')
  })

  it('usage, each exit 2: no --at, an --at that is not path:lines, a file outside the diff, a line past the end, a change that links no design and no brief', async () => {
    const { root, id } = await opened()
    const { ask } = made({ modelPort: port([ANSWER]) })
    const cases: ReadonlyArray<ReadonlyArray<string>> = [
      [id, 'Why?'],
      [id, 'Why?', '--at', 'internal/domain/order.go'],
      [id, 'Why?', '--at', 'internal/domain/order.go:0'],
      [id, 'Why?', '--at', 'internal/domain/order.go:5-3'],
      [id, 'Why?', '--at', 'internal/domain/order.go:3-99'],
      [id, 'Why?', '--at', 'internal/app/app.go:1'],
      [id, 'Why?', '--at', 'internal/domain/order.go:1', 'and', 'more']
    ]
    for (const args of cases) {
      const answer = await ask.run(['--json', '--root', root, ...args], root)
      expect(answer.exit, args.join(' ')).toBe(2)
    }
    const unlinked = repo()
    change(unlinked.root, { 'internal/domain/order.go': SAVES })
    const plain = await made().open.run(['--json', '--root', unlinked.root, 'branch:feat'], unlinked.root)
    const answer = await ask.run(
      ['--json', '--root', unlinked.root, plain.result.change, 'Why?', '--at', 'internal/domain/order.go:3'],
      unlinked.root
    )
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('links no design and no brief')
  })

  it('a citation outside the diff refuses the answer; with no model it is refused too', async () => {
    const { root, id } = await opened()
    const bad = { ...ANSWER, citations: [{ path: 'internal/app/app.go', line: 3 }] }
    const { ask } = made({ modelPort: port([bad, bad, bad]) })
    const answer = await ask.run(['--json', '--root', root, id, 'Why?', '--at', 'internal/domain/order.go:3'], root)
    expect(answer.exit).toBe(1)
    expect(answer.diagnostics.join('\n')).toContain('the answer was refused (3 attempts)')
    expect(answer.diagnostics.join('\n')).toContain('"internal/app/app.go" is not a file of the diff')
    const none = await made({ modelPort: failing() }).ask.run(
      ['--json', '--root', root, id, 'Why?', '--at', 'internal/domain/order.go:3'],
      root
    )
    expect(none.exit).toBe(1)
    expect(none.diagnostics.join('\n')).toContain('no model is configured')
  })
})

// ---------------------------------------------------------------------------
// change agree and change reject
// ---------------------------------------------------------------------------

describe('krudo change agree and krudo change reject', () => {
  const opened = async (files: Record<string, string | null> = { 'internal/domain/order.go': SAVES }) => {
    const { root } = repo()
    change(root, files)
    const { open } = made({ ask: serving() })
    const answer = await open.run(['--json', '--root', root, 'branch:feat'], root)
    return { root, id: answer.result.change }
  }
  const reviewed = async (): Promise<{ root: string; id: string }> => {
    const { root, id } = await opened()
    const { review } = made({ modelPort: port([SUMMARY, REVIEW]) })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    return { root, id }
  }
  const deciding = () => made({ modelPort: failing() })

  it('C9: refused with no review at the head, with an open finding, and the refusal is recorded; no model is called', async () => {
    const { root, id } = await opened({ 'internal/domain/bad.go': STORAGE_IMPORT })
    const model = failing()
    const { agree } = made({ modelPort: model })
    const answer = await agree.run(['--json', '--root', root, id], root)
    expect(answer.exit).toBe(1)
    expect(model.count()).toBe(0)
    expect(answer.result).toMatchObject({ change: id, agreed: false, state: 'opened' })
    expect(answer.result.items.map((item) => [item.n, item.gate, item.kind])).toEqual([
      [1, 'rules', 'finding'],
      [2, 'review', 'unverified']
    ])
    expect(decisionsOf(root, id).map((d) => [d.decision, d.reason, d.targets])).toEqual([
      ['opened', undefined, ['branch:feat']],
      [
        'agree refused',
        expect.stringContaining('imports internal/storage'),
        expect.arrayContaining(['rules:domain/internal/storage:internal/domain/bad.go:internal/storage'])
      ]
    ])
    expect(answer.text).toContain('is not agreed: 2 items still open')
  })

  it('--pass <n> --reason passes an item over, once, and it is remembered; with nothing open the change is agreed and recorded', async () => {
    const { root, id } = await reviewed()
    const { agree } = deciding()
    const passed = await agree.run(
      ['--json', '--root', root, id, '--pass', '1', '--reason', 'Known: no source here'],
      root
    )
    // The review found nothing and every gate is clean: the item named does not exist.
    expect(passed.exit).toBe(2)
    expect(passed.diagnostics.join('\n')).toContain('there is no item 1')
    const noReason = await agree.run(['--json', '--root', root, id, '--pass', '1'], root)
    expect(noReason.exit).toBe(2)
    expect(noReason.diagnostics.join('\n')).toContain('--reason')
    const agreed = await agree.run(['--json', '--root', root, id], root)
    expect(agreed.exit).toBe(0)
    expect(agreed.result).toMatchObject({
      agreed: true,
      state: 'agreed',
      items: [],
      review: { revision: git(root, 'rev-parse', 'HEAD') }
    })
    expect(agreed.result.next).toContain('nothing further')
    expect(agreed.result.report).toBe(`krudo/changes/${id}/decisions.jsonl`)
    expect(readChange(root, id)).toMatchObject({ ok: true, change: { state: 'agreed' } })
    expect(decisionsOf(root, id).map((d) => [d.decision, d.actor, d.channel])).toEqual([
      ['opened', 'Kay', 'terminal'],
      ['reviewed', 'Kay', 'terminal'],
      ['agreed', 'Kay', 'terminal']
    ])
    const again = await agree.run(['--json', '--root', root, id], root)
    expect(again.exit).toBe(2)
    expect(again.diagnostics.join('\n')).toContain('already agreed')
  })

  it('an unverified check blocks too, and a pass with its reason is remembered by a later run', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    // No source is configured here, so the contract check cannot run.
    const none = { ask: scriptedAsk().ask }
    const { open } = made(none)
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    const { review, agree, lint } = made({ ...none, modelPort: port([SUMMARY, REVIEW]) })
    await review.run(['--json', '--root', root, id], root)
    const refused = await agree.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    expect(refused.result.items.map((item) => [item.n, item.gate, item.kind])).toEqual([[1, 'contract', 'unverified']])
    const passed = await agree.run(
      ['--json', '--root', root, id, '--pass', '1', '--reason', 'No source on this machine', '--root', root],
      root,
      { channel: 'agent', agreedBy: 'elicitation' }
    )
    expect(passed.exit).toBe(0)
    expect(passed.result.passed).toEqual([{ n: 1, reason: 'No source on this machine' }])
    expect(passed.result.state).toBe('agreed')
    expect(decisionsOf(root, id).map((d) => [d.decision, d.channel, d.reason, d.targets])).toEqual([
      ['opened', 'terminal', undefined, ['branch:feat']],
      ['reviewed', 'terminal', undefined, ['branch:feat']],
      [
        'agree refused',
        'terminal',
        expect.stringContaining('no source is configured'),
        ['branch:feat', 'contract:Save:unverified']
      ],
      ['passed over', 'elicitation', 'No source on this machine', ['contract:Save:unverified']],
      ['agreed', 'elicitation', undefined, ['branch:feat']]
    ])
    const later = await lint.run(['--json', '--root', root, id], root)
    expect(later.exit).toBe(0)
    expect(later.result.items[0]!.passed).toMatchObject({ reason: 'No source on this machine', by: 'Kay' })
  })

  it('a rule the review answers not kept is a rules-verdict finding, and the agreement refuses while it is open', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    saveDesignRules(root, 'd_0123456789ab', [{ id: 'R1', text: 'Save rejects an empty key.' }])
    recordDesign(root, 'd_0123456789ab', {
      at: '2026-12-23T10:30:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'rules agreed',
      targets: []
    })
    const { open } = made()
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    // The review answers the rule and keeps it not, citing a changed line: the Reviewer's gate takes the
    // verdict, and the rules-verdict gate turns it into the finding the agreement refuses over.
    const verdicts = [{ id: 'R1', kept: false, evidence: 'internal/domain/order.go:3 the change drops the rule' }]
    const { review, agree, lint } = made({ modelPort: port([SUMMARY, { findings: [], ruleVerdicts: verdicts }]) })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    const refused = await agree.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    expect(refused.result).toMatchObject({ change: id, agreed: false, state: 'opened' })
    expect(refused.result.items.map((item) => [item.n, item.gate, item.kind, item.key])).toEqual([
      [1, 'rules-verdict', 'finding', 'rules-verdict:R1']
    ])
    expect(refused.result.items[0]!.text).toBe('rule R1 is not kept: Save rejects an empty key.')
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'reviewed', 'agree refused'])
    const passed = await agree.run(
      ['--json', '--root', root, id, '--pass', '1', '--reason', 'The rule is obsolete: Save takes no key anymore'],
      root
    )
    expect(passed.exit).toBe(0)
    expect(passed.result).toMatchObject({ agreed: true, state: 'agreed' })
    const after = await lint.run(['--json', '--root', root, id], root)
    expect(after.exit).toBe(0)
    expect(after.result.items[0]!.passed).toMatchObject({
      reason: 'The rule is obsolete: Save takes no key anymore',
      by: 'Kay'
    })
  })

  it('a rule the review keeps without citing a changed line is unverified, and the agreement refuses naming it', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    saveDesignRules(root, 'd_0123456789ab', [{ id: 'R1', text: 'Save rejects an empty key.' }])
    recordDesign(root, 'd_0123456789ab', {
      at: '2026-12-23T10:30:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'rules agreed',
      targets: []
    })
    const { open } = made()
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    // A kept:true verdict wants no citation at the Reviewer's gate; the rules-verdict gate does: uncited, it is unverified.
    const verdicts = [{ id: 'R1', kept: true, evidence: 'the change plainly keeps the rule' }]
    const { review, agree } = made({ modelPort: port([SUMMARY, { findings: [], ruleVerdicts: verdicts }]) })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    const refused = await agree.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    expect(refused.result).toMatchObject({ change: id, agreed: false, state: 'opened' })
    expect(refused.result.items.map((item) => [item.n, item.gate, item.kind, item.key])).toEqual([
      [1, 'rules-verdict', 'unverified', 'rules-verdict:R1:uncited']
    ])
    expect(refused.result.items[0]!.verifiedBy).toBe(`krudo change review ${id}`)
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'reviewed', 'agree refused'])
  })

  it('two --pass/--reason pairs in one call: one reason per item, two ledger lines, one gate run', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    // No source is configured here, so the contract check cannot run; the review has not run either.
    const source = scriptedAsk()
    const { open } = made({ ask: source.ask })
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    const { agree } = made({ ask: source.ask })

    const beforeRefused = source.asked.length
    const refused = await agree.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    // The contract finding numbers first; the review check is appended last.
    expect(refused.result.items.map((item) => [item.n, item.gate, item.kind])).toEqual([
      [1, 'contract', 'unverified'],
      [2, 'review', 'unverified']
    ])
    // The refused call also runs the gates once: its ask count calibrates one run.
    const oneRun = source.asked.length - beforeRefused
    expect(oneRun).toBeGreaterThan(0)

    const before = source.asked.length
    const passed = await agree.run(
      [
        '--json',
        '--root',
        root,
        id,
        '--pass',
        '1',
        '--reason',
        'No source on this machine',
        '--pass',
        '2',
        '--reason',
        'Review is stale'
      ],
      root
    )
    expect(passed.exit, JSON.stringify(passed.diagnostics)).toBe(0)
    expect(passed.result.agreed).toBe(true)
    expect(passed.result.passed).toEqual([
      { n: 1, reason: 'No source on this machine' },
      { n: 2, reason: 'Review is stale' }
    ])
    expect(decisionsOf(root, id).map((d) => [d.decision, d.reason])).toEqual([
      ['opened', undefined],
      ['agree refused', expect.stringContaining('no source is configured')],
      ['passed over', 'No source on this machine'],
      ['passed over', 'Review is stale'],
      ['agreed', undefined]
    ])
    // Two items in one call, but the sources are asked for one gate run only.
    expect(source.asked.length - before).toBe(oneRun)
    expect(passed.text).toContain('No source on this machine')
    expect(passed.text).toContain('Review is stale')
  })

  it('--reason-file maps one line to each named item, in order', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const source = scriptedAsk()
    const { open } = made({ ask: source.ask })
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change

    const reasonsPath = join(root, 'reasons.txt')
    writeFileSync(reasonsPath, 'No source on this machine\nReview is stale\n')

    const { agree } = made({ ask: source.ask })
    const passed = await agree.run(['--json', '--root', root, id, '--pass', '1,2', '--reason-file', reasonsPath], root)
    expect(passed.exit, JSON.stringify(passed.diagnostics)).toBe(0)
    expect(passed.result.passed).toEqual([
      { n: 1, reason: 'No source on this machine' },
      { n: 2, reason: 'Review is stale' }
    ])
    expect(
      decisionsOf(root, id)
        .filter((d) => d.decision === 'passed over')
        .map((d) => d.reason)
    ).toEqual(['No source on this machine', 'Review is stale'])
  })

  it('an item already passed over keeps its first reason, and agreeing again stays refused', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const source = scriptedAsk()
    const { open } = made({ ask: source.ask })
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    const { agree } = made({ ask: source.ask })

    // Item 1 passes, but item 2 (the review check) is still open: not agreed.
    const first = await agree.run(['--json', '--root', root, id, '--pass', '1', '--reason', 'First real reason'], root)
    expect(first.exit).toBe(1)
    expect(first.result.passed).toEqual([{ n: 1, reason: 'First real reason' }])
    // Naming item 1 again leaves its first reason standing and writes no second line.
    const second = await agree.run(
      ['--json', '--root', root, id, '--pass', '1', '--reason', 'Second real reason'],
      root
    )
    expect(second.exit).toBe(1)
    expect(second.result.items[0]!.passed?.reason).toBe('First real reason')
    expect(
      decisionsOf(root, id)
        .filter((d) => d.decision === 'passed over')
        .map((d) => d.reason)
    ).toEqual(['First real reason'])
    // Once every item is passed the change agrees; any further agree stays refused as before.
    const final = await agree.run(
      [
        '--json',
        '--root',
        root,
        id,
        '--pass',
        '1',
        '--reason',
        'First real reason',
        '--pass',
        '2',
        '--reason',
        'Review is stale'
      ],
      root
    )
    expect(final.exit, JSON.stringify(final.diagnostics)).toBe(0)
    const again = await agree.run(['--json', '--root', root, id, '--pass', '1', '--reason', 'Once more'], root)
    expect(again.exit).toBe(2)
    expect(again.diagnostics.join('\n')).toContain('already agreed')
    expect(
      decisionsOf(root, id)
        .filter((d) => d.decision === 'passed over')
        .map((d) => d.reason)
    ).toEqual(['First real reason', 'Review is stale'])
  })

  it('a vacuous pass-over reason is refused as usage, and nothing is recorded', async () => {
    const { root, id } = await opened()
    const { agree } = deciding()
    const said = await agree.run(['--json', '--root', root, id, '--pass', '1', '--reason', 'ok'], root)
    expect(said.exit).toBe(2)
    expect(said.diagnostics.join('\n')).toContain('"ok" says nothing')
    expect(decisionsOf(root, id).filter((d) => d.decision === 'passed over')).toEqual([])
    // A three-word reason is a sentence: the batch goes through, and the batch is all or nothing.
    const sentence = await agree.run(['--json', '--root', root, id, '--pass', '1', '--reason', 'Review is stale'], root)
    expect(sentence.exit, JSON.stringify(sentence.diagnostics)).toBe(0)
    expect(sentence.result.passed).toEqual([{ n: 1, reason: 'Review is stale' }])
    expect(decisionsOf(root, id).filter((d) => d.decision === 'passed over')).toHaveLength(1)
  })

  it('usage, each exit 2: a pass with no reason, a reason with no pass, both reason forms, a missing reason file', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open } = made({ ask: scriptedAsk().ask })
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    const { agree } = made()

    const noReason = await agree.run(['--json', '--root', root, id, '--pass', '1'], root)
    expect(noReason.exit).toBe(2)
    expect(noReason.diagnostics.join('\n')).toContain('and a --reason go together')
    const noPass = await agree.run(['--json', '--root', root, id, '--reason', 'x'], root)
    expect(noPass.exit).toBe(2)
    expect(noPass.diagnostics.join('\n')).toContain('--reason goes with --pass')
    const both = await agree.run(
      ['--json', '--root', root, id, '--pass', '1', '--reason', 'a', '--reason-file', join(root, 'reasons.txt')],
      root
    )
    expect(both.exit).toBe(2)
    expect(both.diagnostics.join('\n')).toContain('give the reasons with --reason or --reason-file, not both')
    const missing = await agree.run(
      ['--json', '--root', root, id, '--pass', '1', '--reason-file', join(root, 'no-such-reasons.txt')],
      root
    )
    expect(missing.exit).toBe(2)
    expect(missing.diagnostics.join('\n')).toContain('no-such-reasons.txt')
  })

  it('agree ticks the task it delivered, and nothing else; a refused agreement ticks nothing', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveNineTaskDesign(root)
    const { open } = made({ ask: serving() })
    const id = (
      await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'], root)
    ).result.change
    const tasksText = () => readFileSync(join(root, 'krudo', 'designs', 'd_0123456789ab', 'tasks.md'), 'utf8')
    expect(tasksText()).toContain('- [ ] T1 Save')
    expect(tasksText()).toContain('- [ ] T2 Next 2')
    // Refused while the review check is open: nothing is ticked.
    const { agree } = deciding()
    const refused = await agree.run(['--json', '--root', root, id], root)
    expect(refused.exit).toBe(1)
    expect(tasksText()).toContain('- [ ] T1 Save')
    expect(designDecisionsOf(root, 'd_0123456789ab').filter((d) => d.decision === 'delivered')).toEqual([])
    // Reviewed, then agreed: T1 alone is ticked.
    const { review } = made({ modelPort: port([SUMMARY, REVIEW]), ask: serving() })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    const agreed = await agree.run(['--json', '--root', root, id], root)
    expect(agreed.exit).toBe(0)
    expect(agreed.result.agreed).toBe(true)
    expect(agreed.result.ticked).toEqual(['T1'])
    expect(agreed.text).toContain('ticked T1 in krudo/designs/d_0123456789ab/tasks.md')
    expect(tasksText()).toContain('- [x] T1 Save')
    expect(tasksText()).toContain('- [ ] T2 Next 2')
    expect(tasksText()).toContain('- [ ] T9 Next 9')
    const delivered = designDecisionsOf(root, 'd_0123456789ab').filter((d) => d.decision === 'delivered')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({ targets: ['T1'], reason: `change ${id}` })
    // A change that delivers nothing ticks nothing: its agreement leaves the checklist as it stands.
    const other = (await open.run(['--json', '--root', root, 'branch:feat'], root)).result.change
    const { review: review2, agree: agree2 } = made({ modelPort: port([SUMMARY, REVIEW]) })
    expect((await review2.run(['--json', '--root', root, other], root)).exit).toBe(0)
    const plain = await agree2.run(['--json', '--root', root, other], root)
    expect(plain.exit).toBe(0)
    expect(plain.result.ticked).toBeUndefined()
    expect(plain.result.tickError).toBeUndefined()
    expect(plain.text).not.toContain('ticked')
    expect(tasksText().split('- [x] T1 Save')).toHaveLength(2)
    expect(tasksText()).toContain('- [ ] T2 Next 2')
    expect(designDecisionsOf(root, 'd_0123456789ab').filter((d) => d.decision === 'delivered')).toHaveLength(1)
  })

  it('a change linked to a design that delivers none of its tasks ticks nothing: the checklist keeps every box open', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveTheDesign(root)
    const { open } = made({ ask: serving() })
    const id = (await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab'], root)).result
      .change
    const tasksText = () => readFileSync(join(root, 'krudo', 'designs', 'd_0123456789ab', 'tasks.md'), 'utf8')
    expect(tasksText()).toContain('- [ ] T1 Save')
    const { review, agree } = made({ modelPort: port([SUMMARY, REVIEW]), ask: serving() })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    const agreed = await agree.run(['--json', '--root', root, id], root)
    expect(agreed.exit).toBe(0)
    expect(agreed.result.agreed).toBe(true)
    expect(agreed.result.ticked).toBeUndefined()
    expect(agreed.result.tickError).toBeUndefined()
    expect(tasksText()).toContain('- [ ] T1 Save')
    expect(tasksText()).not.toContain('- [x]')
  })

  it('a delivered task the design no longer has is reported, and the agreement stands (exit 0, the record agreed)', async () => {
    const { root } = repo({ 'internal/domain/t2.go': SAVES }, { claims: false })
    // The diff holds krudo's own records alone, which are never drift, and none of the
    // linked design's own record files: those the scope gate names as tampered (B1), so
    // the records are written after the commit and never staged. Taking the delivered
    // task out of the design cannot block the agreement itself.
    change(root, { 'krudo/evidence/latest.json': '{}\n' })
    saveNineTaskDesign(root)
    const answers = scriptedAsk({ 'implementations Next2': located('internal/domain/t2.go', 3) })
    const { open } = made({ ask: answers.ask })
    const opened = await open.run(
      ['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T2'],
      root
    )
    const id = opened.result.change
    expect(opened.result.gates.map((g) => [g.gate, g.status])).toEqual([
      ['rules', 'clean'],
      ['guard', 'clean'],
      ['scope', 'clean'],
      ['contract', 'finding'],
      ['claims', 'not-linked']
    ])
    const recordSummary = {
      summary: 'The records the diff holds move.',
      files: [{ path: 'krudo/evidence/latest.json', digest: 'The records the diff holds.' }]
    }
    const { review, agree } = made({ modelPort: port([recordSummary, REVIEW]), ask: answers.ask })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(1)
    // The design loses T2 before the agreement: the record names a task that is gone.
    const read = readDesign(root, 'd_0123456789ab')
    if (!read.ok) throw new Error(read.message)
    saveDesign(root, {
      ...read.design,
      phases: [{ name: 'All', goal: '', tasks: read.design.phases[0]!.tasks.filter((task) => task.id !== 'T2') }]
    })
    const agreed = await agree.run(['--json', '--root', root, id], root)
    // The tick is reported, never thrown, and the agreement is on the record: exit 0.
    expect(agreed.exit).toBe(0)
    expect(agreed.result.agreed).toBe(true)
    expect(agreed.result.ticked).toBeUndefined()
    expect(agreed.result.tickError).toContain('T2 is not a task of design d_0123456789ab')
    // A task the design no longer has has nothing to tick by hand: the message stands alone.
    expect(agreed.result.tickError).not.toContain('by hand')
    expect(agreed.text).toContain('the tasks were not ticked')
    expect(agreed.diagnostics.join('\n')).toContain('T2 is not a task of design d_0123456789ab')
    expect(readChange(root, id)).toMatchObject({ ok: true, change: { state: 'agreed' } })
    const tasks = readFileSync(join(root, 'krudo', 'designs', 'd_0123456789ab', 'tasks.md'), 'utf8')
    expect(tasks).not.toContain('- [x]')
  })

  it('an unwritable tasks.md is reported, not thrown: the agreement stands and the answer names the file', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    saveNineTaskDesign(root)
    const { open } = made({ ask: serving() })
    const id = (
      await open.run(['--json', '--root', root, 'branch:feat', '--design', 'd_0123456789ab', '--delivers', 'T1'], root)
    ).result.change
    const { review, agree } = made({
      modelPort: port([SUMMARY, REVIEW]),
      ask: serving(),
      tickFn: () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
    })
    expect((await review.run(['--json', '--root', root, id], root)).exit).toBe(0)
    const agreed = await agree.run(['--json', '--root', root, id], root)
    expect(agreed.exit).toBe(0)
    expect(agreed.result.agreed).toBe(true)
    expect(agreed.result.ticked).toBeUndefined()
    expect(agreed.result.tickError).toContain('krudo/designs/d_0123456789ab/tasks.md')
    expect(agreed.text).toContain('the tasks were not ticked')
    expect(agreed.diagnostics.join('\n')).toContain('krudo/designs/d_0123456789ab/tasks.md')
    expect(readFileSync(join(root, 'krudo', 'designs', 'd_0123456789ab', 'tasks.md'), 'utf8')).toContain(
      '- [ ] T1 Save'
    )
    expect(readChange(root, id)).toMatchObject({ ok: true, change: { state: 'agreed' } })
  })

  it('an agent asking about a change that is not there gets the usage error, for both decisions: the record is checked before the gate (R9)', async () => {
    const { root } = repo()
    const { agree, reject } = deciding()
    const answers = [
      await agree.run(['--json', '--root', root, 'c_0123456789ab'], root, { channel: 'agent' }),
      await reject.run(['--json', '--root', root, 'c_0123456789ab', '--reason', 'Not yet.'], root, {
        channel: 'agent'
      })
    ]
    for (const agent of answers) {
      expect(agent.exit).toBe(2)
      expect(agent.diagnostics.join('\n')).toContain('no change c_0123456789ab')
      expect(agent.result).not.toMatchObject({ blocked: true })
    }
  })

  it('an agent asking to post a decision on a change whose target is not a pull request gets the usage error before the gate, and nothing is written', async () => {
    const { root, id } = await opened()
    const { agree, reject } = deciding()
    const answers = [
      await agree.run(['--json', '--root', root, id, '--post'], root, { channel: 'agent' }),
      await reject.run(['--json', '--root', root, id, '--reason', 'Not yet.', '--post'], root, {
        channel: 'agent'
      })
    ]
    for (const agent of answers) {
      expect(agent.exit).toBe(2)
      expect(agent.diagnostics.join('\n')).toContain('--post needs a pull request: the target is branch:feat')
      expect(agent.result).not.toMatchObject({ blocked: true })
    }
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
  })

  it('--agent disqualifies the caller under R9 from a clean context, and nothing is recorded; without it the same call is only the usual refusal', async () => {
    const { root, id } = await opened()
    const { agree } = deciding()
    const agent = await agree.run(['--json', '--root', root, id, '--agent'], root)
    expect(agent.exit).toBe(1)
    expect(agent.result).toMatchObject({ blocked: true, next: AGENT_AGREE_NEXT })
    expect(agent.result.next).toContain('--agent')
    expect(agent.diagnostics.join('\n')).toContain('--agent')
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened'])
    // The same target without --agent from the same clean context is not blocked: it is refused by the gates.
    const user = await agree.run(['--json', '--root', root, id], root)
    expect(user.exit).toBe(1)
    expect(user.result).toMatchObject({ agreed: false, state: 'opened' })
    expect(user.result.blocked).toBeUndefined()
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'agree refused'])
  })

  it('change reject needs a reason, records it, and a rejected change can be agreed once its author addressed it', async () => {
    const { root, id } = await reviewed()
    const { reject, agree } = deciding()
    const noReason = await reject.run(['--json', '--root', root, id], root)
    expect(noReason.exit).toBe(2)
    expect(noReason.diagnostics.join('\n')).toContain('--reason')
    const rejected = await reject.run(['--json', '--root', root, id, '--reason', 'Save returns nil.'], root)
    expect(rejected.exit).toBe(0)
    expect(rejected.result).toMatchObject({
      change: id,
      state: 'rejected',
      reason: 'Save returns nil.',
      posted: undefined,
      report: `krudo/changes/${id}/decisions.jsonl`
    })
    expect(readChange(root, id)).toMatchObject({ ok: true, change: { state: 'rejected' } })
    expect(decisionsOf(root, id).map((d) => [d.decision, d.reason])).toEqual([
      ['opened', undefined],
      ['reviewed', undefined],
      ['rejected', 'Save returns nil.']
    ])
    const agreed = await agree.run(['--json', '--root', root, id], root)
    expect(agreed.exit).toBe(0)
    expect(agreed.result.state).toBe('agreed')
  })

  it('--post needs a pull request: on a branch it is usage and nothing is decided; on a closed pull request it is usage', async () => {
    const { root, id } = await reviewed()
    const { agree } = deciding()
    const onBranch = await agree.run(['--json', '--root', root, id, '--post'], root)
    expect(onBranch.exit).toBe(2)
    expect(onBranch.diagnostics.join('\n')).toContain('--post needs a pull request')
    expect(readChange(root, id)).toMatchObject({ ok: true, change: { state: 'opened' } })
    expect(decisionsOf(root, id).map((d) => d.decision)).toEqual(['opened', 'reviewed'])
    const { open } = made({ gh: ghFor(root) })
    const pr = (await open.run(['--json', '--root', root, 'pr:12'], root)).result.change
    const closed = made({
      gh: async (args) =>
        args[1] === 'view'
          ? {
              ok: true,
              stdout: JSON.stringify({
                number: 12,
                title: 't',
                url: 'u',
                state: 'MERGED',
                baseRefName: 'main',
                headRefName: 'feat',
                baseRefOid: git(root, 'rev-parse', 'main'),
                headRefOid: git(root, 'rev-parse', 'feat')
              })
            }
          : { ok: true, stdout: '' }
    })
    const onMerged = await closed.agree.run(['--json', '--root', root, pr, '--post'], root)
    expect(onMerged.exit).toBe(2)
    expect(onMerged.diagnostics.join('\n')).toContain('MERGED')
  })

  it('--post sends the decision to the pull request through gh; when gh fails the decision stands, posted is false and the exit is 1', async () => {
    const { root } = repo()
    change(root, { 'internal/domain/order.go': SAVES })
    const gh = ghFor(root)
    const { open, review, agree, reject } = made({ gh, modelPort: port([SUMMARY, REVIEW, SUMMARY, REVIEW]) })
    const first = (await open.run(['--json', '--root', root, 'pr:12'], root)).result.change
    await review.run(['--json', '--root', root, first], root)
    const approved = await agree.run(['--json', '--root', root, first, '--post'], root)
    expect(approved.exit).toBe(0)
    expect(approved.result.posted).toBe(true)
    const head = git(root, 'rev-parse', 'HEAD')
    expect(gh.calls.at(-1)?.slice(0, 4)).toEqual(['pr', 'review', '12', '--approve'])
    expect(gh.calls.at(-1)?.at(4)).toBe('--body')
    expect(String(gh.calls.at(-1)?.at(5))).toContain(`krudo change ${first}`)
    expect(decisionsOf(root, first).map((d) => [d.decision, d.reason, d.targets])).toEqual([
      ['opened', undefined, ['pr:12']],
      ['reviewed', undefined, ['pr:12']],
      ['agreed', undefined, ['pr:12']],
      ['posted', 'approve', ['pr:12']]
    ])
    const second = (await open.run(['--json', '--root', root, 'pr:12'], root)).result.change
    const rejected = await reject.run(
      ['--json', '--root', root, second, '--reason', 'Save returns nil.', '--post'],
      root
    )
    expect(rejected.exit).toBe(0)
    expect(rejected.result.posted).toBe(true)
    expect(gh.calls.at(-1)?.slice(0, 5)).toEqual(['pr', 'review', '12', '--request-changes', '--body'])
    expect(gh.calls.at(-1)?.at(5)).toBe('Save returns nil.')
    expect(decisionsOf(root, second).map((d) => [d.decision, d.reason])).toEqual([
      ['opened', undefined],
      ['rejected', 'Save returns nil.'],
      ['posted', 'request-changes']
    ])
    // gh fails: the decision is on the record, and the answer says it did not reach GitHub.
    const broken = made({
      gh: async (args) =>
        args[1] === 'view'
          ? {
              ok: true,
              stdout: JSON.stringify({
                number: 12,
                title: 't',
                url: 'u',
                state: 'OPEN',
                baseRefName: 'main',
                headRefName: 'feat',
                baseRefOid: git(root, 'rev-parse', 'main'),
                headRefOid: head
              })
            }
          : { ok: false, message: 'gh: no login' }
    })
    const third = (await broken.open.run(['--json', '--root', root, 'pr:12'], root)).result.change
    const notPosted = await broken.reject.run(
      ['--json', '--root', root, third, '--reason', 'Still nil.', '--post'],
      root
    )
    expect(notPosted.exit).toBe(1)
    expect(notPosted.result).toMatchObject({
      state: 'rejected',
      reason: 'Still nil.',
      posted: false,
      postError: 'gh: no login'
    })
    expect(decisionsOf(root, third).map((d) => d.decision)).toEqual(['opened', 'rejected'])
  })

  it('an unknown id, a pass naming nothing, and a part after the id are usage', async () => {
    const { root, id } = await reviewed()
    const { agree, reject } = deciding()
    expect((await agree.run(['--json', '--root', root, 'c_000000000000'], root)).exit).toBe(2)
    expect(
      (await agree.run(['--json', '--root', root, id, '--pass', '9', '--reason', 'No source on this machine'], root))
        .exit
    ).toBe(2)
    expect((await reject.run(['--json', '--root', root, 'nope', '--reason', 'r'], root)).exit).toBe(2)
    expect((await reject.run(['--json', '--root', root, id, 'extra', '--reason', 'r'], root)).exit).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Registered: the registry, the dispatch, the help
// ---------------------------------------------------------------------------

describe('the change commands are registered', () => {
  it('the registry names the seven verbs, and each is the one change.ts exports', () => {
    expect([
      registry['change_open'],
      registry['change_list'],
      registry['change_lint'],
      registry['change_review'],
      registry['change_ask'],
      registry['change_agree'],
      registry['change_reject']
    ]).toEqual([
      changeVerbs.open,
      changeVerbs.list,
      changeVerbs.lint,
      changeVerbs.review,
      changeVerbs.ask,
      changeVerbs.agree,
      changeVerbs.reject
    ])
    expect(commands.map((command) => command.name)).toEqual(
      expect.arrayContaining([
        'change open',
        'change list',
        'change lint',
        'change review',
        'change ask',
        'change agree',
        'change reject'
      ])
    )
  })

  it('krudo change shows its group help naming every verb; each --help exits 0 and says what it does', async () => {
    const outs: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((t: string | Uint8Array) => {
      outs.push(String(t))
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const cwd = repo().root
    expect(await main(['change'], cwd)).toBe(0)
    for (const word of [
      'change open',
      'change list',
      'change lint',
      'change review',
      'change ask',
      'change agree',
      'change reject',
      'Only the user'
    ]) {
      expect(outs[0], word).toContain(word)
    }
    for (const [name, verb] of [
      ['open', 'No model is called'],
      ['list', 'No model is called'],
      ['lint', 'No model is called'],
      ['review', 'Calls the model'],
      ['ask', 'Calls the model'],
      ['agree', 'Only the user agrees'],
      ['reject', 'Only the user rejects']
    ] as const) {
      outs.length = 0
      expect(await main(['change', name, '--help'], cwd), name).toBe(0)
      expect(outs.join(''), name).toContain(verb)
      expect(outs.join(''), name).toContain('Exit codes')
    }
    expect(await main(['--help'], cwd)).toBe(0)
    expect(outs.join('')).toContain('krudo change open')
  })
})
