import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addDomain,
  addFeature,
  addRequirement,
  appendToBarrel,
  barrelLine,
  inferNamespace,
  requireFeatureFile,
  resolveNamespace,
  toCamelCase,
  toPascalCase
} from '../src/add.js'
import { CliError, type Command, UsageError, runEffect } from '../src/command.js'
import { index, type Index } from '../src/claims.js'
import { resolveWorkspace } from '../src/workspace.js'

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

/** The real claim index of a package, built through resolveWorkspace and index. */
const indexOf = async (pkg: string): Promise<Index> => {
  const workspace = await runEffect(resolveWorkspace({ start: pkg, root: pkg }))
  return runEffect(index(workspace))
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

describe('add feature', () => {
  it('creates a plain feature file', async () => {
    const pkg = makePackage()
    expect(await runAdd(addFeature, ['Checkout', '--namespace', 'CART'], pkg)).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'), 'utf8')).toBe(
      [
        "import { feature } from '@krudo/core'",
        '',
        '/** Checkout. */',
        "export const Checkout = feature('Checkout')",
        ''
      ].join('\n')
    )
  })

  it('pipes context without a domain', async () => {
    const pkg = makePackage()
    expect(await runAdd(addFeature, ['Checkout', '--context', 'Cards only.', '--namespace', 'CART'], pkg)).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'), 'utf8')).toBe(
      [
        "import { context, feature } from '@krudo/core'",
        '',
        '/** Checkout. */',
        "export const Checkout = feature('Checkout').pipe(context('Cards only.'))",
        ''
      ].join('\n')
    )
  })

  it('links a domain created by the real add domain command', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    expect(await runAdd(addFeature, ['Checkout', '--domain', 'Payments'], pkg)).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'), 'utf8')).toBe(
      [
        "import { feature } from '@krudo/core'",
        "import { Payments } from './CART-F.payments.feature.js'",
        '',
        '/** Checkout. */',
        "export const Checkout = feature('Checkout', Payments)",
        ''
      ].join('\n')
    )
  })

  it('links the domain and pipes context', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    expect(await runAdd(addFeature, ['Checkout', '--domain', 'Payments', '--context', 'Cards only.'], pkg)).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'), 'utf8')).toBe(
      [
        "import { context, feature } from '@krudo/core'",
        "import { Payments } from './CART-F.payments.feature.js'",
        '',
        '/** Checkout. */',
        "export const Checkout = feature('Checkout', Payments).pipe(context('Cards only.'))",
        ''
      ].join('\n')
    )
  })

  it('errors with the run-first message when the domain is missing, writing nothing', async () => {
    const pkg = makePackage()
    const error = (await runAdd(addFeature, ['Checkout', '--domain', 'Payments', '--namespace', 'CART'], pkg).catch(
      (e: unknown) => e
    )) as CliError
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toBe('domain \'Payments\' not found - run: krudo add domain "Payments"')
    expect(existsSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'))).toBe(false)
  })

  it('lists every candidate file when two domains share the name', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    await runAdd(addDomain, ['Payments', '--namespace', 'SHOP'], pkg)
    const error = (await runAdd(addFeature, ['Checkout', '--domain', 'Payments', '--namespace', 'CART'], pkg).catch(
      (e: unknown) => e
    )) as CliError
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain('CART-F.payments.feature.ts')
    expect(error.message).toContain('SHOP-F.payments.feature.ts')
    expect(error.message).toContain('--domain-file')
    expect(existsSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'))).toBe(false)
  })

  it('--domain-file resolves the ambiguity', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    await runAdd(addDomain, ['Payments', '--namespace', 'SHOP'], pkg)
    expect(
      await runAdd(
        addFeature,
        [
          'Checkout',
          '--domain',
          'Payments',
          '--domain-file',
          join(pkg, 'krudo', 'SHOP-F.payments.feature.ts'),
          '--namespace',
          'SHOP'
        ],
        pkg
      )
    ).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'SHOP-F.checkout.feature.ts'), 'utf8')).toContain(
      "import { Payments } from './SHOP-F.payments.feature.js'"
    )
  })

  it('takes the namespace from the domain file without --namespace', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    expect(await runAdd(addFeature, ['Checkout', '--domain', 'Payments'], pkg)).toBe(0)
    expect(existsSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'))).toBe(true)
  })

  it('rejects a namespace that disagrees with the domain file', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    await expect(runAdd(addFeature, ['Checkout', '--domain', 'Payments', '--namespace', 'SHOP'], pkg)).rejects.toThrow(
      UsageError
    )
  })

  it('is idempotent: the second run skips and leaves the barrel untouched', async () => {
    const pkg = makePackage()
    await runAdd(addFeature, ['Checkout', '--namespace', 'CART'], pkg)
    const barrel = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    expect(await runAdd(addFeature, ['Checkout', '--namespace', 'CART'], pkg)).toBe(0)
    expect(stdout).toContain('skipped')
    expect(readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')).toBe(barrel)
  })

  it('--json prints exactly the five stable keys', async () => {
    const pkg = makePackage()
    expect(await runAdd(addFeature, ['Checkout', '--namespace', 'CART', '--json'], pkg)).toBe(0)
    const result = JSON.parse(stdout) as Record<string, string>
    expect(Object.keys(result)).toEqual(['action', 'kind', 'name', 'file', 'export'])
    expect(result['action']).toBe('created')
    expect(result['kind']).toBe('feature')
    expect(result['file']).toBe('krudo/CART-F.checkout.feature.ts')
    expect(result['export']).toBe('Checkout')
  })

  it('--dry-run prints the content and writes nothing', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    expect(await runAdd(addFeature, ['Checkout', '--domain', 'Payments', '--dry-run'], pkg)).toBe(0)
    expect(stdout).toContain("export const Checkout = feature('Checkout', Payments)")
    expect(existsSync(join(pkg, 'krudo', 'CART-F.checkout.feature.ts'))).toBe(false)
  })
})

describe('requireFeatureFile', () => {
  it('returns the one feature whose name matches', async () => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    await runAdd(addFeature, ['Checkout', '--domain', 'Payments'], pkg)
    const target = requireFeatureFile(await indexOf(pkg), 'Checkout', undefined)
    expect(target).toEqual({
      file: 'krudo/CART-F.checkout.feature.ts',
      exportName: 'Checkout',
      namespace: 'CART'
    })
  })

  it('lists every candidate file when two features share the name', async () => {
    const pkg = makePackage()
    await runAdd(addFeature, ['Checkout', '--namespace', 'CART'], pkg)
    await runAdd(addFeature, ['Checkout', '--namespace', 'SHOP'], pkg)
    const indexed = await indexOf(pkg)
    let error: unknown
    try {
      requireFeatureFile(indexed, 'Checkout', undefined)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(CliError)
    expect((error as CliError).message).toContain('CART-F.checkout.feature.ts')
    expect((error as CliError).message).toContain('SHOP-F.checkout.feature.ts')
    expect((error as CliError).message).toContain('--feature-file')
  })

  it('--feature-file picks one of several features and reads its namespace', async () => {
    const pkg = makePackage()
    await runAdd(addFeature, ['Checkout', '--namespace', 'CART'], pkg)
    await runAdd(addFeature, ['Checkout', '--namespace', 'SHOP'], pkg)
    const target = requireFeatureFile(await indexOf(pkg), 'Checkout', join(pkg, 'krudo', 'SHOP-F.checkout.feature.ts'))
    expect(target.namespace).toBe('SHOP')
    expect(target.exportName).toBe('Checkout')
  })

  it('errors with the run-first message when no feature exists', async () => {
    const pkg = makePackage()
    const empty: Index = { root: pkg, claims: [], features: [], errors: [], systems: [], domains: [] }
    let error: unknown
    try {
      requireFeatureFile(empty, 'Checkout', undefined)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(CliError)
    expect((error as CliError).message).toBe('feature \'Checkout\' not found - run: krudo add feature "Checkout"')
  })
})

describe('add requirement', () => {
  /** A package with domain -> feature -> requirement chain up to the feature. */
  const withFeature = async (): Promise<string> => {
    const pkg = makePackage()
    await runAdd(addDomain, ['Payments', '--namespace', 'CART'], pkg)
    await runAdd(addFeature, ['Checkout', '--domain', 'Payments'], pkg)
    return pkg
  }

  it('creates the requirement file with the exact template content', async () => {
    const pkg = await withFeature()
    expect(await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout'], pkg)).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-R.i-can-pay-with-a-credit-card.ts'), 'utf8')).toBe(
      [
        "import { meta, requirement } from '@krudo/core'",
        "import { Checkout } from './CART-F.checkout.feature.js'",
        '',
        '/** I can pay with a credit card. */',
        'export const iCanPayWithACreditCard = requirement(',
        "  'I can pay with a credit card',",
        '  Checkout',
        ").pipe(meta({ outcome: 'fulfilled' }))",
        ''
      ].join('\n')
    )
    expect(readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')).toContain(
      "export { iCanPayWithACreditCard } from './CART-R.i-can-pay-with-a-credit-card.js'"
    )
  })

  it('--outcome constrained lands in the meta pipe', async () => {
    const pkg = await withFeature()
    expect(
      await runAdd(
        addRequirement,
        ['I cannot pay with an expired card', '--feature', 'Checkout', '--outcome', 'constrained'],
        pkg
      )
    ).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-R.i-cannot-pay-with-an-expired-card.ts'), 'utf8')).toContain(
      ").pipe(meta({ outcome: 'constrained' }))"
    )
  })

  it('--context joins the pipe after the meta', async () => {
    const pkg = await withFeature()
    expect(
      await runAdd(
        addRequirement,
        ['I can pay with a credit card', '--feature', 'Checkout', '--context', 'Cards only.'],
        pkg
      )
    ).toBe(0)
    expect(readFileSync(join(pkg, 'krudo', 'CART-R.i-can-pay-with-a-credit-card.ts'), 'utf8')).toContain(
      ").pipe(meta({ outcome: 'fulfilled' }), context('Cards only.'))"
    )
    expect(readFileSync(join(pkg, 'krudo', 'CART-R.i-can-pay-with-a-credit-card.ts'), 'utf8')).toMatch(
      /^import \{ context, meta, requirement \}/m
    )
  })

  it('is idempotent: the second run skips and leaves the barrel untouched', async () => {
    const pkg = await withFeature()
    await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout'], pkg)
    const barrel = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    expect(await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout'], pkg)).toBe(0)
    expect(stdout).toContain('skipped')
    expect(readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')).toBe(barrel)
  })

  it('--json prints exactly the five stable keys with the camelCase export', async () => {
    const pkg = await withFeature()
    expect(await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout', '--json'], pkg)).toBe(
      0
    )
    const result = JSON.parse(stdout) as Record<string, string>
    expect(Object.keys(result)).toEqual(['action', 'kind', 'name', 'file', 'export'])
    expect(result['action']).toBe('created')
    expect(result['kind']).toBe('requirement')
    expect(result['file']).toBe('krudo/CART-R.i-can-pay-with-a-credit-card.ts')
    expect(result['export']).toBe('iCanPayWithACreditCard')
  })

  it('--dry-run prints the content and writes nothing', async () => {
    const pkg = await withFeature()
    expect(
      await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout', '--dry-run'], pkg)
    ).toBe(0)
    expect(stdout).toContain('export const iCanPayWithACreditCard = requirement(')
    expect(existsSync(join(pkg, 'krudo', 'CART-R.i-can-pay-with-a-credit-card.ts'))).toBe(false)
  })

  it('missing --feature is a usage error', async () => {
    const pkg = await withFeature()
    await expect(runAdd(addRequirement, ['I can pay with a credit card'], pkg)).rejects.toThrow(UsageError)
  })

  it('a bad --outcome is a usage error', async () => {
    const pkg = await withFeature()
    await expect(
      runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout', '--outcome', 'maybe'], pkg)
    ).rejects.toThrow(UsageError)
  })

  it('a missing feature is a lookup failure that writes nothing', async () => {
    const pkg = await withFeature()
    const error = (await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Refunds'], pkg).catch(
      (e: unknown) => e
    )) as CliError
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain('not found')
    expect(existsSync(join(pkg, 'krudo', 'CART-R.i-can-pay-with-a-credit-card.ts'))).toBe(false)
  })

  it('an ambiguous feature is a lookup failure listing every file', async () => {
    const pkg = await withFeature()
    await runAdd(addFeature, ['Checkout', '--namespace', 'SHOP'], pkg)
    const error = (await runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout'], pkg).catch(
      (e: unknown) => e
    )) as CliError
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain('CART-F.checkout.feature.ts')
    expect(error.message).toContain('SHOP-F.checkout.feature.ts')
    expect(error.message).toContain('--feature-file')
    expect(existsSync(join(pkg, 'krudo', 'CART-R.i-can-pay-with-a-credit-card.ts'))).toBe(false)
  })

  it('--feature-file resolves the ambiguity', async () => {
    const pkg = await withFeature()
    await runAdd(addFeature, ['Checkout', '--namespace', 'SHOP'], pkg)
    expect(
      await runAdd(
        addRequirement,
        [
          'I can pay with a credit card',
          '--feature',
          'Checkout',
          '--feature-file',
          join(pkg, 'krudo', 'SHOP-F.checkout.feature.ts')
        ],
        pkg
      )
    ).toBe(0)
    expect(existsSync(join(pkg, 'krudo', 'SHOP-R.i-can-pay-with-a-credit-card.ts'))).toBe(true)
    expect(readFileSync(join(pkg, 'krudo', 'SHOP-R.i-can-pay-with-a-credit-card.ts'), 'utf8')).toContain(
      "import { Checkout } from './SHOP-F.checkout.feature.js'"
    )
  })

  it('a namespace that disagrees with the feature file is a usage error', async () => {
    const pkg = await withFeature()
    await expect(
      runAdd(addRequirement, ['I can pay with a credit card', '--feature', 'Checkout', '--namespace', 'SHOP'], pkg)
    ).rejects.toThrow(UsageError)
  })
})

describe('generated files typecheck', () => {
  const testDir = dirname(fileURLToPath(import.meta.url))
  // packages/core/src/index.ts, resolved from this test file so the mapping
  // works from any checkout.
  const coreIndex = join(testDir, '../../core/src/index.ts')
  const cliNodeModules = join(testDir, '../node_modules')

  it('all three add commands produce files that pass tsc --noEmit', async () => {
    const pkg = makePackage()
    // The three commands fire in order, as an agent would chain them.
    expect(
      await runAdd(
        addDomain,
        ['Payments', '--system', 'Ecommerce Platform', '--context', 'Card payments.', '--namespace', 'CART', '--json'],
        pkg
      )
    ).toBe(0)
    expect(
      await runAdd(
        addFeature,
        ['Checkout', '--domain', 'Payments', '--context', 'The checkout flow.', '--namespace', 'CART', '--json'],
        pkg
      )
    ).toBe(0)
    expect(
      await runAdd(
        addRequirement,
        [
          'I can pay with a credit card',
          '--feature',
          'Checkout',
          '--context',
          'Cards only.',
          '--namespace',
          'CART',
          '--json'
        ],
        pkg
      )
    ).toBe(0)

    // A strict tsconfig next to the package, with @krudo/core mapped to its
    // source so the generated imports resolve without a build step. Core's
    // own source needs the node types, so they come from the CLI's @types.
    writeFileSync(
      join(pkg, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'es2022',
          module: 'nodenext',
          moduleResolution: 'nodenext',
          noEmit: true,
          skipLibCheck: true,
          typeRoots: [join(cliNodeModules, '@types')],
          types: ['node'],
          paths: { '@krudo/core': [coreIndex] }
        },
        include: ['krudo/**/*.ts']
      })
    )

    // The real compiler from the typescript devDependency proves the files.
    // TypeScript 7 has no createProgram API (the classic object was dropped),
    // so the verification runs its binary — the same compiler, the same
    // --noEmit check, and flattened diagnostics on failure for free.
    const result = spawnSync(join(cliNodeModules, 'typescript', 'bin', 'tsc'), ['--noEmit', '-p', pkg], {
      encoding: 'utf8',
      timeout: 60_000
    })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    expect(result.status, output).toBe(0)

    // The barrel carries one export line per generated file (the system lives
    // inside the domain file and gets no line of its own).
    const barrel = readFileSync(join(pkg, 'krudo', 'index.ts'), 'utf8')
    expect(barrel).toContain("export { Payments } from './CART-F.payments.feature.js'")
    expect(barrel).toContain("export { Checkout } from './CART-F.checkout.feature.js'")
    expect(barrel).toContain("export { iCanPayWithACreditCard } from './CART-R.i-can-pay-with-a-credit-card.js'")
  }, 120_000)
})
