import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { toCamelCase, toPascalCase } from '../src/add.js'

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

