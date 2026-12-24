import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addDomain,
  appendToBarrel,
  barrelLine,
  inferNamespace,
  resolveNamespace,
  toCamelCase,
  toPascalCase
} from '../src/add.js'
import { type Command, UsageError } from '../src/command.js'

let stdout = ''

const capture = (): void => {
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
}

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-add-')))
  dirs.push(dir)
  return dir
}

/** A minimal krudo package: one package.json, no krudo folder yet. */
const makePackage = (): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }))
  return dir
}

const runAdd = async (cmd: Command, args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  stdout = ''
  capture()
  return cmd.main(args, cwd)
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

describe('barrelLine', () => {
  it('formats the export line with a .js extension', () => {
    expect(barrelLine('ShoppingCart', 'CART-F.shopping-cart.feature')).toBe(
      "export { ShoppingCart } from './CART-F.shopping-cart.feature.js'"
    )
  })
})

describe('appendToBarrel', () => {
  const line = "export { Cart } from './CART-F.cart.feature.js'"

  it('creates a missing barrel with exactly the one line', () => {
    const barrel = join(scratch(), 'index.ts')
    expect(appendToBarrel(barrel, line)).toBe('created')
    expect(readFileSync(barrel, 'utf8')).toBe(line + '\n')
  })

  it('returns present for an exact line and leaves the content unchanged', () => {
    const barrel = join(scratch(), 'index.ts')
    writeFileSync(barrel, '// header\n' + line + '\n')
    expect(appendToBarrel(barrel, line)).toBe('present')
    expect(readFileSync(barrel, 'utf8')).toBe('// header\n' + line + '\n')
  })

  it('returns present for the same line with different internal spacing', () => {
    const barrel = join(scratch(), 'index.ts')
    writeFileSync(barrel, "export {  Cart  }  from './CART-F.cart.feature.js'\n")
    expect(appendToBarrel(barrel, line)).toBe('present')
    expect(readFileSync(barrel, 'utf8')).toBe("export {  Cart  }  from './CART-F.cart.feature.js'\n")
  })

  it('appends below the scaffold stub comments, keeping them intact', () => {
    const barrel = join(scratch(), 'index.ts')
    const stub = `// Re-export your feature and all requirements here.\n// krudo commands discover claims through this barrel.\n`
    writeFileSync(barrel, stub)
    expect(appendToBarrel(barrel, line)).toBe('appended')
    expect(readFileSync(barrel, 'utf8')).toBe(stub + line + '\n')
  })

  it('appends cleanly when the last line lacks a trailing newline', () => {
    const barrel = join(scratch(), 'index.ts')
    writeFileSync(barrel, 'export {}\n// tail')
    expect(appendToBarrel(barrel, line)).toBe('appended')
    expect(readFileSync(barrel, 'utf8')).toBe('export {}\n// tail\n' + line + '\n')
  })
})

describe('add domain', () => {
  it('creates a plain domain file and the barrel line', async () => {
    const pkg = makePackage()
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)).toBe(0)
    const file = join(pkg, 'krudo', 'CART-F.payments.feature.ts')
    expect(readFileSync(file, 'utf8')).toBe(
      [
        "import { domain } from '@krudo/core'",
        '',
        '/** Payments. */',
        "export const Payments = domain('Payments')",
        ''
      ].join('\n')
    )
    expect(readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')).toBe(
      "export { Payments } from './CART-F.payments.feature.js'\n"
    )
    expect(stdout).toContain('krudo/CART-F.payments.feature.ts')
  })

  it('embeds the system when --system is given', async () => {
    const pkg = makePackage()
    expect(await runAdd(addDomain, ['Payments', '--system', 'Ecommerce Platform', '--namespace', 'CART'], pkg)).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-F.payments.feature.ts'), 'utf8')).toBe(
      [
        "import { domain, system } from '@krudo/core'",
        '',
        '/** Ecommerce Platform. */',
        "export const EcommercePlatform = system('Ecommerce Platform')",
        '',
        '/** Payments. */',
        "export const Payments = domain('Payments', EcommercePlatform)",
        ''
      ].join('\n')
    )
  })

  it('pipes context when --context is given', async () => {
    const pkg = makePackage()
    expect(
      await runAdd(
        addDomain,
        ['Payments', '--system', 'Ecommerce Platform', '--context', 'Cards only.', '--namespace', 'CART'],
        pkg
      )
    ).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-F.payments.feature.ts'), 'utf8')).toBe(
      [
        "import { context, domain, system } from '@krudo/core'",
        '',
        '/** Ecommerce Platform. */',
        "export const EcommercePlatform = system('Ecommerce Platform')",
        '',
        '/** Payments. */',
        "export const Payments = domain('Payments', EcommercePlatform).pipe(context('Cards only.'))",
        ''
      ].join('\n')
    )
  })

  it('is idempotent: the second run skips and leaves the barrel untouched', async () => {
    const pkg = makePackage()
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)).toBe(0)
    const before = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)).toBe(0)
    expect(stdout).toContain('skipped')
    expect(stdout).not.toContain('created')
    expect(readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')).toBe(before)
  })

  it('--json prints exactly the five stable keys', async () => {
    const pkg = makePackage()
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART', '--json'], pkg)).toBe(0)
    const result = JSON.parse(stdout) as Record<string, string>
    expect(Object.keys(result)).toEqual(['action', 'kind', 'name', 'file', 'export'])
    expect(result['action']).toBe('created')
    expect(result['kind']).toBe('domain')
    expect(result['name']).toBe('Payments')
    expect(result['file']).toBe('krudo/CART-F.payments.feature.ts')
    expect(result['export']).toBe('Payments')
  })

  it('--json on a skipped run reports action skipped', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART', '--json'], pkg)).toBe(0)
    const result = JSON.parse(stdout) as Record<string, string>
    expect(result['action']).toBe('skipped')
    expect(Object.keys(result)).toEqual(['action', 'kind', 'name', 'file', 'export'])
  })

  it('--dry-run prints the content and writes nothing', async () => {
    const pkg = makePackage()
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART', '--dry-run'], pkg)).toBe(0)
    expect(stdout).toContain('krudo/CART-F.payments.feature.ts')
    expect(stdout).toContain("export const Payments = domain('Payments')")
    expect(existsSync(join(pkg, 'krudo'))).toBe(false)
  })

  it('--dry-run --json reports action dry-run', async () => {
    const pkg = makePackage()
    expect(await runAdd(addDomain, ['Payments', '--namespace', 'CART', '--dry-run', '--json'], pkg)).toBe(0)
    const result = JSON.parse(stdout) as Record<string, string>
    expect(result['action']).toBe('dry-run')
    expect(existsSync(join(pkg, 'krudo'))).toBe(false)
  })

  it('infers the namespace from an existing claim file', async () => {
    const pkg = makePackage()
    mkdirSync(join(pkg, 'krudo'), { recursive: true })
    writeFileSync(join(pkg, 'krudo', 'CART-F.existing.feature.ts'), '')
    expect(await runAdd(addDomain, ['Payments'], pkg)).toBe(0)
    expect(existsSync(join(pkg, 'krudo', 'CART-F.payments.feature.ts'))).toBe(true)
  })

  it('exits 2 with no file written when the namespace is ambiguous', async () => {
    const pkg = makePackage()
    mkdirSync(join(pkg, 'krudo'), { recursive: true })
    writeFileSync(join(pkg, 'krudo', 'CART-F.a.feature.ts'), '')
    writeFileSync(join(pkg, 'krudo', 'SHOP-R.b.ts'), '')
    await expect(runAdd(addDomain, ['Payments'], pkg)).rejects.toThrow(UsageError)
    expect(existsSync(join(pkg, 'krudo', 'CART-F.payments.feature.ts'))).toBe(false)
  })
})
