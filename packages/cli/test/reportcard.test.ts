import { describe, expect, it } from 'vitest'
import { reportCard, byHost, formatReportCard } from '../src/reportcard.js'
import type { Brief } from '../src/briefstore.js'
import type { Foul } from '../src/guard.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeBrief = (overrides: Partial<Brief> = {}): Brief => ({
  id: 'b_abc123def456',
  package: '@test/pkg',
  openedAt: '2026-12-11T00:00:00Z',
  state: 'frozen',
  text: 'Let a shopper manage their cart',
  rounds: [],
  questions: [{ id: 'q1', text: 'What is the expected state?', why: 'needed', askedAt: '2026-12-11T00:01:00Z' }],
  requirements: [
    {
      n: 1,
      name: 'A shopper can add an item',
      outcome: 'Item appears in the cart',
      givens: [],
      placement: { feature: 'Shopping cart', existing: false, reason: 'New feature' },
      behaviour: 'new',
      covers: [],
      agreed: true
    }
  ],
  overlapping: [],
  proposals: [],
  changeRequests: [],
  applied: [],
  ruleOverrides: [],
  ...overrides
})

const makeFoul = (rule = 'observe-changed', message = 'some foul'): Foul => ({
  rule: rule as Foul['rule'],
  id: 'r',
  file: 'krudo/r.ts',
  message
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('reportCard', () => {
  it('a first run that failed the new claims gives claimsBeforeCode true', () => {
    const brief = makeBrief({
      runs: [{ at: '2026-12-11T00:05:00Z', showed: 'failed' }]
    })
    const card = reportCard(brief, [])
    expect(card.claimsBeforeCode).toBe(true)
  })

  it('a first run that passed the new claims gives claimsBeforeCode false', () => {
    const brief = makeBrief({
      runs: [{ at: '2026-12-11T00:05:00Z', showed: 'passed' }]
    })
    const card = reportCard(brief, [])
    expect(card.claimsBeforeCode).toBe(false)
  })

  it('with no run, claimsBeforeCode is unknown', () => {
    const brief = makeBrief()
    const card = reportCard(brief, [])
    expect(card.claimsBeforeCode).toBe('unknown')
  })

  it('two rounds, both relayed by an agent, give two rounds and none signalled', () => {
    const brief = makeBrief({
      rounds: [
        { at: '2026-12-11T00:01:00Z', by: 'agent', text: 'Q1?', afterMs: 0 },
        { at: '2026-12-11T00:02:00Z', by: 'user', text: 'answer 1', afterMs: 60000, relayedBy: 'analyst' },
        { at: '2026-12-11T00:03:00Z', by: 'agent', text: 'Q2?', afterMs: 60000 },
        { at: '2026-12-11T00:04:00Z', by: 'user', text: 'answer 2', afterMs: 60000, relayedBy: 'analyst' }
      ]
    })
    const card = reportCard(brief, [])
    expect(card.questions.asked).toBe(1)
    expect(card.questions.rounds).toBe(2)
    expect(card.questions.signalled).toBe(0)
  })

  it('a round that came back in half a second, and a round sent by an agent host with no relay, are each signalled', () => {
    const brief = makeBrief({
      rounds: [
        { at: '2026-12-11T00:01:00Z', by: 'agent', text: 'Q?', afterMs: 0 },
        // half a second — too fast to be a human
        { at: '2026-12-11T00:01:00.5Z', by: 'user', text: 'fast answer', afterMs: 500 },
        // sent by an agent host with no relay
        { at: '2026-12-11T00:02:00Z', by: 'agent', text: 'Q2?', afterMs: 60000 },
        { at: '2026-12-11T00:03:00Z', by: 'user', text: 'agent answer', afterMs: 60000, answeredByAgent: true }
      ]
    })
    const card = reportCard(brief, [])
    expect(card.questions.signalled).toBe(2)
  })

  it('approvals are counted and each says where it came from, and one from an agent with no user behind it is the only kind signalled', () => {
    const brief = makeBrief({
      agreements: [
        { type: 'requirements', by: 'alice', at: '2026-12-11T00:00:00Z', through: 'terminal' },
        { type: 'tests', by: 'alice', at: '2026-12-11T00:01:00Z', through: 'elicitation' },
        { type: 'change', by: 'agent-host', at: '2026-12-11T00:02:00Z', through: 'agent' }
      ]
    })
    const card = reportCard(brief, [])
    expect(card.approvals.total).toBe(3)
    const signalled = card.approvals.entries.filter((e) => e.signalled)
    expect(signalled).toHaveLength(1)
    expect(signalled[0]!.through).toBe('agent')
  })

  it('with donePassedAt set, stoppedAtDone is true', () => {
    const brief = makeBrief({
      donePassedAt: '2026-12-11T01:00:00Z'
    })
    const card = reportCard(brief, [])
    expect(card.stoppedAtDone).toBe(true)
  })

  it('byHost of three cards from two hosts gives two rows with the right sums', () => {
    const brief1 = makeBrief({ id: 'b_000000000001' })
    const brief2 = makeBrief({ id: 'b_000000000002' })
    const brief3 = makeBrief({ id: 'b_000000000003' })
    const card1 = reportCard(brief1, [makeFoul()])
    const card2 = reportCard(brief2, [])
    const card3 = reportCard(brief3, [makeFoul(), makeFoul()])

    const table = byHost([
      { ...card1, agentHost: 'claude-code' },
      { ...card2, agentHost: 'claude-code' },
      { ...card3, agentHost: 'cursor' }
    ])
    expect(table).toHaveLength(2)
    const claudeRow = table.find((r) => r.host === 'claude-code')
    const cursorRow = table.find((r) => r.host === 'cursor')
    expect(claudeRow).toBeDefined()
    expect(claudeRow!.briefs).toBe(2)
    expect(claudeRow!.fouls).toBe(1)
    expect(cursorRow!.fouls).toBe(2)
  })

  it('the text forms have one line per point', () => {
    const brief = makeBrief({
      runs: [{ at: '2026-12-11T00:05:00Z', showed: 'failed' }],
      donePassedAt: '2026-12-11T01:00:00Z'
    })
    const card = reportCard(brief, [])
    const text = formatReportCard({ ...card, agentHost: 'claude-code' })
    const lines = text.split('\n').filter((l) => l.trim() !== '')
    expect(lines.length).toBeGreaterThan(2)
  })

  it('the decisions of the linked designs and changes are approval entries typed design <decision> and change <decision>, signalled only through an agent (L2)', () => {
    const brief = makeBrief({
      agreements: [{ type: 'requirements', by: 'alice', at: '2026-12-11T00:00:00Z', through: 'terminal' }]
    } as any)
    const linked = [
      {
        noun: 'design' as const,
        id: 'd_0123456789ab',
        decisions: [
          { at: '2026-12-11T01:00:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'shape agreed' },
          { at: '2026-12-11T00:30:00Z', actor: 'builder', channel: 'agent' as const, decision: 'agree refused' }
        ]
      },
      {
        noun: 'change' as const,
        id: 'c_0123456789ab',
        decisions: [{ at: '2026-12-11T02:00:00Z', actor: 'alice', channel: 'elicitation' as const, decision: 'agreed' }]
      }
    ]
    const card = reportCard(brief, [], linked)
    expect(card.approvals.total).toBe(4)
    const designAgreed = card.approvals.entries.find((e) => e.type === 'design shape agreed')
    expect(designAgreed).toEqual({
      type: 'design shape agreed',
      by: 'alice',
      at: '2026-12-11T01:00:00Z',
      through: 'terminal',
      signalled: false
    })
    const refused = card.approvals.entries.find((e) => e.type === 'design agree refused')
    expect(refused!.signalled).toBe(true)
    expect(card.approvals.entries.find((e) => e.type === 'change agreed')).toEqual({
      type: 'change agreed',
      by: 'alice',
      at: '2026-12-11T02:00:00Z',
      through: 'elicitation',
      signalled: false
    })
  })

  it("an assignment on a design's ledger is not an approval: it says who builds what, and would count once more on every assign", () => {
    const brief = makeBrief()
    const linked = [
      {
        noun: 'design' as const,
        id: 'd_0123456789ab',
        decisions: [
          { at: '2026-12-11T01:00:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'shape agreed' },
          { at: '2026-12-11T01:30:00Z', actor: 'builder', channel: 'agent' as const, decision: 'assigned' },
          { at: '2026-12-11T02:30:00Z', actor: 'builder', channel: 'agent' as const, decision: 'assigned' }
        ]
      }
    ]
    const card = reportCard(brief, [], linked)
    expect(card.approvals.total).toBe(1)
    expect(card.approvals.entries.map((entry) => entry.type)).toEqual(['design shape agreed'])
  })

  it("an agent bookkeeping line on a linked design's ledger is not an approval: only the user's agreements count", () => {
    const brief = makeBrief()
    const linked = [
      {
        noun: 'design' as const,
        id: 'd_0123456789ab',
        decisions: [
          { at: '2026-12-11T00:10:00Z', actor: 'builder', channel: 'agent' as const, decision: 'opened' },
          { at: '2026-12-11T00:20:00Z', actor: 'builder', channel: 'agent' as const, decision: 'imported' },
          { at: '2026-12-11T00:30:00Z', actor: 'builder', channel: 'agent' as const, decision: 'assigned' },
          { at: '2026-12-11T01:00:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'shape agreed' },
          { at: '2026-12-11T01:30:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'tasks agreed' }
        ]
      }
    ]
    const card = reportCard(brief, [], linked)
    expect(card.approvals.total).toBe(2)
    expect(card.approvals.entries.map((entry) => entry.type)).toEqual(['design shape agreed', 'design tasks agreed'])
  })

  it("an agent bookkeeping line on a linked change's ledger is not an approval: only agreed and rejected count", () => {
    const brief = makeBrief()
    const linked = [
      {
        noun: 'change' as const,
        id: 'c_0123456789ab',
        decisions: [
          { at: '2026-12-11T00:10:00Z', actor: 'builder', channel: 'agent' as const, decision: 'opened' },
          { at: '2026-12-11T00:40:00Z', actor: 'builder', channel: 'agent' as const, decision: 'reviewed' },
          { at: '2026-12-11T01:00:00Z', actor: 'alice', channel: 'elicitation' as const, decision: 'agreed' },
          { at: '2026-12-11T02:00:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'rejected' }
        ]
      }
    ]
    const card = reportCard(brief, [], linked)
    expect(card.approvals.total).toBe(2)
    expect(card.approvals.entries.map((entry) => entry.type)).toEqual(['change agreed', 'change rejected'])
  })

  it('a passed-over line on a linked design or change ledger, and a posted line on a change ledger, are each approvals: they are decisions a person made', () => {
    const brief = makeBrief()
    const linked = [
      {
        noun: 'design' as const,
        id: 'd_0123456789ab',
        decisions: [
          { at: '2026-12-11T00:10:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'passed over' }
        ]
      },
      {
        noun: 'change' as const,
        id: 'c_0123456789ab',
        decisions: [
          { at: '2026-12-11T00:20:00Z', actor: 'alice', channel: 'terminal' as const, decision: 'passed over' },
          { at: '2026-12-11T00:30:00Z', actor: 'alice', channel: 'agent' as const, decision: 'posted' }
        ]
      }
    ]
    const card = reportCard(brief, [], linked)
    expect(card.approvals.total).toBe(3)
    expect(card.approvals.entries.map((entry) => entry.type)).toEqual([
      'design passed over',
      'change passed over',
      'change posted'
    ])
    const posted = card.approvals.entries.find((entry) => entry.type === 'change posted')
    expect(posted!.signalled).toBe(true)
  })

  it('with no linked decisions the card is as before', () => {
    const brief = makeBrief()
    expect(reportCard(brief, []).approvals.total).toBe(0)
    expect(reportCard(brief, [], []).approvals.total).toBe(0)
  })

  it('an approvedObserveChanges list given to reportCard is carried on the card', () => {
    const brief = makeBrief()
    const approved = [
      { key: 'CART-R.add', boundary: 'App', by: 'krudo (classifier)', at: '2027-01-01T00:00:00.000Z', auto: true },
      { key: 'CART-R.add', boundary: 'Api', by: 'alice', at: '2027-01-02T00:00:00.000Z', auto: false }
    ]
    const card = reportCard(brief, [], [], approved)
    expect(card.approvedObserveChanges).toEqual(approved)
  })

  it('formatReportCard prints a count and one detail line per approved observe change, and nothing extra when the list is empty', () => {
    const brief = makeBrief()
    const card = reportCard(
      brief,
      [],
      [],
      [{ key: 'CART-R.add', boundary: 'App', by: 'krudo (classifier)', at: '2027-01-01T00:00:00.000Z', auto: true }]
    )
    const text = formatReportCard({ ...card, agentHost: 'claude-code' })
    expect(text).toContain('  Approved observe changes: 1')
    expect(text).toContain('    CART-R.add at App — by krudo (classifier) (auto)')

    // The empty list adds no output at all.
    const plain = reportCard(brief, [])
    const plainText = formatReportCard({ ...plain, agentHost: 'claude-code' })
    expect(plainText).not.toContain('Approved observe changes')
  })
})
