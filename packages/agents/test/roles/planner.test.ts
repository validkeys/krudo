import { expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  designReviewer,
  planner,
  renderDesignReviewInput,
  renderPlannerInput,
  type DesignReviewInput,
  type DesignReviewOutput,
  type PlannerInput,
  type PlannerOutput
} from '../../src/roles/planner.js'

// ---------------------------------------------------------------------------
// A goal, an architecture and a proposal that keeps them
// ---------------------------------------------------------------------------

const input: PlannerInput = {
  goal: 'Let a shopper remove an item from the cart',
  brief: { text: 'Remove an item', requirements: ['A shopper can remove an item from the cart'] },
  architecture: [
    {
      name: 'domain',
      includes: ['internal/domain/**'],
      forbids: [{ target: 'internal/storage', severity: 'error', rationale: 'The domain depends only on its ports.' }]
    }
  ],
  lint: {
    revision: 'abc123',
    violations: ['internal/domain/order.go:3  domain/internal/storage'],
    unverified: [],
    coverage: 'go 12 imports resolved'
  },
  files: ['internal/domain/order.go', 'internal/app/app.go'],
  recall: ['brief b_1: gap 1 passed over: Not worth a claim']
}

const good: PlannerOutput = {
  summary: 'The cart line gets a Remove button that calls DELETE /cart/items/:id.',
  interfaces: [
    {
      name: 'removeItem',
      signature: 'removeItem(cartId: string, itemId: string): Promise<void>',
      path: 'internal/app/cart.ts',
      new: false,
      callers: 2,
      rules: ['domain/internal/storage']
    }
  ],
  phases: [
    {
      name: 'Remove',
      goal: 'A shopper can take an item out.',
      tasks: [
        {
          id: 'T1',
          title: 'Add the endpoint',
          paths: [
            { path: 'internal/app/cart.ts', new: false },
            { path: 'internal/app/cart.test.ts', new: true }
          ]
        }
      ]
    },
    {
      name: 'Review & acceptance',
      goal: 'Verify the implementation is complete and clean.',
      acceptance: true,
      tasks: [
        {
          id: 'TN',
          title: 'Run krudo feature review and pnpm check; fix all findings',
          paths: [{ path: 'internal/app/cart.ts', new: false }],
          estimated_minutes: 60,
          tdd_checklist: ['Run: pnpm check', 'Run: krudo feature review <id>', 'Verify: exit 0, no findings'],
          acceptance_criteria: ['krudo feature review passes', 'pnpm check clean'],
          drift_policy: 'Stop immediately if files outside the design paths are required.'
        }
      ]
    }
  ],
  decisions: [
    {
      question: 'Remove at once, or after a confirmation?',
      options: ['At once', 'After a confirmation'],
      recommendation: 'At once'
    }
  ]
}

/** A deep copy of the good proposal, changed as asked. */
const proposal = (change: Partial<PlannerOutput>): PlannerOutput => ({
  ...(JSON.parse(JSON.stringify(good)) as PlannerOutput),
  ...change
})

/** A copy of the good proposal whose tasks can be changed without touching the original. */
const withTasks = (tasks: PlannerOutput['phases'][number]['tasks']): PlannerOutput => ({
  ...good,
  phases: [{ ...good.phases[0]!, tasks }]
})

// ---------------------------------------------------------------------------
// The schema (decode)
// ---------------------------------------------------------------------------

it('the schema decodes the minimal proposal and one whose tasks carry every rich field', () => {
  // The Role interface widens the schema's services to unknown; the cast is
  // the one role.ts itself uses to decode through a role.
  const decode = Schema.decodeUnknownSync(planner.schema as any)
  expect(decode(good)).toEqual(good)
  const rich = proposal({
    phases: [
      {
        name: 'Remove',
        goal: 'A shopper can take an item out.',
        id: 'm0',
        deliverables: ['The endpoint takes a cart line out.'],
        tasks: [
          {
            id: 'T1',
            title: 'Add the endpoint',
            paths: [
              { path: 'internal/app/cart.ts', new: false },
              { path: 'internal/app/cart.test.ts', new: true }
            ],
            estimated_minutes: 45,
            style_anchors: [{ path: 'internal/app/cart.ts', lines: '42-62', note: 'the handler style to follow' }],
            instructions: '1. Open the file.\n2. Add the endpoint.',
            tdd_checklist: ['Run: pnpm test', 'Verify: the new test is green.'],
            acceptance_criteria: ['A shopper can remove an item over HTTP.'],
            drift_policy: 'Stop if a file outside the paths is required.'
          }
        ]
      },
      {
        name: 'Review & acceptance',
        goal: 'Verify the work is complete and clean.',
        id: 'm1',
        deliverables: ['A clean pnpm check.'],
        dependencies: ['m0'],
        acceptance: true,
        tasks: [
          {
            id: 'T2',
            title: 'Run the checks',
            paths: [{ path: 'internal/app/cart.ts', new: false }],
            estimated_minutes: 60,
            tdd_checklist: ['Run: pnpm check', 'Verify: exit 0.'],
            acceptance_criteria: ['pnpm check is clean.'],
            drift_policy: 'Stop on any drift.'
          }
        ]
      }
    ]
  })
  expect(decode(rich)).toEqual(rich)
})

// ---------------------------------------------------------------------------
// The Planner's gate (pure)
// ---------------------------------------------------------------------------

it('a well-formed proposal passes the gate', () => {
  expect(planner.gate(good, input)).toEqual([])
})

it('the Planner is a judgment role named planner', () => {
  expect(planner.name).toBe('planner')
  expect(planner.kind).toBe('judgment')
  expect(planner.instructions).toContain('Planner')
  expect(planner.instructions).toContain('A rule this design adds is no rule yet')
})

it('a task with no path is refused', () => {
  const reasons = planner.gate(withTasks([{ id: 'T1', title: 'Add the endpoint', paths: [] }]), input)
  expect(reasons.join('\n')).toContain('Task "T1" lists no path')
})

it('an absolute path, one that climbs with .., one with a backslash and one with a glob are refused', () => {
  for (const path of ['/etc/passwd', '../elsewhere/x.ts', 'src\\app.ts', 'src/**/*.ts']) {
    const reasons = planner.gate(
      withTasks([
        {
          id: 'T1',
          title: 'Add the endpoint',
          paths: [
            { path: 'internal/app/cart.ts', new: false },
            { path, new: false }
          ]
        }
      ]),
      input
    )
    expect(reasons.join('\n'), path).toContain(`is not a path under the krudo root`)
  }
})

it('a phase with no task, a proposal with no phase, and a repeated task id are refused', () => {
  expect(planner.gate(proposal({ phases: [] }), input).join('\n')).toContain('no phase')
  expect(planner.gate({ ...good, phases: [{ name: 'Remove', goal: 'g', tasks: [] }] }, input).join('\n')).toContain(
    'Phase "Remove" has no task'
  )
  const twice = withTasks([
    { id: 'T1', title: 'Add the endpoint', paths: [{ path: 'internal/app/cart.ts', new: false }] },
    { id: 'T1', title: 'Add the test', paths: [{ path: 'internal/app/cart.test.ts', new: true }] }
  ])
  expect(planner.gate(twice, input).join('\n')).toContain('Task id "T1" is used twice')
})

it('a proposal with no acceptance phase is refused', () => {
  const reasons = planner.gate(proposal({ phases: [good.phases[0]!] }), input)
  expect(reasons.join('\n')).toContain('holds 0 acceptance phases')
})

it('a proposal with two acceptance phases is refused', () => {
  const twice = proposal({
    phases: [{ ...good.phases[0]!, acceptance: true }, ...good.phases.slice(1)]
  })
  expect(planner.gate(twice, input).join('\n')).toContain('holds 2 acceptance phases')
})

it('an acceptance phase that is not the last phase is refused', () => {
  const reasons = planner.gate(proposal({ phases: [...good.phases].reverse() }), input)
  expect(reasons.join('\n')).toContain('The acceptance phase is not the last phase')
})

it('an acceptance-phase task with no acceptance criterion is refused', () => {
  const acceptance = good.phases[1]!
  const none = proposal({
    phases: [
      good.phases[0]!,
      {
        ...acceptance,
        tasks: [
          {
            id: 'TN',
            title: 'Run krudo feature review and pnpm check; fix all findings',
            paths: [{ path: 'internal/app/cart.ts', new: false }],
            estimated_minutes: 60,
            tdd_checklist: ['Run: pnpm check', 'Verify: exit 0, no findings'],
            drift_policy: 'Stop immediately if files outside the design paths are required.'
          }
        ]
      }
    ]
  })
  expect(planner.gate(none, input).join('\n')).toContain(
    'Task "TN" of the acceptance phase lists no acceptance criterion'
  )
})

it('an acceptance-phase task with no "Run:" tdd entry is refused', () => {
  const acceptance = good.phases[1]!
  const noRun = proposal({
    phases: [
      good.phases[0]!,
      {
        ...acceptance,
        tasks: [
          {
            ...acceptance.tasks[0]!,
            tdd_checklist: ['Verify: exit 0, no findings']
          }
        ]
      }
    ]
  })
  expect(planner.gate(noRun, input).join('\n')).toContain(
    'Task "TN" of the acceptance phase lists no tdd step with "Run:"'
  )
})

it('an interface with an empty signature, or an annotation that is not layer/target, is refused', () => {
  const blank = proposal({ interfaces: [{ ...good.interfaces[0]!, signature: '   ' }] })
  expect(planner.gate(blank, input).join('\n')).toContain('Interface "removeItem" has no signature')
  for (const rules of [['storage'], ['/storage'], ['domain/'], ['']]) {
    const reasons = planner.gate(proposal({ interfaces: [{ ...good.interfaces[0]!, rules }] }), input)
    expect(reasons.join('\n'), JSON.stringify(rules)).toContain('is not layer/target')
  }
})

it('an interface that is not new and claims no caller count is refused: the blast radius is stated, then checked', () => {
  const rest = { ...good.interfaces[0]! }
  delete (rest as { callers?: number }).callers
  const reasons = planner.gate(proposal({ interfaces: [rest] }), input)
  expect(reasons.join('\n')).toContain('Interface "removeItem" is not new and claims no caller count')
  const fresh = planner.gate(proposal({ interfaces: [{ ...rest, new: true }] }), input)
  expect(fresh).toEqual([])
})

it('an interface whose file no task touches is refused', () => {
  const reasons = planner.gate(
    proposal({ interfaces: [{ ...good.interfaces[0]!, path: 'internal/app/nowhere.ts' }] }),
    input
  )
  expect(reasons.join('\n')).toContain('Interface "removeItem" names internal/app/nowhere.ts, and no task touches it')
})

it('a decision with no question or no recommendation is refused', () => {
  const reasons = planner.gate(proposal({ decisions: [{ question: ' ', options: [], recommendation: 'r' }] }), input)
  expect(reasons.join('\n')).toContain('A decision has no question')
  const none = planner.gate(proposal({ decisions: [{ question: 'q', options: [], recommendation: '' }] }), input)
  expect(none.join('\n')).toContain('has no recommendation')
})

// ---------------------------------------------------------------------------
// The rules draft: the few rules no gate checks, for the user to agree
// ---------------------------------------------------------------------------

it('a proposal with two drafted rules passes the gate', () => {
  const reasons = planner.gate(
    proposal({
      rules: [
        { id: 'R1', text: 'The cart total is rounded half-up in the favour of the shopper.' },
        { id: 'R2', text: 'A removed item stays in the session for one retry.' }
      ]
    }),
    input
  )
  expect(reasons).toEqual([])
})

it('a duplicate rule id and a rule with no text are refused, each with a readable reason', () => {
  const twice = planner.gate(
    proposal({
      rules: [
        { id: 'R1', text: 'The cart total is rounded half-up.' },
        { id: 'R1', text: 'The cart total ignores coupons.' }
      ]
    }),
    input
  )
  expect(twice.join('\n')).toContain('rule id "R1" is used twice')
  const blank = planner.gate(proposal({ rules: [{ id: 'R1', text: '   ' }] }), input)
  expect(blank.join('\n')).toContain('rule "R1" has no text')
})

it('a proposal without rules still passes the gate: the draft is optional', () => {
  expect(planner.gate(good, input)).toEqual([])
})

it('the instructions mention the rules draft', () => {
  expect(planner.instructions).toContain('rules no gate checks')
})

it('renderPlannerInput names the goal, the brief, the layers, the lint, the files and the recall', () => {
  const text = renderPlannerInput(input)
  for (const word of [
    input.goal,
    input.brief!.requirements[0]!,
    'domain',
    'internal/domain/**',
    'internal/storage',
    'abc123',
    'domain/internal/storage',
    'internal/app/app.go',
    'gap 1 passed over'
  ]) {
    expect(text, word).toContain(word)
  }
})

// ---------------------------------------------------------------------------
// The review of a design (tasks against the agreed shape at HEAD)
// ---------------------------------------------------------------------------

const reviewInput: DesignReviewInput = {
  design: { goal: input.goal, summary: good.summary, interfaces: [...good.interfaces], phases: [...good.phases] },
  atHead: {
    revision: 'def456',
    tasks: [
      {
        id: 'T1',
        paths: [
          { path: 'internal/app/cart.ts', exists: true, lines: 40 },
          { path: 'internal/app/cart.test.ts', exists: false, lines: 0 }
        ]
      }
    ],
    implementations: [{ interface: 'removeItem', status: 'implemented', where: 'internal/app/cart.ts:12', detail: '' }]
  },
  gateAnchors: ['internal/app/cart.ts:12'],
  items: []
}

const onCourse: DesignReviewOutput = {
  onCourse: true,
  summary: 'The endpoint is there; the test is not written yet.',
  findings: []
}

it('an on-course review with no finding passes, and a finding with no path is not one', () => {
  expect(designReviewer.gate(onCourse, reviewInput)).toEqual([])
  expect(designReviewer.kind).toBe('judgment')
  expect(designReviewer.name).toBe('planner')
})

it('a finding outside the touched files that exist, or past the end of its file, is refused', () => {
  const elsewhere = {
    ...onCourse,
    onCourse: false,
    findings: [{ path: 'internal/app/other.ts', line: 3, severity: 'warning' as const, text: 't' }]
  }
  expect(designReviewer.gate(elsewhere, reviewInput).join('\n')).toContain(
    'internal/app/other.ts is not a touched file that exists at HEAD'
  )
  const missing = {
    ...onCourse,
    onCourse: false,
    findings: [{ path: 'internal/app/cart.test.ts', line: 1, severity: 'warning' as const, text: 't' }]
  }
  expect(designReviewer.gate(missing, reviewInput).join('\n')).toContain(
    'internal/app/cart.test.ts is not a touched file that exists at HEAD'
  )
  const past = {
    ...onCourse,
    onCourse: false,
    findings: [{ path: 'internal/app/cart.ts', line: 41, severity: 'error' as const, text: 't' }]
  }
  expect(designReviewer.gate(past, reviewInput).join('\n')).toContain('line 41')
  const zero = {
    ...onCourse,
    onCourse: false,
    findings: [{ path: 'internal/app/cart.ts', line: 0, severity: 'error' as const, text: 't' }]
  }
  expect(designReviewer.gate(zero, reviewInput).join('\n')).toContain('line 0')
})

it('a finding that repeats a gate finding at the same line is refused, and onCourse beside a finding is refused', () => {
  const repeat = {
    ...onCourse,
    onCourse: false,
    findings: [{ path: 'internal/app/cart.ts', line: 12, severity: 'error' as const, text: 't' }]
  }
  expect(designReviewer.gate(repeat, reviewInput).join('\n')).toContain(
    'internal/app/cart.ts:12 repeats a finding of the code gates'
  )
  const beside = {
    ...onCourse,
    findings: [{ path: 'internal/app/cart.ts', line: 20, severity: 'error' as const, text: 't' }]
  }
  expect(designReviewer.gate(beside, reviewInput).join('\n')).toContain('onCourse is true beside a finding')
  const blank = {
    ...onCourse,
    onCourse: false,
    findings: [{ path: 'internal/app/cart.ts', line: 20, severity: 'error' as const, text: ' ' }]
  }
  expect(designReviewer.gate(blank, reviewInput).join('\n')).toContain('empty')
})

it('the review input shows the est., criteria and tdd of a rich task, and none for a minimal one', () => {
  const rich = renderDesignReviewInput(reviewInput)
  expect(rich).toContain('  est. 60m')
  expect(rich).toContain('  criteria: krudo feature review passes; pnpm check clean')
  expect(rich).toContain('  tdd: Run: pnpm check; Run: krudo feature review <id>; Verify: exit 0, no findings')
  const minimal = renderDesignReviewInput({
    ...reviewInput,
    design: { ...reviewInput.design, phases: [good.phases[0]!] }
  })
  expect(minimal).not.toContain('est. ')
  expect(minimal).not.toContain('criteria:')
  expect(minimal).not.toContain('tdd:')
})
