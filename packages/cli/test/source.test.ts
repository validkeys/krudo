import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type ClaimSource, readClaimSource, replaceRange } from '../src/source.js'

const repo = join(import.meta.dirname, '../../..')
const addToCartPath = join(repo, 'examples/cart/krudo/CART-R.add-to-cart.ts')
const addToCartText = readFileSync(addToCartPath, 'utf8')

const assertClaims = (result: ReturnType<typeof readClaimSource>): ReadonlyArray<ClaimSource> => {
  if ('error' in result) throw new Error(`unexpected error: ${result.error}`)
  return result.claims
}

describe('readClaimSource on examples/cart/krudo/CART-R.add-to-cart.ts', () => {
  it('reads one claim, exported as addToCart, with three executors in order', () => {
    const claims = assertClaims(readClaimSource(addToCartPath, addToCartText))
    expect(claims).toHaveLength(1)
    const claim = claims[0]!
    expect(claim.export).toBe('addToCart')
    expect(claim.executors).toHaveLength(3)
    expect(claim.executors[0]!.tag).toBe('App')
    expect(claim.executors[1]!.tag).toBe('Api')
    expect(claim.executors[2]!.tag).toBe('Web')
  })

  it('the givens are shopper and cart', () => {
    const claims = assertClaims(readClaimSource(addToCartPath, addToCartText))
    expect(claims[0]!.givens).toEqual(['shopper', 'cart'])
  })

  it('each act text starts with Effect.gen(function* () {', () => {
    const claims = assertClaims(readClaimSource(addToCartPath, addToCartText))
    for (const executor of claims[0]!.executors) {
      expect(executor.act.trimStart()).toMatch(/^Effect\.gen\(function\*\s*\(\)\s*\{/)
    }
  })

  it('each observe text matches what the file has at the given range', () => {
    const claims = assertClaims(readClaimSource(addToCartPath, addToCartText))
    for (const executor of claims[0]!.executors) {
      const sliced = addToCartText.slice(executor.observeRange.start, executor.observeRange.end)
      expect(sliced).toBe(executor.observe)
    }
  })

  it('replaceRange on the first actRange gives a text where that act is replaced and all other bytes are the same', () => {
    const claims = assertClaims(readClaimSource(addToCartPath, addToCartText))
    const executor = claims[0]!.executors[0]!
    const replacement = 'Effect.void'
    const newText = replaceRange(addToCartText, executor.actRange, replacement)
    expect(newText.slice(executor.actRange.start, executor.actRange.start + replacement.length)).toBe(replacement)
    expect(newText.slice(0, executor.actRange.start)).toBe(addToCartText.slice(0, executor.actRange.start))
    expect(newText.slice(executor.actRange.start + replacement.length)).toBe(addToCartText.slice(executor.actRange.end))
  })

  it('a file with a syntax error gives { error } naming the parse problem', () => {
    const result = readClaimSource('bad.ts', 'export const x = !!!')
    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error.length).toBeGreaterThan(0)
    }
  })

  it('a spec with a spread gives unreadable with a reason', () => {
    const text = `import { executor, requirement } from '@krudo/core'
import { F } from './f.js'
import { App } from './app.js'
export const r = requirement('R', F).pipe(
  executor(App, { act: Effect.void, ...opts })
)`
    const claims = assertClaims(readClaimSource('test.ts', text))
    expect(claims.length).toBeGreaterThan(0)
    expect(claims[0]!.unreadable).toBeDefined()
  })

  it('a spec with a shorthand property gives unreadable with a reason', () => {
    const text = `import { executor, requirement } from '@krudo/core'
import { F } from './f.js'
import { App } from './app.js'
export const r = requirement('R', F).pipe(
  executor(App, { act, observe })
)`
    const claims = assertClaims(readClaimSource('test.ts', text))
    expect(claims.length).toBeGreaterThan(0)
    expect(claims[0]!.unreadable).toBeDefined()
  })
})
