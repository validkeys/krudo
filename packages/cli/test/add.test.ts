import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inferNamespace, resolveNamespace, toCamelCase, toPascalCase } from '../src/add.js'
import { UsageError } from '../src/command.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-add-')))
  dirs.push(dir)
  return dir
}

describe('toPascalCase', () => {
  it('capitalizes every word', () => {
    expect(toPascalCase('Shopping cart')).toBe('ShoppingCart')
    expect(toPascalCase('Payments')).toBe('Payments')
    expect(toPascalCase("shopper's-own-cart")).toBe('ShopperSOwnCart')
  })

  it('splits on any run of non-alphanumerics', () => {
    expect(toPascalCase('  pay  &  bill  ')).toBe('PayBill')
  })

  it('maps empty to empty', () => {
    expect(toPascalCase('')).toBe('')
  })
})

describe('toCamelCase', () => {
  it('lowercases the first word and capitalizes the rest', () => {
    expect(toCamelCase('I can pay with a credit card')).toBe('iCanPayWithACreditCard')
  })

  it('maps empty to empty', () => {
    expect(toCamelCase('')).toBe('')
  })
})

describe('inferNamespace', () => {
  it('returns the namespace from a single claim file', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'CART-F.shopping-cart.feature.ts'), '')
    expect(inferNamespace(dir)).toBe('CART')
  })

  it('reads both feature and requirement files', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'PAY-R.pay-by-card.ts'), '')
    expect(inferNamespace(dir)).toBe('PAY')
  })

  it('returns undefined when two namespaces are present', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'CART-F.shopping-cart.feature.ts'), '')
    writeFileSync(join(dir, 'SHOP-R.buy.ts'), '')
    expect(inferNamespace(dir)).toBeUndefined()
  })

  it('returns undefined for an empty dir', () => {
    expect(inferNamespace(scratch())).toBeUndefined()
  })

  it('ignores non-claim files', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'env.ts'), '')
    writeFileSync(join(dir, 'index.ts'), '')
    expect(inferNamespace(dir)).toBeUndefined()
  })
})

describe('resolveNamespace', () => {
  it('returns a valid explicit namespace', () => {
    expect(resolveNamespace('PAY', scratch())).toBe('PAY')
  })

  it('accepts digits and underscores after the leading letter', () => {
    expect(resolveNamespace('PAY_2', scratch())).toBe('PAY_2')
  })

  it('rejects a lowercase namespace', () => {
    expect(() => resolveNamespace('pay', scratch())).toThrow(UsageError)
  })

  it('throws when the namespace cannot be inferred', () => {
    expect(() => resolveNamespace(undefined, scratch())).toThrow(UsageError)
  })

  it('throws when two namespaces are present', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'CART-F.shopping-cart.feature.ts'), '')
    writeFileSync(join(dir, 'SHOP-R.buy.ts'), '')
    expect(() => resolveNamespace(undefined, dir)).toThrow(UsageError)
  })
})

