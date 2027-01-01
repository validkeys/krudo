import { join } from 'node:path'
import { expect, it } from 'vitest'
import { makeClaimBrief } from '../src/claimbrief.js'

// The fixture workspace: one claim with two executors on the Cli boundary
// (slot 0 failed, slot 1 passed), a fulfilled claim at each slot, and a
// unique-boundary claim whose evidence predates executorIndex.
const fixture = join(import.meta.dirname, 'fixtures', 'claimbrief')

const briefOf = async (claim: string) => makeClaimBrief().run(['--root', fixture, claim], fixture)

it('each same-boundary executor reads its own slot, not the last record of the boundary', async () => {
  const { result } = await briefOf('checkout.i-can-pay-twice-at-the-counter')
  const [first, second] = result.executors
  expect(first?.slot).toBe('Cli#0')
  expect(first?.boundary).toBe('Cli[0]')
  expect(first?.status).toBe('failed')
  expect(second?.slot).toBe('Cli#1')
  expect(second?.boundary).toBe('Cli[1]')
  expect(second?.status).toBe('passed')
  expect(result.failingBoundaries).toEqual(['Cli[0]'])
  expect(result.done).toBe(false)
})

it('the failing executor carries the failure message of its own slot', async () => {
  const { result } = await briefOf('checkout.i-can-pay-twice-at-the-counter')
  expect(result.executors[0]?.failure).toBe('expected 3750, got 4500')
  expect(result.executors[1]?.failure).toBeUndefined()
})

it('a claim whose records predate executorIndex reads as slot 0 with bare labels', async () => {
  const { result, exit } = await briefOf('checkout.i-can-pay-anywhere-at-the-counter')
  expect(result.executors.map((e) => [e.slot, e.boundary, e.status])).toEqual([
    ['Cli#0', 'Cli', 'passed'],
    ['Api#0', 'Api', 'passed']
  ])
  expect(result.done).toBe(true)
  expect(exit).toBe(0)
})

it('the model is the fulfilled claim that passed the failing executor slot, not merely its boundary', async () => {
  const { result } = await briefOf('checkout.i-can-pay-twice-at-the-counter')
  // card.feature.ts sorts first and passes the boundary's name but not its slot.
  expect(result.model?.name).toBe('I can pay once at the counter')
  expect(result.model?.boundary).toBe('Cli')
  expect(result.model?.file).toBe('features/settled.feature.ts')
})
