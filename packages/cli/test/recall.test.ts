import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commands, main, verbs } from '../src/index.js'
import { record, saveDesign, saveGateRun } from '../src/designstore.js'
import { record as recordChange, saveRun as saveChangeRun, saveTarget } from '../src/changestore.js'
import { recallSearch, recallSearchVerb, type RecallHit, type RecallResult } from '../src/recall.js'

// ---------------------------------------------------------------------------
// A krudo root with one brief, its report card, and a memory file holding a lesson
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const memoryEntity = (kind: string, name: string, text: string, tags: ReadonlyArray<string> = []): string =>
  JSON.stringify({
    type: 'entity',
    name: `krudo-${kind}/1700000000000-1-abcd/[${tags.join(',')}]`,
    entityType: `krudo-${kind}`,
    observations: [text]
  })

/** A krudo root: `krudo.config.ts` makes it one. Its memory file is found through `KRUDO_MEMORY_HOME`. */
const root_ = (
  options: { readonly brief?: boolean; readonly card?: boolean; readonly memory?: boolean } = {}
): { root: string; home: string } => {
  const root = scratch('krudo-recall-')
  const home = scratch('krudo-recall-memory-')
  vi.stubEnv('KRUDO_MEMORY_HOME', home)
  writeFileSync(join(root, 'package.json'), '{ "name": "@test/shop", "type": "module" }\n')
  writeFileSync(join(root, 'krudo.config.ts'), 'export default { runners: [] }\n')
  if (options.brief !== false) {
    mkdirSync(join(root, 'krudo', 'briefs'), { recursive: true })
    writeFileSync(
      join(root, 'krudo', 'briefs', 'b_a1b2c3d4e5f6.json'),
      JSON.stringify({
        id: 'b_a1b2c3d4e5f6',
        package: '@test/shop',
        openedAt: '2026-12-20T08:00:00.000Z',
        state: 'frozen',
        text: 'Let a shopper add items to a cart',
        rounds: [],
        questions: [],
        requirements: [
          {
            n: 1,
            name: 'I can add an item',
            outcome: 'The item is in the cart',
            givens: [],
            placement: { feature: 'Shopping cart', existing: false, reason: 'New' },
            behaviour: 'new',
            covers: [],
            agreed: true
          }
        ],
        overlapping: [],
        proposals: [
          {
            n: 1,
            sentence: 'A shopper cannot add more than the stock allows',
            kind: 'limit-reached',
            feature: 'Shopping cart',
            why: 'Stock limit is a business rule',
            status: 'passed-over',
            passedOverReason: 'Not worth a claim: the stock limit is claimed by inventory'
          },
          {
            n: 2,
            sentence: 'A signed-out shopper sees an empty cart',
            kind: 'empty-state',
            feature: 'Signing in',
            why: 'The cart is empty when signed out',
            status: 'agreed'
          }
        ],
        changeRequests: [],
        applied: [],
        ruleOverrides: [
          {
            rule: 'Every claim is proven at the browser',
            reason: 'No browser here yet',
            agreed: { by: 'sam', at: '2026-12-21T10:00:00.000Z', through: 'terminal', afterMs: 1200 }
          }
        ],
        lastRefusal: { stage: 'author', reasons: ['The claim was vacuous at api'], at: '2026-12-21T09:00:00.000Z' }
      })
    )
    // A brief that is not there any more, as far as krudo is concerned.
    writeFileSync(
      join(root, 'krudo', 'briefs', 'b_archived00000.json'),
      JSON.stringify({
        id: 'b_archived00000',
        openedAt: '2026-12-01T00:00:00.000Z',
        state: 'closed',
        text: 'archived zebra',
        rounds: [],
        questions: [],
        requirements: [],
        overlapping: [],
        proposals: [],
        changeRequests: [],
        applied: [],
        ruleOverrides: [],
        archived: true
      })
    )
  }
  if (options.card !== false) {
    mkdirSync(join(root, 'krudo', 'briefs'), { recursive: true })
    writeFileSync(
      join(root, 'krudo', 'briefs', 'b_a1b2c3d4e5f6.card.json'),
      JSON.stringify({
        brief: 'b_a1b2c3d4e5f6',
        agentHost: 'claude-code',
        claimsBeforeCode: true,
        questions: { asked: 4, rounds: 3, signalled: 1 },
        fouls: [],
        approvals: {
          total: 2,
          entries: [
            { type: 'requirements', by: 'sam', at: '2026-12-20T09:00:00.000Z', through: 'terminal', signalled: false }
          ]
        },
        stoppedAtDone: true
      })
    )
  }
  if (options.memory !== false) {
    const file = join(home, 'local', 'unknown', 'memory.jsonl')
    mkdirSync(join(home, 'local', 'unknown'), { recursive: true })
    writeFileSync(
      file,
      [
        memoryEntity('lesson', 'heal', 'Healer changed act for "adds an item": the observe was vacuous at api', [
          'Shopping cart'
        ]),
        memoryEntity('finding', 'foul', 'Foul in brief b_a1b2c3d4e5f6: the claim was vacuous', ['Shopping cart']),
        // A proposal and a fact are not decisions, findings, report cards or lessons: they are left out.
        memoryEntity('proposal', 'gap', 'Gap proposal zebra: never searched for'),
        'not json at all',
        JSON.stringify({ type: 'relation', from: 'krudo-lesson/1700000000000-1-abcd/[]', to: 'x', relationType: 'r' })
      ].join('\n')
    )
  }
  return { root, home }
}

const run = (args: ReadonlyArray<string>, cwd: string) => recallSearchVerb.run(args, cwd)

describe('krudo recall search: the answer', () => {
  it('finds a decision by its reason, and names its kind, its path and the feature it belongs to', async () => {
    const { root } = root_()
    const answer = await run(['--json', '--root', root, 'stock'], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as RecallResult
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]).toEqual<RecallHit>({
      kind: 'decision',
      title: 'brief b_a1b2c3d4e5f6: gap 1 passed over',
      text: '"A shopper cannot add more than the stock allows" (limit-reached) in feature "Shopping cart" was passed over: Not worth a claim: the stock limit is claimed by inventory',
      path: 'krudo/briefs/b_a1b2c3d4e5f6.json',
      at: undefined,
      // Every feature of the brief, so a tagged search keeps the whole brief together.
      tags: ['Shopping cart', 'Signing in'],
      score: expect.any(Number)
    })
    expect(result.tag).toBeUndefined()
    expect(result.coverage).toEqual([
      { kind: 'decision', documents: 3 },
      { kind: 'finding', documents: 2 },
      { kind: 'report-card', documents: 1 },
      { kind: 'lesson', documents: 1 }
    ])
    expect(result.unverified).toEqual([])
    expect(result.sources).toEqual([
      { source: 'artifacts', query: 'stock', revision: 'none', digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { source: 'memory', query: 'stock', revision: 'none', digest: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ])
    expect(result.next).toBe('Read what a hit names, or narrow the query: krudo recall search "stock" --tag <feature>.')
    expect(result.report).toBe('')
    expect(answer.diagnostics).toEqual([])
  })

  it('the text lists each hit with its kind, its title, a line of it and where it is, then coverage and the sources', async () => {
    const { root } = root_()
    const { text } = await run(['--root', root, 'stock'], root)
    expect(text.split('\n')).toEqual([
      'recall "stock": 1 hit',
      '',
      '  decision     brief b_a1b2c3d4e5f6: gap 1 passed over',
      // A line of it: the text of a long document is cut, and the JSON has it whole.
      '    "A shopper cannot add more than the stock allows" (limit-reached) in feature "Shopping cart" was passed over: Not worth a claim: the stock limit is claimed b…',
      '    krudo/briefs/b_a1b2c3d4e5f6.json',
      '',
      'coverage: decision 3 documents · finding 2 documents · report-card 1 document · lesson 1 document',
      'sources: artifacts at none · memory at none',
      '',
      'next: Read what a hit names, or narrow the query: krudo recall search "stock" --tag <feature>.'
    ])
  })

  it('a lesson, a finding and a report card are found too, from the briefs and from the memory file', async () => {
    const { root, home } = root_()
    const lesson = (await run(['--json', '--root', root, 'vacuous'], root)).result as RecallResult
    expect(lesson.hits.map((hit) => `${hit.kind}: ${hit.title}`).sort()).toEqual([
      'finding: Foul in brief b_a1b2c3d4e5f6: the claim was vacuous',
      'finding: brief b_a1b2c3d4e5f6: refused at author',
      'lesson: Healer changed act for "adds an item": the observe was vacuous at api'
    ])
    const fromMemory = lesson.hits.filter((hit) => hit.path === join(home, 'local', 'unknown', 'memory.jsonl'))
    expect(fromMemory.map((hit) => hit.at)).toEqual(['2023-11-14T22:13:20.000Z', '2023-11-14T22:13:20.000Z'])

    const card = (await run(['--json', '--root', root, 'approvals'], root)).result as RecallResult
    expect(card.hits.map((hit) => hit.kind)).toEqual(['report-card'])
    expect(card.hits[0]!.text).toContain('Approvals: 2')

    const narrowed = (await run(['--json', '--root', root, 'browser'], root)).result as RecallResult
    expect(narrowed.hits.map((hit) => hit.title)).toEqual(['brief b_a1b2c3d4e5f6: rule narrowed'])
    expect(narrowed.hits[0]!.at).toBe('2026-12-21T10:00:00.000Z')
  })

  it('--tag keeps the documents of one feature, whatever the case of the name', async () => {
    const { root } = root_()
    const tagged = (await run(['--json', '--root', root, 'agreed', '--tag', 'shopping cart'], root))
      .result as RecallResult
    expect(tagged.tag).toBe('shopping cart')
    expect(tagged.hits.map((hit) => hit.title)).toEqual([
      'brief b_a1b2c3d4e5f6: gap 2 agreed',
      'brief b_a1b2c3d4e5f6: rule narrowed'
    ])
    expect(tagged.hits[0]!.tags).toEqual(['Shopping cart', 'Signing in'])
    // A feature no brief has keeps nothing.
    expect(
      ((await run(['--json', '--root', root, 'agreed', '--tag', 'Checkout'], root)).result as RecallResult).hits
    ).toEqual([])
  })

  it('a query that matches nothing finds nothing, exit 0; an archived brief is not memory', async () => {
    const { root } = root_()
    const none = await run(['--json', '--root', root, 'zebra'], root)
    expect(none.exit).toBe(0)
    expect((none.result as RecallResult).hits).toEqual([])
    expect(none.text).toContain('recall "zebra": nothing found')
    // The next step names a query that can find something, never the one that just missed.
    expect(none.text).toContain(
      'next: No document holds that word. Try another word a decision would use, a feature name with --tag, or the id of a design or a change.'
    )
  })

  it('a miss with several words says every word must be there, and suggests fewer', async () => {
    const { root } = root_()
    const miss = await run(['--json', '--root', root, 'stock zebra'], root)
    expect((miss.result as RecallResult).hits).toEqual([])
    expect((miss.result as RecallResult).next).toBe(
      'No document holds every word of the query. Search fewer words, or one: krudo recall search "stock". For the decisions of one design or change, search its id.'
    )
  })

  it('a miss suggests a word that finds something by itself, never one that misses', async () => {
    const { root } = root_()
    const miss = await run(['--json', '--root', root, 'zebra stock'], root)
    expect((miss.result as RecallResult).next).toBe(
      'No document holds every word of the query. Search fewer words, or one: krudo recall search "stock". For the decisions of one design or change, search its id.'
    )
    const none = await run(['--json', '--root', root, 'zebra moon'], root)
    expect((none.result as RecallResult).next).toBe(
      'No document holds every word of the query, and no word of it finds anything alone. Try another word a decision would use, or the id of a design or change.'
    )
  })

  it('a blank query is a usage error, not a search that finds nothing', async () => {
    const { root } = root_()
    for (const blank of ['', '   ']) {
      const answer = await run(['--json', '--root', root, blank], root)
      expect(answer.exit).toBe(2)
      expect(answer.diagnostics.join('\n')).toContain('recall search takes words to search for')
    }
  })

  it('in text, a refusal that names many items keeps its reason and who decided in view: what it is about comes last', async () => {
    const { root } = root_({ brief: false, card: false, memory: false })
    recordChange(root, 'c_0123456789ab', {
      at: '2026-12-23T11:00:00.000Z',
      actor: 'Kay',
      channel: 'elicitation',
      decision: 'agree refused',
      reason: 'no source on this machine',
      targets: [
        'branch:feat/order-total',
        'guard:no-sleep-in-tests:examples/cart/krudo/executors/cart.execute.ts:12',
        'rules:domain/internal/storage:internal/domain/order.go:3',
        'scope:src/app/checkout.ts:drift',
        'contract:OrderTotal:unverified',
        'claims:SHOP-R.cart-total:unverified',
        'review:none:abcdefabcdefabcdefabcdefabcdefabcdefabcd'
      ]
    })
    const answer = await run(['--root', root, 'no source on this machine'], root)
    // The hit's title is one line; what it says is the line under it, cut at 160 characters by the text door.
    const lines = answer.text.split('\n')
    const line = lines[lines.findIndex((text) => text.endsWith(': agree refused')) + 1]!
    expect(line).toContain('agree refused: no source on this machine (Kay, elicitation), about branch:feat/order-total')
  })

  it('several words must all be there; a part of a word matches', async () => {
    const { root } = root_()
    const both = (await run(['--json', '--root', root, 'stock inventory'], root)).result as RecallResult
    expect(both.hits.map((hit) => hit.title)).toEqual(['brief b_a1b2c3d4e5f6: gap 1 passed over'])
    const one = (await run(['--json', '--root', root, 'stock browser'], root)).result as RecallResult
    expect(one.hits).toEqual([])
    const part = (await run(['--json', '--root', root, 'sign'], root)).result as RecallResult
    expect(part.hits.map((hit) => hit.title)).toContain('brief b_a1b2c3d4e5f6: gap 2 agreed')
  })

  it("a design's decisions and its open gate findings are memory too: found with their time, at their files", async () => {
    const { root } = root_({ brief: false, card: false, memory: false })
    saveDesign(root, {
      id: 'd_0123456789ab',
      goal: 'Keep the domain clean',
      openedAt: '2026-12-22T10:00:00.000Z',
      baseCommit: 'none',
      source: 'planner',
      state: 'proposed',
      summary: 'Tidy.',
      decisions: [],
      interfaces: [],
      phases: []
    })
    record(root, 'd_0123456789ab', {
      at: '2026-12-22T11:00:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'agree refused',
      reason: 'who calls interface "Save" could not be asked: no source is configured',
      targets: ['shape']
    })
    record(root, 'd_0123456789ab', {
      at: '2026-12-22T11:05:00.000Z',
      actor: 'Kay',
      channel: 'elicitation',
      decision: 'shape agreed',
      targets: ['shape']
    })
    saveGateRun(root, 'd_0123456789ab', {
      at: '2026-12-22T11:06:00.000Z',
      revision: 'none',
      gates: [{ gate: 'layers', status: 'finding' }],
      items: [
        {
          n: 1,
          kind: 'finding',
          gate: 'layers',
          key: 'layers:domain/internal/storage:internal/domain/order.go:internal/storage',
          path: 'internal/domain/order.go',
          line: 3,
          rule: 'domain/internal/storage',
          severity: 'error',
          text: 'internal/domain/order.go:3 imports internal/storage, which the layer domain forbids'
        },
        {
          n: 2,
          kind: 'unverified',
          gate: 'blast-radius',
          key: 'blast-radius:Save:unverified',
          severity: 'error',
          text: 'who calls interface "Save" could not be asked: no source is configured',
          passed: { reason: 'No source here', at: '2026-12-22T11:05:00.000Z', by: 'Kay' }
        }
      ],
      callers: [],
      coverage: [],
      sources: [],
      passedOver: []
    })
    const refused = (await run(['--json', '--root', root, 'refused'], root)).result as RecallResult
    expect(refused.hits.map((h) => [h.kind, h.title, h.at, h.path])).toEqual([
      [
        'decision',
        'design d_0123456789ab: agree refused',
        '2026-12-22T11:00:00.000Z',
        'krudo/designs/d_0123456789ab/decisions.jsonl'
      ]
    ])
    const agreed = (await run(['--json', '--root', root, 'agreed'], root)).result as RecallResult
    // "agreed" also reaches the refusal beside it ("agree"), as every search here is a near match; the exact one scores first.
    expect(agreed.hits.map((h) => [h.kind, h.title, h.at])).toEqual([
      ['decision', 'design d_0123456789ab: shape agreed', '2026-12-22T11:05:00.000Z'],
      ['decision', 'design d_0123456789ab: agree refused', '2026-12-22T11:00:00.000Z']
    ])
    const open = (await run(['--json', '--root', root, 'imports internal/storage'], root)).result as RecallResult
    expect(open.hits.map((h) => [h.kind, h.title, h.path, h.at])).toEqual([
      [
        'finding',
        'design d_0123456789ab: layers finding',
        'krudo/designs/d_0123456789ab/findings.json',
        '2026-12-22T11:06:00.000Z'
      ]
    ])
    // An item the user passed over is not an open finding.
    expect(open.hits.map((h) => h.title)).not.toContain('design d_0123456789ab: blast-radius unverified')
    expect(refused.coverage.map((c) => c.kind)).toEqual(['decision', 'finding'])
  })

  it("a change's decisions and its open items are memory too: found with their time, at their files (decision 84)", async () => {
    const { root } = root_({ brief: false, card: false, memory: false })
    saveTarget(root, {
      id: 'c_0123456789ab',
      openedAt: '2026-12-23T10:00:00.000Z',
      state: 'rejected',
      target: {
        given: 'pr:12',
        kind: 'pr',
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
        baseLabel: 'main',
        headLabel: 'feat',
        files: [],
        pullRequest: undefined
      },
      design: undefined,
      brief: undefined
    })
    recordChange(root, 'c_0123456789ab', {
      at: '2026-12-23T11:00:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'agree refused',
      reason: 'no review exists at the head bbbbbbb',
      targets: ['pr:12', `review:none:${'b'.repeat(40)}`]
    })
    recordChange(root, 'c_0123456789ab', {
      at: '2026-12-23T11:05:00.000Z',
      actor: 'Kay',
      channel: 'elicitation',
      decision: 'rejected',
      reason: 'Save returns nil for every key',
      targets: ['pr:12']
    })
    saveChangeRun(root, 'c_0123456789ab', {
      at: '2026-12-23T11:06:00.000Z',
      revision: 'b'.repeat(40),
      gates: [{ gate: 'rules', status: 'finding' }],
      items: [
        {
          n: 1,
          kind: 'finding',
          gate: 'rules',
          key: 'rules:domain/internal/storage:internal/domain/order.go:internal/storage',
          path: 'internal/domain/order.go',
          line: 3,
          rule: 'domain/internal/storage',
          severity: 'error',
          text: 'internal/domain/order.go:3 imports internal/storage, which the layer domain forbids'
        }
      ],
      contract: [],
      coverage: [],
      sources: [],
      passedOver: [],
      review: {
        at: '2026-12-23T11:04:00.000Z',
        revision: 'b'.repeat(40),
        summary: 'The domain learns to save.',
        digest: [],
        findings: [
          { path: 'internal/domain/order.go', line: 4, severity: 'warning', text: 'Save returns nil for now.' }
        ]
      }
    })
    const refused = (await run(['--json', '--root', root, 'refused'], root)).result as RecallResult
    expect(refused.hits.map((h) => [h.kind, h.title, h.at, h.path])).toEqual([
      [
        'decision',
        'change c_0123456789ab: agree refused',
        '2026-12-23T11:00:00.000Z',
        'krudo/changes/c_0123456789ab/decisions.jsonl'
      ]
    ])
    const rejected = (await run(['--json', '--root', root, 'rejected'], root)).result as RecallResult
    expect(rejected.hits.map((h) => [h.kind, h.title, h.text, h.at])).toEqual([
      [
        'decision',
        'change c_0123456789ab: rejected',
        // What the decision was about is part of what it says, since it is part of what is searched.
        'rejected: Save returns nil for every key (Kay, elicitation), about pr:12',
        '2026-12-23T11:05:00.000Z'
      ]
    ])
    const findings = (await run(['--json', '--root', root, 'nil'], root)).result as RecallResult
    // The review's advisory finding is a finding, at the time of the review; the rejection says nil too and is a decision.
    expect(findings.hits.map((h) => [h.kind, h.title, h.path, h.at])).toEqual(
      expect.arrayContaining([
        [
          'finding',
          'change c_0123456789ab: review warning',
          'krudo/changes/c_0123456789ab/findings.json',
          '2026-12-23T11:04:00.000Z'
        ]
      ])
    )
    expect(findings.hits.map((h) => h.kind).sort()).toEqual(['decision', 'finding'])
    const open = (await run(['--json', '--root', root, 'imports internal/storage'], root)).result as RecallResult
    expect(open.hits.map((h) => [h.kind, h.title])).toEqual([['finding', 'change c_0123456789ab: rules finding']])
  })

  it("a decision of a design or a change is found by what it is about, and a record's id lists its story", async () => {
    const { root } = root_({ brief: false, card: false, memory: false })
    saveDesign(root, {
      id: 'd_0123456789ab',
      goal: "Keep a shopper's cart across restarts",
      openedAt: '2026-12-20T09:12:04.000Z',
      baseCommit: 'none',
      source: 'import',
      state: 'proposed',
      summary: 'One file per cart.',
      decisions: [],
      interfaces: [],
      phases: []
    })
    record(root, 'd_0123456789ab', {
      at: '2026-12-20T09:12:04.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'imported',
      targets: ["Keep a shopper's cart across restarts"]
    })
    record(root, 'd_0123456789ab', {
      at: '2026-12-20T09:40:51.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'passed over',
      reason: 'its callers will be asked once a source is configured',
      targets: ['blast-radius:save:unverified']
    })
    recordChange(root, 'c_fedcba987654', {
      at: '2026-12-21T10:31:44.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'rejected',
      reason: 'the tax is rounded per item on this branch',
      targets: ['branch:feat/order-total']
    })
    // Words that are only in what a decision is about: the goal of an imported design, the item passed over, the target of a change.
    const goal = (await run(['--json', '--root', root, 'restarts'], root)).result as RecallResult
    expect(goal.hits.map((h) => [h.title, h.text])).toEqual([
      ['design d_0123456789ab: imported', "imported (Kay, terminal), about Keep a shopper's cart across restarts"]
    ])
    const item = (await run(['--json', '--root', root, 'unverified'], root)).result as RecallResult
    expect(item.hits.map((h) => h.text)).toEqual([
      'passed over: its callers will be asked once a source is configured (Kay, terminal), about blast-radius:save:unverified'
    ])
    const branch = (await run(['--json', '--root', root, 'order-total'], root)).result as RecallResult
    expect(branch.hits.map((h) => [h.title, h.text])).toEqual([
      [
        'change c_fedcba987654: rejected',
        'rejected: the tax is rounded per item on this branch (Kay, terminal), about branch:feat/order-total'
      ]
    ])
    // An id names one record: its decisions, and nothing of another record's.
    const story = (await run(['--json', '--root', root, 'd_0123456789ab'], root)).result as RecallResult
    expect(story.hits.map((h) => h.title)).toEqual([
      'design d_0123456789ab: imported',
      'design d_0123456789ab: passed over'
    ])
  })

  it("the help says a decision is found by what it is about, and that a record's id is itself a query", () => {
    expect(recallSearch.help).toContain('what it was about')
    expect(recallSearch.help).toContain("A design's or a change's id is itself a query")
  })

  it('without a memory file the briefs are the memory; without briefs there is nothing to find', async () => {
    const { root } = root_({ memory: false })
    const noMemory = (await run(['--json', '--root', root, 'stock'], root)).result as RecallResult
    expect(noMemory.hits).toHaveLength(1)
    expect(noMemory.sources.map((s) => s.source)).toEqual(['artifacts'])
    expect(noMemory.coverage.map((c) => c.kind)).toEqual(['decision', 'finding', 'report-card'])

    const bare = root_({ brief: false, card: false, memory: false })
    const empty = await run(['--json', '--root', bare.root, 'stock'], bare.root)
    expect(empty.exit).toBe(0)
    expect((empty.result as RecallResult).coverage).toEqual([])
    expect((empty.result as RecallResult).sources).toEqual([])
  })

  it('a memory file that cannot be read is unverified, and the briefs still answer', async () => {
    const { root, home } = root_()
    const file = join(home, 'local', 'unknown', 'memory.jsonl')
    execFileSync('chmod', ['000', file])
    try {
      const answer = await run(['--root', root, 'vacuous'], root)
      // Root reads what it likes; the check matters where permissions are kept.
      if (process.getuid?.() === 0) {
        expect(answer.exit).toBe(0)
      } else {
        expect(answer.exit).toBe(1)
        const result = answer.result as RecallResult
        expect(result.hits.map((hit) => hit.kind)).toEqual(['finding'])
        expect(result.unverified).toEqual([
          { reason: `the memory file ${file} could not be read`, verifiedBy: `a readable ${file}` }
        ])
      }
    } finally {
      execFileSync('chmod', ['644', file])
    }
  })
})

describe('krudo recall search: usage and the door rules', () => {
  it('takes one query, and a tag only with --tag', async () => {
    const { root } = root_()
    for (const args of [[], ['a', 'b'], ['--tag', 'x'], ['a', '--nope']]) {
      const answer = await run(['--root', root, ...args], root)
      expect(answer.exit, args.join(' ')).toBe(2)
      expect(answer.text).toBe('')
    }
    expect((await run(['--root', root], root)).diagnostics.join('\n')).toContain('recall search takes one query')
    expect((await run(['--root', root, 'a', 'b'], root)).diagnostics.join('\n')).toContain(
      'recall search takes one query'
    )
    expect((await run(['--root', root, 'a', '--nope'], root)).diagnostics.join('\n')).toContain('--nope')
    const tagged = await run(['--json', '--root', root, 'zebra', '--tag', 'Signing in'], root)
    expect((tagged.result as RecallResult).tag).toBe('Signing in')
  })

  it('--help says what it reads, that no model is called, and that the root is relative to the current directory', async () => {
    const help = await run(['--help'], process.cwd())
    expect(help.exit).toBe(0)
    for (const word of [
      'krudo recall search',
      'relative to the current directory',
      'No model',
      'Exit codes',
      'krudo/briefs',
      'memory.jsonl',
      '--tag'
    ]) {
      expect(help.text, word).toContain(word)
    }
  })

  it("prints nothing itself and writes nothing: not even the memory server's rank file (P4, decision 9)", async () => {
    const { root, home } = root_()
    const before = [...readdirSync(root, { recursive: true }).sort(), ...readdirSync(home, { recursive: true }).sort()]
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await run(['--json', '--root', root, 'stock'], root)
    await run(['--root', root, 'stock'], root)
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    expect([
      ...readdirSync(root, { recursive: true }).sort(),
      ...readdirSync(home, { recursive: true }).sort()
    ]).toEqual(before)
  })

  it('imports no model port: a recall is a search of files, and nothing else', async () => {
    for (const file of ['recall.ts', 'recallindex.ts']) {
      const source = readFileSync(join(import.meta.dirname, '../src', file), 'utf8')
      for (const port of ["'@krudo/ai'", "'./roleport.js'", "'./modelport", "'./headless.js'"]) {
        expect(source, `${file}: ${port}`).not.toContain(port)
      }
    }
  })

  it('is a command that prints what the verb gives', async () => {
    const { root } = root_()
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      out += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await recallSearch.main(['--root', root, 'stock'], root)).toBe(0)
    expect(out).toContain('recall "stock": 1 hit')
  })
})

describe('krudo recall search through the command line', () => {
  const through = async (
    args: ReadonlyArray<string>,
    cwd: string
  ): Promise<{ exit: number; stdout: string; stderr: string }> => {
    let stdout = ''
    let stderr = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
      stdout += String(text)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderr += String(text)
      return true
    })
    const exit = await main([...args], cwd)
    return { exit, stdout, stderr }
  }

  it('the registry names recall_search, and krudo recall search dispatches to it', () => {
    expect(verbs['recall_search']).toBe(recallSearchVerb)
    expect(commands.map((command) => command.name)).toContain('recall search')
    expect(recallSearch.name).toBe('recall search')
  })

  it('--help prints the help; the group help and the main help name the verb', async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')
    const command = await through(['recall', 'search', '--help'], process.cwd())
    expect(command.exit).toBe(0)
    expect(command.stdout).toContain('krudo recall search:')
    const group = await through(['recall'], process.cwd())
    expect(group.exit).toBe(0)
    expect(group.stdout).toContain('krudo recall search')
    const help = await through(['--help'], process.cwd())
    expect(help.stdout).toContain('krudo recall search "<query>"')
  })

  it('without --json it prints the text with a blank line first, with it the JSON of the result', async () => {
    vi.stubEnv('KRUDO_DAEMON', 'off')
    vi.stubEnv('KRUDO_SOCKET', join(scratch('krudo-recall-sock-'), 'none.sock'))
    const { root } = root_()
    const reference = await recallSearchVerb.run(['--root', root, 'stock'], root)
    const text = await through(['recall', 'search', '--root', root, 'stock'], root)
    expect(text.exit).toBe(0)
    expect(text.stdout).toBe(`\n${reference.text}\n`)
    const json = await through(['recall', 'search', '--json', '--root', root, 'stock'], root)
    expect(JSON.parse(json.stdout)).toEqual(reference.result)
  })
})
