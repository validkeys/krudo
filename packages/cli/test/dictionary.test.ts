import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { givenNames, toDictionary, sliceDictionary } from '../src/dictionary.js'
import { renderDictionary } from '../../agents/src/index.js'
import type { Index } from '../src/claims.js'
import type { Claim, FeatureExport } from '../src/claims.js'
import { slug } from '@krudo/core'

// ---------------------------------------------------------------------------
// Fixture helpers — mirrors lint.test.ts builders
// ---------------------------------------------------------------------------

const claim = (name: string, feature: string, dir: string, patch: Partial<Claim> = {}): Claim => ({
  id: [slug(feature), slug(name)].join('.'),
  name,
  feature,
  domain: undefined,
  system: undefined,
  export: name,
  file: `${dir}/features/${slug(feature)}.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  givens: ['shopper'],
  registrationCount: 1,
  executors: ['App'],
  meta: { outcome: 'fulfilled' },
  context: undefined,
  ...patch
})

const featureExport = (name: string, dir: string, context?: string): FeatureExport => ({
  id: slug(name),
  name,
  domain: undefined,
  system: undefined,
  export: name,
  file: `${dir}/features/${slug(name)}.feature.ts`,
  package: dir.split('/').at(-1)!,
  dir,
  context: context ?? 'Feature context.'
})

// ---------------------------------------------------------------------------
// A minimal index with two claims under "Cart" and one empty feature "Stock"
// ---------------------------------------------------------------------------

const PKG_DIR = 'packages/shop'

const idx: Index = {
  root: '/repo',
  claims: [
    claim('I can add a product to my shopping cart', 'Shopping cart', PKG_DIR),
    claim('I cannot add an out-of-stock product', 'Shopping cart', PKG_DIR, {
      meta: { outcome: 'constrained' }
    })
  ],
  features: [
    featureExport('Shopping cart', PKG_DIR, 'Customers can manage their cart.'),
    featureExport('Stock', PKG_DIR, 'Inventory management.')
  ],
  errors: [],
  systems: [],
  domains: []
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('toDictionary', () => {
  it('the two claims of the cart feature are under one feature, in index order', () => {
    const dict = toDictionary(idx, PKG_DIR)
    const cartFeature = dict.features.find((f) => f.name === 'Shopping cart')
    expect(cartFeature).toBeDefined()
    expect(cartFeature!.claims).toHaveLength(2)
    expect(cartFeature!.claims[0]!.name).toBe('I can add a product to my shopping cart')
    expect(cartFeature!.claims[1]!.name).toBe('I cannot add an out-of-stock product')
  })

  it('a claim with no executor has empty boundaries', () => {
    const noExecIdx: Index = {
      ...idx,
      claims: [claim('I can add a product to my shopping cart', 'Shopping cart', PKG_DIR, { executors: [] })]
    }
    const dict = toDictionary(noExecIdx, PKG_DIR)
    const cartFeature = dict.features.find((f) => f.name === 'Shopping cart')!
    expect(cartFeature.claims[0]!.boundaries).toEqual([])
  })

  it('a feature without a claim is still there with no claims', () => {
    const dict = toDictionary(idx, PKG_DIR)
    const stock = dict.features.find((f) => f.name === 'Stock')
    expect(stock).toBeDefined()
    expect(stock!.claims).toHaveLength(0)
  })

  it('keeps the claims of that package only', () => {
    const mixed: Index = {
      ...idx,
      claims: [...idx.claims, claim('I am elsewhere', 'Elsewhere', 'packages/other', { package: '@test/other' })]
    }
    const dict = toDictionary(mixed, PKG_DIR)
    const names = dict.features.flatMap((f) => f.claims.map((c) => c.name))
    expect(names).not.toContain('I am elsewhere')
    expect(names).toHaveLength(2)
    expect(dict.package).toBe('shop')
  })
})

describe('givenNames', () => {
  it('lists each given once, in order of first use, and skips one exported from nowhere', () => {
    const withGivens: Index = {
      ...idx,
      claims: [
        claim('A', 'F', PKG_DIR, { givens: ['shopper', 'cart'] }),
        claim('B', 'F', PKG_DIR, { givens: ['cart', null, 'product'] })
      ]
    }
    expect(givenNames(withGivens)).toEqual(['shopper', 'cart', 'product'])
  })
})

describe('sliceDictionary', () => {
  it('sliceDictionary by feature gives that feature alone', () => {
    const dict = toDictionary(idx, PKG_DIR)
    const sliced = sliceDictionary(dict, { feature: 'Shopping cart' })
    expect(sliced.features).toHaveLength(1)
    expect(sliced.features[0]!.name).toBe('Shopping cart')
  })
})

describe('renderDictionary', () => {
  it('renderDictionary of the cart puts the context before its claims', () => {
    const dict = toDictionary(idx, PKG_DIR)
    const text = renderDictionary(dict)
    const ctxIndex = text.indexOf('Customers can manage their cart.')
    const claimIndex = text.indexOf('I can add a product to my shopping cart')
    expect(ctxIndex).toBeGreaterThanOrEqual(0)
    expect(claimIndex).toBeGreaterThan(ctxIndex)
  })

  it('a claim shows its id when it has no code, its code when it has one, then its givens and boundaries', () => {
    const coded: Index = {
      ...idx,
      claims: [
        claim('I can add a product to my shopping cart', 'Shopping cart', PKG_DIR, { code: 'CART-R.add-to-cart' }),
        claim('I cannot add an out-of-stock product', 'Shopping cart', PKG_DIR, { meta: { outcome: 'constrained' } })
      ]
    }
    const text = renderDictionary(toDictionary(coded, PKG_DIR))
    expect(text).toContain('- I can add a product to my shopping cart [fulfilled] (CART-R.add-to-cart)')
    expect(text).toContain('- I cannot add an out-of-stock product [constrained]')
    expect(text).toContain('(shopping-cart.i-cannot-add-an-out-of-stock-product)')
    expect(text).toContain('given shopper; at App')
  })

  it('a feature shows its code, labelled, and where it sits in the system and domain', () => {
    const placed: Index = {
      ...idx,
      features: [
        { ...idx.features[0]!, code: 'CART-F.shopping-cart', system: 'Mall', domain: 'Wing' },
        ...idx.features.slice(1)
      ]
    }
    const text = renderDictionary(toDictionary(placed, PKG_DIR))
    expect(text).toContain('## Shopping cart\ncode CART-F.shopping-cart\nMall › Wing')
  })
})

describe('packages/agents has no import from another krudo package', () => {
  it('packages/agents/package.json has no @krudo/* in dependencies', () => {
    const pkgJson = JSON.parse(readFileSync(join(import.meta.dirname, '../../agents/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const deps = { ...pkgJson.dependencies, ...pkgJson.devDependencies }
    const krudoDeps = Object.keys(deps).filter((k) => k.startsWith('@krudo/'))
    expect(krudoDeps).toEqual([])
  })
})
