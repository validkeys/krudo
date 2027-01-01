import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'
import {
  deliveredTasksOf,
  decisionsOf,
  designFile,
  designsDir,
  DESIGN_FILES,
  DESIGN_ID,
  listDesigns,
  newDesignId,
  nextOf,
  readDesign,
  readDesignRules,
  readGateRun,
  record,
  renderTasksMd,
  saveDesign,
  saveDesignRules,
  saveGateRun,
  tickAndRecord,
  tickTasks,
  type Design
} from '../src/designstore.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-designstore-'))
  dirs.push(dir)
  return dir
}

const design = (change: Partial<Design> = {}): Design => ({
  id: 'd_0123456789ab',
  goal: 'Let a shopper remove an item from the cart',
  brief: 'b_111111111111',
  openedAt: '2026-12-22T10:00:00.000Z',
  baseCommit: 'abc123',
  source: 'planner',
  state: 'proposed',
  summary: 'The cart line gets a Remove button.\nIt calls DELETE at once.',
  decisions: [{ question: 'Remove at once?', options: ['At once', 'After a confirmation'], recommendation: 'At once' }],
  interfaces: [
    {
      name: 'removeItem',
      signature: 'removeItem(cartId: string, itemId: string): Promise<void>',
      path: 'src/app/cart.ts',
      new: false,
      callers: 2,
      rules: ['domain/internal/storage']
    },
    {
      name: 'RemoveButton',
      signature: '(item: Item) => JSX.Element',
      path: 'src/app/RemoveButton.tsx',
      new: true,
      rules: []
    }
  ],
  phases: [
    {
      name: 'Remove',
      goal: 'A shopper can take an item out.',
      tasks: [
        { id: 'T1', title: 'Add the endpoint', paths: [{ path: 'src/app/cart.ts', new: false }] },
        { id: 'T2', title: 'Add the button', paths: [{ path: 'src/app/RemoveButton.tsx', new: true }] }
      ]
    }
  ],
  ...change
})

/** Every rich field the Planner schema allows, on one phase and its first task; the second task stays old-shape. */
const richPhases = (): Design['phases'] => [
  {
    name: 'Remove',
    goal: 'A shopper can take an item out.',
    id: 'm1',
    deliverables: ['The cart line goes away at once.'],
    dependencies: ['m0'],
    acceptance: true,
    tasks: [
      {
        id: 'T1',
        title: 'Add the endpoint',
        paths: [{ path: 'src/app/cart.ts', new: false }],
        estimated_minutes: 45,
        instructions: 'Keep the handler small; follow the file as it is.',
        style_anchors: [{ path: 'src/app/cart.ts', lines: '10-20', note: 'Follow the handler style.' }],
        tdd_checklist: ['Run: pnpm --filter @krudo/example-cart test', 'Verify: the endpoint answers.'],
        acceptance_criteria: ['A shopper removes an item at once.'],
        drift_policy: 'Stop if files outside the paths are needed.'
      },
      { id: 'T2', title: 'Add the button', paths: [{ path: 'src/app/RemoveButton.tsx', new: true }] }
    ]
  }
]

describe('deliveredTasksOf selects the tasks a change delivers', () => {
  it('an undefined design is passed through', () => {
    expect(deliveredTasksOf(undefined, ['T1'])).toBeUndefined()
  })

  it('an undefined delivers is no filter: every task counts', () => {
    expect(deliveredTasksOf(design(), undefined)).toBeUndefined()
  })

  it('an empty delivers selects no tasks', () => {
    expect(deliveredTasksOf(design(), [])).toEqual([])
  })

  it('a known id selects exactly that task', () => {
    const delivered = deliveredTasksOf(design(), ['T1'])
    expect(delivered).toHaveLength(1)
    expect(delivered?.map((task) => task.id)).toEqual(['T1'])
  })

  it('an id no phase holds is silently ignored', () => {
    const delivered = deliveredTasksOf(design(), ['T2', 'T9'])
    expect(delivered?.map((task) => task.id)).toEqual(['T2'])
    expect(delivered?.every((task) => task !== undefined)).toBe(true)
  })

  it('phase order governs, not the order of delivers', () => {
    expect(deliveredTasksOf(design(), ['T2', 'T1'])?.map((task) => task.id)).toEqual(['T1', 'T2'])
  })
})

describe('a design is written as five files and reads back the same', () => {
  it('the folder holds the five files, and the frontmatter gives back what was written', () => {
    const root = scratch()
    saveDesign(root, design())
    const dir = designsDir(root)
    expect([...readdirSync(dir)].sort()).toEqual(['d_0123456789ab'])
    expect([...readdirSync(join(dir, 'd_0123456789ab'))].sort()).toEqual(['design.md', 'interfaces.md', 'tasks.md'])
    const read = readDesign(root, 'd_0123456789ab')
    expect(read).toEqual({ ok: true, design: design() })
    // The ledger and the findings come with the first decision and the first gate run (below).
    expect(DESIGN_FILES.slice(0, 3).map((file) => designFile('d_0123456789ab', file))).toEqual([
      'krudo/designs/d_0123456789ab/design.md',
      'krudo/designs/d_0123456789ab/interfaces.md',
      'krudo/designs/d_0123456789ab/tasks.md'
    ])
  })

  it('the bodies render the record for people: the summary, the decisions, a section per interface, a task list', () => {
    const root = scratch()
    saveDesign(root, design())
    const dir = join(designsDir(root), 'd_0123456789ab')
    const designMd = readFileSync(join(dir, 'design.md'), 'utf8')
    expect(designMd).toMatch(/^---\n[\s\S]*\n---\n\n# Let a shopper remove an item from the cart\n/)
    expect(designMd).toContain('The cart line gets a Remove button.\nIt calls DELETE at once.')
    expect(designMd).toContain('1. Remove at once?')
    expect(designMd).toContain('Recommended: At once')
    const interfaces = readFileSync(join(dir, 'interfaces.md'), 'utf8')
    expect(interfaces).toContain('## removeItem')
    expect(interfaces).toContain('```ts\nremoveItem(cartId: string, itemId: string): Promise<void>\n```')
    expect(interfaces).toContain('- File: new: src/app/RemoveButton.tsx')
    expect(interfaces).toContain('- Held to: domain/internal/storage')
    const tasks = readFileSync(join(dir, 'tasks.md'), 'utf8')
    expect(tasks).toContain('- [ ] T1 Add the endpoint')
    expect(tasks).toContain('`src/app/cart.ts`')
    expect(tasks).toContain('new: `src/app/RemoveButton.tsx`')
  })

  it('the tasks.md body of a rich design is identical to the body of the same design without rich fields', () => {
    // The body is everything after the closing fence: frontmatter may differ, the human-facing checklist may not.
    const bodyOf = (text: string): string => text.slice(text.indexOf('\n---\n') + 5)
    const rich = bodyOf(renderTasksMd(design({ phases: richPhases() })))
    expect(rich).toContain('- [ ] T1 Add the endpoint')
    expect(rich).toBe(bodyOf(renderTasksMd(design())))
  })

  it('a task done in the frontmatter reads back done and renders ticked; an open task renders unticked', () => {
    const root = scratch()
    saveDesign(
      root,
      design({
        phases: [
          {
            name: 'Remove',
            goal: 'A shopper can take an item out.',
            tasks: [
              { id: 'T1', title: 'Add the endpoint', paths: [{ path: 'src/app/cart.ts', new: false }], done: true },
              { id: 'T2', title: 'Add the button', paths: [{ path: 'src/app/RemoveButton.tsx', new: true }] }
            ]
          }
        ]
      })
    )
    const read = readDesign(root, 'd_0123456789ab')
    expect(read.ok && read.design.phases[0]?.tasks[0]?.done).toBe(true)
    expect(read.ok && read.design.phases[0]?.tasks[1]?.done).toBeUndefined()
    const tasks = readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')
    expect(tasks).toContain('- [x] T1 Add the endpoint')
    expect(tasks).toContain('- [ ] T2 Add the button')
  })

  it('a design whose phases and tasks carry the rich fields round-trips every one of them', () => {
    const root = scratch()
    const rich = design({ phases: richPhases() })
    saveDesign(root, rich)
    expect(readDesign(root, 'd_0123456789ab')).toEqual({ ok: true, design: rich })
  })

  it('an old-shape design reads back as before and its tasks frontmatter holds none of the new keys', () => {
    const root = scratch()
    saveDesign(root, design())
    const text = readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')
    const data = parseYaml(text.slice(4, text.indexOf('\n---\n'))) as Record<string, unknown>
    expect(Object.keys(data)).toEqual(['phases'])
    for (const phase of data['phases'] as Array<Record<string, unknown>>) {
      expect(Object.keys(phase)).toEqual(['name', 'goal', 'tasks'])
      for (const task of phase['tasks'] as Array<Record<string, unknown>>) {
        expect(Object.keys(task)).toEqual(['id', 'title', 'paths'])
      }
    }
    expect(readDesign(root, 'd_0123456789ab')).toEqual({ ok: true, design: design() })
  })

  it('tickTasks ticks only the named tasks, and writes only tasks.md', () => {
    const root = scratch()
    saveDesign(root, design())
    const dir = join(designsDir(root), 'd_0123456789ab')
    const designMd = readFileSync(join(dir, 'design.md'), 'utf8')
    const interfacesMd = readFileSync(join(dir, 'interfaces.md'), 'utf8')
    const ticked = tickTasks(root, 'd_0123456789ab', ['T2'])
    expect(ticked).toEqual({ ok: true, ticked: ['T2'] })
    expect(readFileSync(join(dir, 'design.md'), 'utf8')).toBe(designMd)
    expect(readFileSync(join(dir, 'interfaces.md'), 'utf8')).toBe(interfacesMd)
    expect(readFileSync(join(dir, 'tasks.md'), 'utf8')).toContain('- [x] T2 Add the button')
    const read = readDesign(root, 'd_0123456789ab')
    expect(read.ok && read.design.phases[0]?.tasks.map((t) => [t.id, t.done])).toEqual([
      ['T1', undefined],
      ['T2', true]
    ])
  })

  it('tickTasks keeps every rich field of a rich design and still ticks the checklist', () => {
    const root = scratch()
    saveDesign(root, design({ phases: richPhases() }))
    const ticked = tickTasks(root, 'd_0123456789ab', ['T1'])
    expect(ticked).toEqual({ ok: true, ticked: ['T1'] })
    const donePhases = richPhases().map((phase) => ({
      ...phase,
      tasks: phase.tasks.map((task) => (task.id === 'T1' ? { ...task, done: true } : task))
    }))
    expect(readDesign(root, 'd_0123456789ab')).toEqual({ ok: true, design: design({ phases: donePhases }) })
    expect(readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')).toContain(
      '- [x] T1 Add the endpoint'
    )
  })

  it('an id the design does not have is a message, and nothing is written', () => {
    const root = scratch()
    saveDesign(root, design())
    const before = readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')
    expect(tickTasks(root, 'd_0123456789ab', ['T9'])).toEqual({
      ok: false,
      message: 'T9 is not a task of design d_0123456789ab'
    })
    expect(readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')).toBe(before)
  })

  it('tickAndRecord ticks the named tasks and appends one delivered line', () => {
    const root = scratch()
    saveDesign(root, design())
    const ticked = tickAndRecord(root, 'd_0123456789ab', ['T2'], {
      at: '2026-12-31T10:00:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'delivered',
      reason: 'change c_0123456789ab',
      targets: ['T2']
    })
    expect(ticked).toEqual({ ok: true, ticked: ['T2'] })
    expect(readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')).toContain(
      '- [x] T2 Add the button'
    )
    const decisions = decisionsOf(root, 'd_0123456789ab')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toEqual({
      at: '2026-12-31T10:00:00.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'delivered',
      reason: 'change c_0123456789ab',
      targets: ['T2']
    })
  })

  it('a tick that fails appends nothing', () => {
    const root = scratch()
    saveDesign(root, design())
    expect(
      tickAndRecord(root, 'd_0123456789ab', ['T9'], {
        at: '2026-12-31T10:00:00.000Z',
        actor: 'Kay',
        channel: 'terminal',
        decision: 'delivered',
        reason: 'change c_0123456789ab',
        targets: ['T9']
      })
    ).toEqual({ ok: false, message: 'T9 is not a task of design d_0123456789ab' })
    expect(decisionsOf(root, 'd_0123456789ab')).toEqual([])
  })

  it('tickTasks alone still writes only tasks.md', () => {
    const root = scratch()
    saveDesign(root, design())
    const ticked = tickTasks(root, 'd_0123456789ab', ['T2'])
    expect(ticked).toEqual({ ok: true, ticked: ['T2'] })
    expect(readFileSync(join(designsDir(root), 'd_0123456789ab', 'tasks.md'), 'utf8')).toContain(
      '- [x] T2 Add the button'
    )
    expect(decisionsOf(root, 'd_0123456789ab')).toEqual([])
  })

  it('the ledger appends and is never rewritten, across a reopen', () => {
    const root = scratch()
    saveDesign(root, design())
    const file = join(designsDir(root), 'd_0123456789ab', 'decisions.jsonl')
    record(root, 'd_0123456789ab', {
      at: '2026-12-22T10:00:01.000Z',
      actor: 'Kay',
      channel: 'terminal',
      decision: 'opened',
      targets: []
    })
    const first = readFileSync(file, 'utf8')
    expect(first.endsWith('\n')).toBe(true)
    record(root, 'd_0123456789ab', {
      at: '2026-12-22T10:05:00.000Z',
      actor: 'Kay',
      channel: 'elicitation',
      decision: 'shape agreed',
      targets: ['removeItem', 'RemoveButton']
    })
    const second = readFileSync(file, 'utf8')
    expect(second.startsWith(first)).toBe(true)
    expect(decisionsOf(root, 'd_0123456789ab').map((d) => d.decision)).toEqual(['opened', 'shape agreed'])
    expect(decisionsOf(root, 'd_0123456789ab')[1]).toEqual({
      at: '2026-12-22T10:05:00.000Z',
      actor: 'Kay',
      channel: 'elicitation',
      decision: 'shape agreed',
      targets: ['removeItem', 'RemoveButton']
    })
    expect(decisionsOf(root, 'd_000000000000')).toEqual([])
  })

  it('a line that is not JSON is left out, never fatal to the lines beside it', () => {
    const root = scratch()
    saveDesign(root, design())
    const file = join(designsDir(root), 'd_0123456789ab', 'decisions.jsonl')
    writeFileSync(
      file,
      '{not json\n\n{"at":"2026-12-22T10:00:01.000Z","actor":"Kay","channel":"terminal","decision":"opened","targets":[]}\n'
    )
    expect(decisionsOf(root, 'd_0123456789ab').map((d) => d.decision)).toEqual(['opened'])
  })

  it('the last gate run is written whole and read back; none is undefined', () => {
    const root = scratch()
    expect(readGateRun(root, 'd_0123456789ab')).toBeUndefined()
    saveDesign(root, design())
    saveGateRun(root, 'd_0123456789ab', {
      at: '2026-12-22T10:00:02.000Z',
      revision: 'abc123',
      gates: [{ gate: 'layers', status: 'clean' }],
      items: [
        {
          n: 1,
          kind: 'unverified',
          gate: 'blast-radius',
          key: 'blast-radius:removeItem:unverified',
          severity: 'error',
          text: 'no source is configured',
          verifiedBy: 'a source in designs.sources'
        }
      ],
      callers: [{ interface: 'removeItem', path: 'src/app/cart.ts', source: 'none', rows: [] }],
      coverage: [],
      sources: [],
      passedOver: []
    })
    expect(readGateRun(root, 'd_0123456789ab')).toMatchObject({ revision: 'abc123', items: [{ n: 1 }] })
  })
})

describe('the rules.yaml of a design is written whole and read back', () => {
  it('save then readDesignRules round-trips one and two rules', () => {
    const root = scratch()
    saveDesign(root, design())
    saveDesignRules(root, 'd_0123456789ab', [{ id: 'R1', text: 'The cart total is rounded half-up.' }])
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({
      ok: true,
      rules: [{ id: 'R1', text: 'The cart total is rounded half-up.' }]
    })
    saveDesignRules(root, 'd_0123456789ab', [
      { id: 'R1', text: 'The cart total is rounded half-up.' },
      { id: 'R2', text: 'A removed item stays in the session for one retry.' }
    ])
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({
      ok: true,
      rules: [
        { id: 'R1', text: 'The cart total is rounded half-up.' },
        { id: 'R2', text: 'A removed item stays in the session for one retry.' }
      ]
    })
  })

  it('a rules.yaml that is not there reads as absent, not an error, and an empty list reads as an empty list', () => {
    const root = scratch()
    saveDesign(root, design())
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({ ok: true, absent: true })
    saveDesignRules(root, 'd_0123456789ab', [])
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({ ok: true, rules: [] })
  })

  it('a file that is not YAML, an entry without text, and duplicate ids each read as ok:false with the file named', () => {
    const root = scratch()
    saveDesign(root, design())
    const file = join(designsDir(root), 'd_0123456789ab', 'rules.yaml')
    writeFileSync(file, 'rules: [ { id: R1,\n')
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/designs/d_0123456789ab/rules.yaml is not readable YAML'
    })
    writeFileSync(file, 'rules:\n  - id: R1\n    text: The cart total is rounded half-up.\n  - id: R2\n')
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/designs/d_0123456789ab/rules.yaml holds a rule "R2" with no text'
    })
    writeFileSync(file, 'rules:\n  - id: R1\n    text: One.\n  - id: R1\n    text: Two.\n')
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/designs/d_0123456789ab/rules.yaml: rule id "R1" is used twice'
    })
  })

  it('a bare list without the rules wrapper reads the same as the wrapped form', () => {
    const root = scratch()
    saveDesign(root, design())
    writeFileSync(
      join(designsDir(root), 'd_0123456789ab', 'rules.yaml'),
      '- id: R1\n  text: The cart total is rounded half-up.\n- id: R2\n  text: Coupons land after tax.\n'
    )
    expect(readDesignRules(root, 'd_0123456789ab')).toEqual({
      ok: true,
      rules: [
        { id: 'R1', text: 'The cart total is rounded half-up.' },
        { id: 'R2', text: 'Coupons land after tax.' }
      ]
    })
  })
})

describe('a design that cannot be read is refused with its file named', () => {
  it('an id that is not an id, a design that is not there, a file that is not there', () => {
    const root = scratch()
    expect(readDesign(root, 'd_123')).toEqual({
      ok: false,
      message: '"d_123" is not a design id (d_ and twelve hex characters)'
    })
    expect(readDesign(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'no design d_0123456789ab under the krudo root'
    })
    mkdirSync(join(designsDir(root), 'd_0123456789ab'), { recursive: true })
    expect(readDesign(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/designs/d_0123456789ab/design.md is not there'
    })
    writeFileSync(join(designsDir(root), 'd_0123456789ab', 'design.md'), 'no frontmatter here\n')
    expect(readDesign(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/designs/d_0123456789ab/design.md has no readable frontmatter'
    })
  })

  it('a tasks.md holding both phases and milestones is refused, naming the file', () => {
    const root = scratch()
    saveDesign(root, design())
    writeFileSync(
      join(designsDir(root), 'd_0123456789ab', 'tasks.md'),
      [
        '---',
        'phases:',
        '  - name: Remove',
        '    goal: A shopper can take an item out.',
        '    tasks:',
        '      - id: T1',
        '        title: Add the endpoint',
        '        paths:',
        '          - path: src/app/cart.ts',
        '            new: false',
        'milestones:',
        '  - name: An older flat list',
        '---',
        '',
        '# Tasks',
        ''
      ].join('\n')
    )
    expect(readDesign(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message: 'krudo/designs/d_0123456789ab/tasks.md holds both phases and milestones; krudo reads phases'
    })
  })

  it('a state krudo does not know', () => {
    const root = scratch()
    saveDesign(root, design())
    const file = join(designsDir(root), 'd_0123456789ab', 'design.md')
    writeFileSync(file, readFileSync(file, 'utf8').replace('state: proposed', 'state: decided'))
    expect(readDesign(root, 'd_0123456789ab')).toEqual({
      ok: false,
      message:
        'krudo/designs/d_0123456789ab/design.md has no state krudo knows (proposed, shape-agreed, tasks-agreed, agreed)'
    })
  })
})

describe('design list', () => {
  it('names every design newest first with its state and next step, and a folder that does not read with its reason', () => {
    const root = scratch()
    saveDesign(root, design())
    saveDesign(
      root,
      design({
        id: 'd_ba0000000000',
        openedAt: '2026-12-22T11:00:00.000Z',
        state: 'agreed',
        brief: undefined,
        decisions: []
      })
    )
    mkdirSync(join(designsDir(root), 'd_cccccccccccc'), { recursive: true })
    const listed = listDesigns(root)
    expect(listed.designs.map((d) => [d.id, d.state, d.next])).toEqual([
      ['d_ba0000000000', 'agreed', 'krudo feature review d_ba0000000000'],
      ['d_0123456789ab', 'proposed', 'krudo feature agree d_0123456789ab shape']
    ])
    expect(listed.designs[1]!.brief).toBe('b_111111111111')
    // The checklist's progress: nothing done yet, both tasks counted.
    expect(listed.designs.map((d) => d.tasks)).toEqual([
      { done: 0, total: 2 },
      { done: 0, total: 2 }
    ])
    expect(listed.invalid).toEqual([
      { path: 'krudo/designs/d_cccccccccccc', reason: 'krudo/designs/d_cccccccccccc/design.md is not there' }
    ])
    expect(nextOf({ id: 'd_x', state: 'shape-agreed' })).toBe('krudo feature agree d_x tasks')
  })

  it('the done count of the list is the checklist: a ticked task is done, and ticking changes the count', () => {
    const root = scratch()
    saveDesign(root, design())
    tickTasks(root, 'd_0123456789ab', ['T1'])
    const listed = listDesigns(root)
    expect(listed.designs[0]!.tasks).toEqual({ done: 1, total: 2 })
    tickTasks(root, 'd_0123456789ab', ['T2'])
    expect(listDesigns(root).designs[0]!.tasks).toEqual({ done: 2, total: 2 })
  })

  it("listDesigns counts a rich design's tasks as before: the new fields do not affect the count", () => {
    const root = scratch()
    saveDesign(root, design({ phases: richPhases() }))
    tickTasks(root, 'd_0123456789ab', ['T1'])
    expect(listDesigns(root).designs.map((d) => d.tasks)).toEqual([{ done: 1, total: 2 }])
  })

  it('no folder is no design and no invalid entry', () => {
    expect(listDesigns(scratch())).toEqual({ designs: [], invalid: [] })
  })

  it('ids are d_ and twelve hex characters, and never the same twice', () => {
    const root = scratch()
    const ids = new Set(Array.from({ length: 20 }, newDesignId))
    expect([...ids].every((id) => DESIGN_ID.test(id))).toBe(true)
    expect(ids.size).toBe(20)
    expect(designFile('d_0123456789ab', 'findings.json')).toBe('krudo/designs/d_0123456789ab/findings.json')
    // With the ledger and the findings, the folder holds the five files D8 names.
    saveDesign(root, design())
    record(root, 'd_0123456789ab', { at: 'x', actor: 'a', channel: 'terminal', decision: 'opened', targets: [] })
    saveGateRun(root, 'd_0123456789ab', {
      at: 'x',
      revision: 'none',
      gates: [],
      items: [],
      callers: [],
      coverage: [],
      sources: [],
      passedOver: []
    })
    expect([...readdirSync(join(designsDir(root), 'd_0123456789ab'))].sort()).toEqual([...DESIGN_FILES].sort())
  })
})
