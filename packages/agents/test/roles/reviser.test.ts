import { Effect } from 'effect'
import { expect, it } from '@effect/vitest'
import { runRole, type ModelPort } from '../../src/index.js'
import { reviser, renderReviserInput, type ReviserInput, type ReviserOutput } from '../../src/roles/reviser.js'

// ---------------------------------------------------------------------------
// Test infrastructure: a scripted port and minimal inputs
// ---------------------------------------------------------------------------

/** A scripted port that answers from a list in order. */
const makePort = (answers: Array<unknown>): ModelPort => {
  let index = 0
  return {
    ask: () =>
      Effect.sync(() => {
        const answer = answers[index++]
        if (answer instanceof Error) throw answer
        return answer
      })
  }
}

/** A well-formed ReviserInput for a vacuous failure. */
const makeVacuousInput = (overrides?: Partial<ReviserInput>): ReviserInput => ({
  observe: `yield* assert.text(page.getByRole('status'), 'Added to cart')`,
  failedAct: `yield* Effect.promise(() => page.goto('/'))`,
  gateFailure: {
    kind: 'vacuous',
    test: 'A shopper can add an item to the cart',
    message: 'the test is vacuous. The observe still passes when act does nothing.'
  },
  ...overrides
})

/** A well-formed ReviserInput for a typecheck failure. */
const makeTypecheckInput = (overrides?: Partial<ReviserInput>): ReviserInput => ({
  observe: `yield* assert.json(response, { status: 201 })`,
  failedAct: `const r = yield* client.createCart({ userId: undefined })`,
  gateFailure: {
    kind: 'typecheck',
    file: 'krudo/CART-R.add-to-cart.ts',
    line: 12,
    message: "Argument of type '{ userId: undefined }' is not assignable to parameter of type 'CreateCartInput'."
  },
  ...overrides
})

/** A well-formed change output. */
const goodChange: ReviserOutput = {
  kind: 'change',
  act: `yield* Effect.promise(() => page.getByRole('button', { name: 'Add to cart' }).click())`,
  reason: 'Navigating to / does nothing; act must click the Add to cart button for observe to have something to check'
}

/** A well-formed cannot-fix output. */
const goodCannotFix: ReviserOutput = {
  kind: 'cannot-fix',
  reason: 'The API endpoint does not exist yet and observe requires a 201 response; act cannot produce that'
}

// ---------------------------------------------------------------------------
// renderReviserInput tests
// ---------------------------------------------------------------------------

it('the rendered input carries the observe, failedAct, and gate failure kind', () => {
  const input = makeVacuousInput()
  const rendered = renderReviserInput(input)
  expect(rendered).toContain(input.observe)
  expect(rendered).toContain(input.failedAct)
  expect(rendered).toContain('vacuous')
  expect(rendered).toContain(input.gateFailure.kind)
})

it('the rendered input for a typecheck failure carries the file, line, and message', () => {
  const input = makeTypecheckInput()
  const rendered = renderReviserInput(input)
  expect(rendered).toContain('typecheck')
  expect(rendered).toContain((input.gateFailure as { file: string }).file)
  expect(rendered).toContain(String((input.gateFailure as { line: number }).line))
  expect(rendered).toContain((input.gateFailure as { message: string }).message)
})

it('the rendered input for an observe-asserts-nothing failure carries the boundary', () => {
  const input = makeVacuousInput({
    gateFailure: { kind: 'observe-asserts-nothing', boundary: 'Web' }
  })
  const rendered = renderReviserInput(input)
  expect(rendered).toContain('observe-asserts-nothing')
  expect(rendered).toContain('Web')
})

// ---------------------------------------------------------------------------
// Gate tests (pure, no effects)
// ---------------------------------------------------------------------------

it('a change that differs from failedAct passes the gate', () => {
  const reasons = reviser.gate(goodChange, makeVacuousInput())
  expect(reasons).toHaveLength(0)
})

it('a change whose act is identical to failedAct is refused by the gate', () => {
  const input = makeVacuousInput()
  const unchanged: ReviserOutput = {
    kind: 'change',
    act: input.failedAct,
    reason: 'nothing actually changed'
  }
  const reasons = reviser.gate(unchanged, input)
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/same|unchanged|identical/i)
})

it('a change whose act is empty is refused by the gate', () => {
  const empty: ReviserOutput = {
    kind: 'change',
    act: '',
    reason: 'some reason'
  }
  const reasons = reviser.gate(empty, makeVacuousInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('a change with no act field is refused by the gate', () => {
  const noAct: ReviserOutput = {
    kind: 'change',
    reason: 'some reason'
  }
  const reasons = reviser.gate(noAct, makeVacuousInput())
  expect(reasons.length).toBeGreaterThan(0)
})

it('a cannot-fix with a reason passes the gate', () => {
  const reasons = reviser.gate(goodCannotFix, makeVacuousInput())
  expect(reasons).toHaveLength(0)
})

it('a cannot-fix with an empty reason is refused by the gate', () => {
  const noReason: ReviserOutput = {
    kind: 'cannot-fix',
    reason: ''
  }
  const reasons = reviser.gate(noReason, makeVacuousInput())
  expect(reasons.length).toBeGreaterThan(0)
  expect(reasons.join(' ')).toMatch(/reason/i)
})

it.effect('the Schema refuses an output that is neither a change nor a cannot-fix', () =>
  Effect.gen(function* () {
    const bad = { kind: 'unknown', act: 'something' }
    const port = makePort([bad])
    const proposal = yield* runRole(reviser, makeVacuousInput(), reviser.instructions, port, { attempts: 1 })
    expect(proposal.status).toBe('refused')
    expect(proposal.reasons.length).toBeGreaterThan(0)
  })
)

// ---------------------------------------------------------------------------
// runRole tests
// ---------------------------------------------------------------------------

it.effect('runRole proposes a change on a vacuous claim on the first answer', () =>
  Effect.gen(function* () {
    const port = makePort([goodChange])
    const input = makeVacuousInput()
    const proposal = yield* runRole(reviser, input, renderReviserInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect(proposal.reasons).toHaveLength(0)
    expect((proposal.output as ReviserOutput)?.kind).toBe('change')
    expect((proposal.output as ReviserOutput)?.act).toBe(goodChange.act)
  })
)

it.effect('runRole proposes a change on a typecheck failure on the first answer', () =>
  Effect.gen(function* () {
    const changeForTypecheck: ReviserOutput = {
      kind: 'change',
      act: `const r = yield* client.createCart({ userId: 'user-1' })`,
      reason: 'userId must be a string, not undefined'
    }
    const port = makePort([changeForTypecheck])
    const input = makeTypecheckInput()
    const proposal = yield* runRole(reviser, input, renderReviserInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect((proposal.output as ReviserOutput)?.kind).toBe('change')
  })
)

it.effect('runRole proposes cannot-fix when the act cannot be fixed', () =>
  Effect.gen(function* () {
    const port = makePort([goodCannotFix])
    const input = makeTypecheckInput()
    const proposal = yield* runRole(reviser, input, renderReviserInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect((proposal.output as ReviserOutput)?.kind).toBe('cannot-fix')
    expect((proposal.output as ReviserOutput)?.reason).toBeTruthy()
  })
)

it.effect('runRole retries when the first answer has act identical to failedAct, and succeeds on the second', () =>
  Effect.gen(function* () {
    const input = makeVacuousInput()
    // First answer is gate-rejected (identical act), second is a valid change.
    const unchanged: ReviserOutput = { kind: 'change', act: input.failedAct, reason: 'nothing changed' }
    const port = makePort([unchanged, goodChange])
    const proposal = yield* runRole(reviser, input, renderReviserInput(input), port)
    expect(proposal.status).toBe('proposed')
    expect((proposal.output as ReviserOutput)?.kind).toBe('change')
  })
)

it.effect('runRole is refused when the model keeps returning identical act past the attempt limit', () =>
  Effect.gen(function* () {
    const input = makeVacuousInput()
    const unchanged: ReviserOutput = { kind: 'change', act: input.failedAct, reason: 'nothing changed' }
    // All 3 answers gate-rejected.
    const port = makePort([unchanged, unchanged, unchanged])
    const proposal = yield* runRole(reviser, input, renderReviserInput(input), port, { attempts: 3 })
    expect(proposal.status).toBe('refused')
    expect(proposal.reasons.length).toBeGreaterThan(0)
  })
)
