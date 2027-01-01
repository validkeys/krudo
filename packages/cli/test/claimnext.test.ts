import { join } from 'node:path'
import { expect, it } from '@effect/vitest'
import { afterEach, describe, vi } from 'vitest'
import type { Evidence } from '@krudo/core'
import { runEffect } from '../src/command.js'
import { makeClaimNext } from '../src/claimnext.js'
import { index } from '../src/claims.js'
import { readLatest } from '../src/evidence.js'
import { resolveWorkspace } from '../src/workspace.js'
import type * as EvidenceMod from '../src/evidence.js'

// readLatest is replaced so a test can hand claim next an evidence file
// without writing one into the fixture that other test files read.
vi.mock('../src/evidence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof EvidenceMod>()),
  readLatest: vi.fn()
}))

const workspace = join(import.meta.dirname, 'fixtures/workspace')
const shopDir = join(workspace, 'packages/shop')

describe('claim next picks the first claim that is not fully proven', () => {
  afterEach(() => vi.mocked(readLatest).mockReset())

  const claimsOf = async (): Promise<Array<{ id: string; code: string | undefined }>> => {
    const w = await runEffect(resolveWorkspace({ start: workspace, root: shopDir }))
    const indexed = await runEffect(index(w))
    return indexed.claims.map((c) => ({ id: c.id, code: c.code }))
  }

  it('a claim passed at one boundary and skipped at another is not offered', async () => {
    const claims = await claimsOf()
    const target = claims[0]!
    // The other claims carry records proven under both the old and the new
    // rule, so the stale-evidence early return in claimnext.ts (which fires
    // when most candidates have never run) cannot intercept, and the claim
    // under test is the only variable.
    const settled: Array<Evidence> = claims
      .slice(1)
      .map((c) => ({ id: c.id, boundary: 'api', vacuous: false, status: 'passed', executorIndex: 0 }))
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [
        { id: target.id, boundary: 'api', vacuous: false, status: 'passed', executorIndex: 0 },
        { id: target.id, boundary: 'web', vacuous: false, status: 'skipped', executorIndex: 0 },
        ...settled
      ]
    })
    const { run } = makeClaimNext()
    const result = await run(['--root', workspace, '--json'], workspace)
    expect(result.result.found).toBe(false)
    expect(result.exit).toBe(1)
  })

  it('a claim failed at one boundary and skipped at another is offered, by its code', async () => {
    const claims = await claimsOf()
    const target = claims[0]!
    // As above: the other claims are settled so only the claim under test varies.
    const settled: Array<Evidence> = claims
      .slice(1)
      .map((c) => ({ id: c.id, boundary: 'api', vacuous: false, status: 'passed', executorIndex: 0 }))
    vi.mocked(readLatest).mockReturnValue({
      at: '2026-12-14T00:00:00.000Z',
      root: workspace,
      known: {},
      records: [
        { id: target.id, boundary: 'api', vacuous: false, status: 'failed', executorIndex: 0 },
        { id: target.id, boundary: 'web', vacuous: false, status: 'skipped', executorIndex: 0 },
        ...settled
      ]
    })
    const { run } = makeClaimNext()
    const result = await run(['--root', workspace, '--json'], workspace)
    expect(result.result.found).toBe(true)
    expect(result.exit).toBe(0)
    expect(result.result.code).toBe(target.code ?? target.id)
  })
})
