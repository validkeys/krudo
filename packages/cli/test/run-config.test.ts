import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { slug } from '@krudo/core'
import { deriveCode } from '../src/codes.js'
import { main } from '../src/index.js'

const repo = join(import.meta.dirname, '../../..')
const bin = join(repo, 'packages/cli/bin/krudo.mjs')
const cart = join(repo, 'examples/cart')
const runners = join(cart, 'node_modules')
const CLAIMS = 'claims.feature.ts'
const PACKAGE_MANAGER = 'pnpm@9.15.5'
const LONG = 120_000

const onPath = (command: string): boolean => spawnSync(command, ['--version'], { encoding: 'utf8' }).status === 0
const runnerIt = onPath('pnpm') && existsSync(join(runners, '@krudo/vitest')) ? it : it.skip

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST')))

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-run-')))
  dirs.push(dir)
  return dir
}

const write = (file: string, text: string): string => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

const krudo = (args: ReadonlyArray<string>, cwd?: string): SpawnSyncReturns<string> =>
  spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', env, timeout: 90_000 })

const until = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 9_000 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  if (!ready()) throw new Error('krudo did not get as far as generating its shims')
}

interface ClaimSpec {
  readonly tag?: string | undefined
  readonly feature?: string | undefined
  readonly featureExport?: string | undefined
  readonly claim?: string | undefined
  readonly claimExport?: string | undefined
}

interface PackageOptions extends ClaimSpec {
  readonly config?: boolean | undefined
  readonly extra?: boolean | undefined
  readonly slow?: boolean | undefined
}

const codeOf = (claim: string): string => `SHOP-R.${slug(claim)}`

const featureCode = (name: string): string => `SHOP-F.${slug(name)}`

const claimSource = (spec: ClaimSpec, extra = false, slow = false): string => {
  const s = {
    tag: spec.tag ?? 'api',
    feature: spec.feature ?? 'Search',
    featureExport: spec.featureExport ?? 'Search',
    claim: spec.claim ?? 'I can search',
    claimExport: spec.claimExport ?? 'canSearch'
  }
  const act = slow ? "Effect.sleep('3 seconds').pipe(Effect.as(2))" : 'Effect.map(Handle, (handle) => handle.base + 1)'
  const one = (
    claimExport: string,
    claim: string
  ): string => `export const ${claimExport} = requirement('${claim}', ${s.featureExport}).pipe(
  meta({ code: '${codeOf(claim)}', outcome: 'fulfilled' }),
  executor(Handle, {
    act: ${act},
    observe: (n) =>
      Effect.sync(() => {
        if (n !== 2) throw new Error(\`expected 2, got \${n}\`)
      })
  })
)`
  return `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'

export class Handle extends Context.Service<Handle, { readonly base: number }>()('${s.tag}') {}

export const ${s.featureExport} = feature('${s.feature}', { namespace: 'SHOP', code: '${featureCode(s.feature)}' })

${one(s.claimExport, s.claim)}
${extra ? `${one('canFilter', 'I can filter')}\n` : ''}`
}

const configSource = (from = `./krudo/${CLAIMS.replace(/\.ts$/, '.js')}`): string =>
  `import { Layer } from 'effect'
import { defineConfig } from '@krudo/core'
import { Handle } from '${from}'

export default defineConfig({ runners: [{ runner: 'vitest', tags: [Handle], executors: Layer.succeed(Handle, { base: 1 }) }] })
`

const pkg = (path: string, options: PackageOptions = {}): string => {
  const exported = [
    options.featureExport ?? 'Search',
    options.claimExport ?? 'canSearch',
    ...(options.extra ? ['canFilter'] : [])
  ]
  write(
    join(path, 'package.json'),
    JSON.stringify({ name: basename(path), type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
  )
  if (!existsSync(join(path, 'node_modules'))) symlinkSync(runners, join(path, 'node_modules'), 'dir')
  write(join(path, 'krudo', CLAIMS), claimSource(options, options.extra, options.slow))
  write(join(path, 'krudo', 'index.ts'), `export { ${exported.join(', ')} } from './claims.feature.js'\n`)
  if (options.config) write(join(path, 'krudo.config.ts'), configSource())
  return path
}

const workspaceAt = (dir: string): string => {
  const w = join(dir, 'w')
  mkdirSync(join(w, 'packages'), { recursive: true })
  write(
    join(w, 'package.json'),
    JSON.stringify({ private: true, workspaces: ['packages/*'], packageManager: PACKAGE_MANAGER }) + '\n'
  )
  return w
}

interface Record {
  readonly id: string
  readonly status: string
}

const records = (root: string): ReadonlyArray<Record> => {
  const file = join(root, 'krudo', 'evidence', 'latest.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { records: ReadonlyArray<Record> }).records : []
}

const passed = (root: string): ReadonlyArray<string> =>
  records(root)
    .filter((record) => record.status === 'passed')
    .map((record) => record.id)
    .sort()

const SEARCH = ['search.i-can-search', 'search.i-can-search']
const shown = (result: SpawnSyncReturns<string>): string =>
  ['exit ' + result.status, result.stdout, result.stderr].join('\n')

describe('krudo run and krudo codes through the real binary', () => {
  it('a config that binds no runner is no usage error: krudo run says that nothing is bound, and writes nothing', () => {
    // Inside the test folder, where the fixture's claim files resolve @krudo/core.
    const scratchDir = realpathSync(mkdtempSync(join(import.meta.dirname, '.no-runner-')))
    dirs.push(scratchDir)
    const p = join(scratchDir, 'pkg')
    cpSync(join(import.meta.dirname, 'fixtures/workspace/packages/shop'), p, { recursive: true })
    // The fixture's one broken claim file is there for another test; here it would stop the run first.
    rmSync(join(p, 'features/broken.feature.ts'))
    writeFileSync(join(p, 'krudo.config.js'), 'export default { designs: {} };\n')
    const result = krudo(['run', '--root', p], p)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('krudo: nothing to run: no executor of the selected claims is bound to a runner')
    expect(existsSync(join(p, 'krudo/evidence'))).toBe(false)
  })

  runnerIt(
    'M1: --file runs the requirements a file declares',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      const result = krudo(['run', '--root', p, '--file', `krudo/${CLAIMS}`], p)
      expect(passed(p), shown(result)).toEqual(SEARCH)
    },
    LONG
  )

  runnerIt(
    'M1: --file runs at the krudo root found from inside the package that owns the file, not at the top of the repository',
    () => {
      const w = workspaceAt(scratch())
      for (const name of ['a', 'b']) mkdirSync(join(w, 'packages', name))
      const order = readdirSync(join(w, 'packages'))
      const decoy = join(w, 'packages', order[0]!)
      const owner = join(w, 'packages', order[1]!)
      write(join(decoy, 'package.json'), '{ "name": "decoy", "type": "module" }\n')
      pkg(owner, { config: true })
      const result = krudo(['run', '--file', `krudo/${CLAIMS}`], owner)
      expect(result.status, shown(result)).toBe(0)
      expect(passed(owner), shown(result)).toEqual(SEARCH)
      // Nothing is written at the top of the repository, or in the package beside it.
      expect(existsSync(join(w, 'krudo')), shown(result)).toBe(false)
      expect(existsSync(join(decoy, 'krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'a --file path typed from the top of the repository reaches the krudo root found deeper down',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), { config: true })
      // Typed from the current directory, which is above the krudo root.
      const byRepositoryPath = krudo(['run', '--file', join('packages', 'x', 'krudo', CLAIMS)], w)
      expect(byRepositoryPath.status, shown(byRepositoryPath)).toBe(0)
      expect(passed(x), shown(byRepositoryPath)).toEqual(SEARCH)
      // Typed from the krudo root, which is how a claim names its file.
      const byKrudoRootPath = krudo(['run', '--file', `krudo/${CLAIMS}`], w)
      expect(byKrudoRootPath.status, shown(byKrudoRootPath)).toBe(0)
      expect(passed(x), shown(byKrudoRootPath)).toEqual(SEARCH)
      expect(existsSync(join(w, 'krudo')), shown(byKrudoRootPath)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'M2: a feature code runs the requirements of that feature',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      const result = krudo(['run', '--root', p, 'SHOP-F.search', '--runner', 'vitest'], p)
      expect(passed(p), shown(result)).toEqual(SEARCH)
    },
    LONG
  )

  runnerIt(
    'M2: a code that matches nothing leaves the evidence of the last run alone',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      write(
        join(p, 'krudo', 'evidence', 'latest.json'),
        JSON.stringify({
          at: '',
          root: p,
          records: [{ id: 'search.i-can-search', boundary: 'api', vacuous: false, status: 'passed' }],
          known: {}
        })
      )
      const result = krudo(['run', '--root', p, 'NOTHING-R.nothing'], p)
      expect(
        records(p).map((record) => record.id),
        shown(result)
      ).toEqual(['search.i-can-search'])
      expect(result.stderr, shown(result)).toContain('NOTHING-R.nothing')
    },
    LONG
  )

  runnerIt(
    '--file given together with a code is a usage error',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      write(
        join(p, 'krudo', 'evidence', 'latest.json'),
        JSON.stringify({
          at: '',
          root: p,
          records: [{ id: 'search.i-can-search', boundary: 'api', vacuous: false, status: 'passed' }],
          known: {}
        })
      )
      const result = krudo(['run', '--root', p, 'SHOP-R.i-can-search', '--file', `krudo/${CLAIMS}`], p)
      expect(result.status, shown(result)).toBe(2)
      expect(result.stderr, shown(result)).toContain('krudo: give --file or a code, not both')
      expect(
        records(p).map((record) => record.id),
        shown(result)
      ).toEqual(['search.i-can-search'])
    },
    LONG
  )

  runnerIt(
    'M3: an interrupted run leaves no shims behind',
    async () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true, slow: true })
      const shims = join(p, '.krudo')
      const child = spawn(process.execPath, [bin, 'run', '--root', p], {
        cwd: p,
        env,
        detached: true,
        stdio: 'ignore'
      })
      await until(() => existsSync(join(shims, 'vitest.config.ts')))
      const pid = child.pid!
      process.kill(-pid, 'SIGINT')
      await new Promise((resolve) => child.once('exit', resolve))
      expect(existsSync(shims)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'a second krudo run on the same package is refused',
    async () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true, slow: true })
      const shims = join(p, '.krudo')
      const evidence = join(p, 'krudo', 'evidence')
      const child = spawn(process.execPath, [bin, 'run', '--root', p], {
        cwd: p,
        env,
        detached: true,
        stdio: 'ignore'
      })
      const exited = new Promise((resolve) => child.once('exit', resolve))
      try {
        await until(() => existsSync(join(shims, 'run.lock')))
        const runs = readdirSync(evidence).length
        const again = krudo(['run', '--root', p], p)
        expect(again.status, shown(again)).toBe(1)
        expect(again.stderr, shown(again)).toContain('krudo: another krudo run is active in pkg')
        // The refused run wrote nothing: the only run folder is still the first run's.
        expect(readdirSync(evidence), shown(again)).toHaveLength(runs)
      } finally {
        // Interrupted whatever the assertions found, so that no run outlives the test.
        process.kill(-child.pid!, 'SIGINT')
        await exited
      }
      expect(existsSync(shims)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'a lock left by a run that is no longer alive is ignored',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      // What such a lock holds: a process that has exited since.
      const gone = spawnSync(process.execPath, ['-e', ''])
      write(join(p, '.krudo', 'run.lock'), String(gone.pid))
      const result = krudo(['run', '--root', p], p)
      expect(passed(p), shown(result)).toEqual(SEARCH)
    },
    LONG
  )

  runnerIt(
    'M4: from inside a package without a config, the run does not borrow the config of the package beside it',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), { config: true })
      const y = pkg(join(w, 'packages', 'y'), {
        feature: 'Basket',
        featureExport: 'Basket',
        claim: 'I can check out',
        claimExport: 'canCheckOut'
      })
      const result = krudo(['run'], y)
      // No runner is started on the config of the package beside it: nothing is recorded anywhere.
      expect(result.stderr, shown(result)).not.toContain('krudo: running')
      expect(passed(y), shown(result)).toEqual([])
      expect(passed(x), shown(result)).toEqual([])
      expect(existsSync(join(w, 'krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'M4: from inside each of two packages with its own config, the run uses that config and records there',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), { config: true })
      const y = pkg(join(w, 'packages', 'y'), {
        config: true,
        tag: 'basket',
        feature: 'Basket',
        featureExport: 'Basket',
        claim: 'I can check out',
        claimExport: 'canCheckOut'
      })
      const first = krudo(['run'], x)
      expect(first.status, shown(first)).toBe(0)
      expect(passed(x), shown(first)).toEqual(SEARCH)
      const second = krudo(['run'], y)
      expect(second.status, shown(second)).toBe(0)
      expect(passed(y), shown(second)).toEqual(['basket.i-can-check-out', 'basket.i-can-check-out'])
      // The second run left the evidence of the first package as it was, and wrote nothing at the top.
      expect(passed(x), shown(second)).toEqual(SEARCH)
      expect(existsSync(join(w, 'krudo')), shown(second)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'M4: from the top, the one package that uses krudo runs there, and a package with no claims is left as it was',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), { config: true })
      write(join(w, 'packages', 'z', 'package.json'), '{ "name": "z", "type": "module" }\n')
      const result = krudo(['run'], w)
      expect(result.status, shown(result)).toBe(0)
      expect(passed(x), shown(result)).toEqual(SEARCH)
      expect(existsSync(join(w, 'packages', 'z', 'krudo')), shown(result)).toBe(false)
      expect(existsSync(join(w, 'krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'M5: two features with the same name, in two packages, each runs under its own export when its package is the krudo root',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), {
        config: true,
        featureExport: 'SearchA',
        claim: 'I can do A',
        claimExport: 'aWorks'
      })
      const y = pkg(join(w, 'packages', 'y'), {
        config: true,
        featureExport: 'SearchB',
        claim: 'I can do B',
        claimExport: 'bWorks'
      })
      const first = krudo(['run'], x)
      expect(first.status, shown(first)).toBe(0)
      expect(passed(x), shown(first)).toEqual(['search.i-can-do-a', 'search.i-can-do-a'])
      const second = krudo(['run'], y)
      expect(second.status, shown(second)).toBe(0)
      expect(passed(y), shown(second)).toEqual(['search.i-can-do-b', 'search.i-can-do-b'])
      // From the top, two packages use krudo: krudo cannot say which was meant, and refuses.
      const top = krudo(['run'], w)
      expect(top.status, shown(top)).toBe(1)
      expect(top.stderr, shown(top)).toContain(
        'several packages use krudo: packages/x, packages/y. krudo keeps one folder, krudo/, at the root of the repository'
      )
      expect(existsSync(join(w, 'krudo')), shown(top)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'M5: a claim whose feature is not exported from the barrel still runs',
    () => {
      const p = join(scratch(), 'pkg')
      write(
        join(p, 'package.json'),
        JSON.stringify({ name: 'pkg', type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(
        join(p, 'krudo', 'checkout.ts'),
        `import { Context, Effect } from 'effect'
import { executor, feature, requirement } from '@krudo/core'

export class Handle extends Context.Service<Handle, { readonly base: number }>()('api') {}

const Checkout = feature('Checkout')

export const canPay = requirement('I can pay', Checkout).pipe(
  executor(Handle, { act: Effect.map(Handle, (handle) => handle.base), observe: (n) => Effect.sync(() => { if (n !== 1) throw new Error(\`expected 1, got \${n}\`) }) })
)
`
      )
      write(join(p, 'krudo', 'index.ts'), "export { canPay } from './checkout.js'\n")
      write(join(p, 'krudo.config.ts'), configSource('./krudo/checkout.js'))
      const result = krudo(['run', '--root', p], p)
      expect(passed(p), shown(result)).toEqual(['checkout.i-can-pay', 'checkout.i-can-pay'])
    },
    LONG
  )

  runnerIt(
    'M7: a config that cannot be loaded fails the run instead of running the test script',
    () => {
      const p = join(scratch(), 'pkg')
      write(
        join(p, 'package.json'),
        JSON.stringify({
          name: 'pkg',
          type: 'module',
          packageManager: PACKAGE_MANAGER,
          scripts: { test: 'krudo run' }
        }) + '\n'
      )
      write(join(p, 'krudo.config.ts'), "import './missing.js'\nexport default []\n")
      const counter = write(
        join(p, 'node_modules', '.bin', 'krudo'),
        `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const child = require('node:child_process')
const log = path.join(__dirname, '..', '..', 'krudo-calls.log')
const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean).length : 0
fs.appendFileSync(log, process.argv.slice(2).join(' ') + '\\n')
if (before + 1 >= 2) process.exit(3)
const result = child.spawnSync(process.execPath, [${JSON.stringify(bin)}, ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(result.status ?? 1)
`
      )
      chmodSync(counter, 0o755)
      const log = join(p, 'krudo-calls.log')
      const result = krudo(['run', '--root', p], p)
      const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0
      expect(calls, shown(result)).toBe(0)
      expect(result.stderr, shown(result)).toMatch(/krudo\.config/)
    },
    180_000
  )

  it(
    'L (file URL): krudo codes works in a path that contains "#"',
    () => {
      const p = join(scratch(), 'a#b', 'pkg')
      write(join(p, 'package.json'), '{ "name": "pkg", "type": "module" }\n')
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(
        join(p, 'krudo', 'cart.feature.ts'),
        "import { feature } from '@krudo/core'\n\nexport const Cart = feature('Shopping cart', { namespace: 'CART' })\n"
      )
      const result = krudo(['claim', 'codes', '--root', p], p)
      expect(result.status, shown(result)).toBe(0)
      expect(result.stdout, shown(result)).toContain('1 assigned, 0 skipped')
    },
    LONG
  )

  it(
    'characterization: a claim whose file imports a module that is missing is left out of krudo claims',
    () => {
      const p = join(scratch(), 'pkg')
      write(join(p, 'package.json'), '{ "name": "pkg", "type": "module" }\n')
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(
        join(p, 'krudo', 'claims.ts'),
        `import 'krudo-no-such-runner'
import { requirement } from '@krudo/core'
import { Cart } from './cart.feature.js'

export const addToCart = requirement('I can add', Cart)
`
      )
      write(
        join(p, 'krudo', 'cart.feature.ts'),
        "import { feature } from '@krudo/core'\n\nexport const Cart = feature('Shopping cart')\n"
      )
      write(join(p, 'krudo', 'index.ts'), "export { addToCart } from './claims.js'\n")
      const result = krudo(['claim', 'list', '--json', '--root', p], p)
      expect(JSON.parse(result.stdout), shown(result)).toMatchObject({
        claims: [],
        errors: [{ file: 'krudo/claims.ts' }]
      })
    },
    LONG
  )

  runnerIt(
    'characterization: a targeted run replaces the evidence, so krudo done reports the rest as never run',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true, extra: true })
      const full = krudo(['run', '--root', p], p)
      expect(passed(p), shown(full)).toHaveLength(4)
      const targeted = krudo(['run', '--root', p, 'SHOP-R.i-can-search', '--runner', 'vitest'], p)
      expect(passed(p), shown(targeted)).toEqual(SEARCH)
      const verdict = krudo(['done', '--root', p], p)
      expect(verdict.status, shown(verdict)).toBe(1)
      // With Ink rendering, "not run" claims show as ✗ with no executor results
      expect(verdict.stdout).toMatch(/search\.i-can-filter|I can filter/)
    },
    LONG
  )

  it("characterization: the example's codes are not the ones krudo codes derives", () => {
    const dir = join(cart, 'krudo')
    const coded = readdirSync(dir)
      .filter((name) => name.startsWith('CART-R.'))
      .map((name) => {
        const text = readFileSync(join(dir, name), 'utf8')
        return {
          claim: /requirement\(\s*(['"])((?:(?!\1).)+)\1/.exec(text)?.[2],
          code: /code: '([^']+)'/.exec(text)?.[1]
        }
      })
    expect(coded.length).toBeGreaterThan(0)
    for (const { claim, code } of coded) {
      expect(deriveCode('R', claim!, { namespace: 'CART' })).not.toBe(code)
    }
  })

  it('L (argument parsing): run refuses an unknown option the way the other commands do', async () => {
    let stderr = ''
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderr += String(text)
      return true
    })
    try {
      expect(await main(['run', '--nope'], cart)).toBe(2)
    } finally {
      spy.mockRestore()
    }
    expect(stderr).toContain("Unknown option '--nope'")
    expect(stderr).toContain('krudo run')
  })

  // ---------------------------------------------------------------------------
  // D1: a feature with no test for a runner does not fail the run
  // ---------------------------------------------------------------------------

  runnerIt(
    'a feature with no test for a runner does not fail the run',
    () => {
      // Package: pricing feature has an Api executor; gallery feature has no executor at all.
      // The config binds vitest to Api. Gallery should produce no register() call, not an empty one.
      const p = join(scratch(), 'pkg')
      write(
        join(p, 'package.json'),
        JSON.stringify({ name: basename(p), type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(
        join(p, 'krudo', 'pricing.ts'),
        `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'
export class Api extends Context.Service<Api, { readonly base: number }>()('api') {}
export const Pricing = feature('Pricing', { namespace: 'SHOP', code: 'SHOP-F.pricing' })
export const canSeePrice = requirement('I can see the price', Pricing).pipe(
  meta({ code: 'SHOP-R.i-can-see-the-price', outcome: 'fulfilled' }),
  executor(Api, { act: Effect.map(Api, (h) => h.base + 1), observe: (n) => Effect.sync(() => { if (n !== 2) throw new Error('expected 2') }) })
)
`
      )
      write(
        join(p, 'krudo', 'gallery.ts'),
        `import { feature, requirement } from '@krudo/core'
export const Gallery = feature('Gallery', { namespace: 'SHOP', code: 'SHOP-F.gallery' })
export const canSeeImage = requirement('I can see the image', Gallery)
`
      )
      write(
        join(p, 'krudo.config.ts'),
        `import { Layer } from 'effect'
import { defineConfig } from '@krudo/core'
import { Api } from './krudo/pricing.js'
export default defineConfig({ runners: [{ runner: 'vitest', tags: [Api], executors: Layer.succeed(Api, { base: 1 }) }] })
`
      )
      const result = krudo(['run', '--root', p], p)
      expect(result.status, shown(result)).toBe(0)
      expect(passed(p), shown(result)).toEqual(['pricing.i-can-see-the-price', 'pricing.i-can-see-the-price'])
    },
    LONG
  )

  runnerIt(
    'a package with an api feature and a browser feature runs green',
    () => {
      // Both the vitest (Api) and playwright (Web) runners are bound.
      // canSeeImage has a Web executor — it should run only under playwright.
      const p = join(scratch(), 'pkg')
      write(
        join(p, 'package.json'),
        JSON.stringify({ name: basename(p), type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(
        join(p, 'krudo', 'pricing.ts'),
        `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'
export class Api extends Context.Service<Api, { readonly base: number }>()('api') {}
export const Pricing = feature('Pricing', { namespace: 'SHOP', code: 'SHOP-F.pricing' })
export const canSeePrice = requirement('I can see the price', Pricing).pipe(
  meta({ code: 'SHOP-R.i-can-see-the-price', outcome: 'fulfilled' }),
  executor(Api, { act: Effect.map(Api, (h) => h.base + 1), observe: (n) => Effect.sync(() => { if (n !== 2) throw new Error('expected 2') }) })
)
`
      )
      write(
        join(p, 'krudo', 'gallery.ts'),
        `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'
export class Web extends Context.Service<Web, { readonly base: number }>()('web') {}
export const Gallery = feature('Gallery', { namespace: 'SHOP', code: 'SHOP-F.gallery' })
export const canSeeImage = requirement('I can see the image', Gallery).pipe(
  meta({ code: 'SHOP-R.i-can-see-the-image', outcome: 'fulfilled' }),
  executor(Web, { act: Effect.map(Web, (h) => h.base + 1), observe: (n) => Effect.sync(() => { if (n !== 2) throw new Error('expected 2') }) })
)
`
      )
      write(
        join(p, 'krudo.config.ts'),
        `import { Layer } from 'effect'
import { defineConfig } from '@krudo/core'
import { Api } from './krudo/pricing.js'
import { Web } from './krudo/gallery.js'
export default defineConfig({
  runners: [
    { runner: 'vitest', tags: [Api], executors: Layer.succeed(Api, { base: 1 }) },
    { runner: 'playwright', tags: [Web], executors: Layer.succeed(Web, { base: 1 }) }
  ]
})
`
      )
      const result = krudo(['run', '--root', p], p)
      expect(result.status, shown(result)).toBe(0)
      expect(records(p), shown(result)).toHaveLength(4)
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // D2: shims give each requirement a name of its own
  // ---------------------------------------------------------------------------

  runnerIt(
    'two claim files that use one export name both run',
    () => {
      // Both krudo/add.ts and krudo/remove.ts export their requirement as `claim`.
      // The shim must give each a unique import name so there is no redeclaration.
      const p = join(scratch(), 'pkg')
      write(
        join(p, 'package.json'),
        JSON.stringify({ name: basename(p), type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(
        join(p, 'krudo', 'api.ts'),
        `import { Context } from 'effect'
export class Api extends Context.Service<Api, { readonly base: number }>()('api') {}
`
      )
      write(
        join(p, 'krudo', 'add.ts'),
        `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'
import { Api } from './api.js'
export const Add = feature('Add', { namespace: 'SHOP', code: 'SHOP-F.add' })
export const claim = requirement('I can add', Add).pipe(
  meta({ code: 'SHOP-R.i-can-add', outcome: 'fulfilled' }),
  executor(Api, { act: Effect.map(Api, (h) => h.base + 1), observe: (n) => Effect.sync(() => { if (n !== 2) throw new Error('expected 2') }) })
)
`
      )
      write(
        join(p, 'krudo', 'remove.ts'),
        `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'
import { Api } from './api.js'
export const Remove = feature('Remove', { namespace: 'SHOP', code: 'SHOP-F.remove' })
export const claim = requirement('I can remove', Remove).pipe(
  meta({ code: 'SHOP-R.i-can-remove', outcome: 'fulfilled' }),
  executor(Api, { act: Effect.map(Api, (h) => h.base + 1), observe: (n) => Effect.sync(() => { if (n !== 2) throw new Error('expected 2') }) })
)
`
      )
      write(
        join(p, 'krudo.config.ts'),
        `import { Layer } from 'effect'
import { defineConfig } from '@krudo/core'
import { Api } from './krudo/api.js'
export default defineConfig({ runners: [{ runner: 'vitest', tags: [Api], executors: Layer.succeed(Api, { base: 1 }) }] })
`
      )
      const result = krudo(['run', '--root', p], p)
      expect(result.status, shown(result)).toBe(0)
      const ids = records(p)
        .map((r) => r.id)
        .sort()
      expect(ids, shown(result)).toEqual([
        'add.i-can-add',
        'add.i-can-add',
        'remove.i-can-remove',
        'remove.i-can-remove'
      ])
    },
    LONG
  )

  // Three separate runnerIt calls so each tests one reserved name independently.
  for (const reservedName of ['config', 'register', 'binding'] as const) {
    runnerIt(
      `a requirement named as one of the shim's own words still runs (${reservedName})`,
      () => {
        const p = join(scratch(), 'pkg')
        write(
          join(p, 'package.json'),
          JSON.stringify({ name: basename(p), type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
        )
        symlinkSync(runners, join(p, 'node_modules'), 'dir')
        write(
          join(p, 'krudo', 'claims.ts'),
          `import { Context, Effect } from 'effect'
import { executor, feature, meta, requirement } from '@krudo/core'
export class Api extends Context.Service<Api, { readonly base: number }>()('api') {}
export const F = feature('F', { namespace: 'SHOP', code: 'SHOP-F.f' })
export const ${reservedName} = requirement('I can run', F).pipe(
  meta({ code: 'SHOP-R.i-can-run', outcome: 'fulfilled' }),
  executor(Api, { act: Effect.map(Api, (h) => h.base + 1), observe: (n) => Effect.sync(() => { if (n !== 2) throw new Error('expected 2') }) })
)
`
        )
        write(
          join(p, 'krudo.config.ts'),
          `import { Layer } from 'effect'
import { defineConfig } from '@krudo/core'
import { Api } from './krudo/claims.js'
export default defineConfig({ runners: [{ runner: 'vitest', tags: [Api], executors: Layer.succeed(Api, { base: 1 }) }] })
`
        )
        const result = krudo(['run', '--root', p], p)
        expect(result.status, shown(result)).toBe(0)
        expect(records(p), shown(result)).toHaveLength(2)
      },
      LONG
    )
  }

  // ---------------------------------------------------------------------------
  // D3: a run that runs nothing refuses with exit 2 and leaves the evidence alone
  // ---------------------------------------------------------------------------

  runnerIt(
    'a runner no selected claim is bound to leaves the evidence alone',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      // Write evidence from a previous run so we can confirm it is not replaced.
      write(
        join(p, 'krudo', 'evidence', 'latest.json'),
        JSON.stringify({
          at: '',
          root: p,
          records: [{ id: 'search.i-can-search', boundary: 'api', vacuous: false, status: 'passed' }],
          known: {}
        })
      )
      // The config binds vitest only; asking for playwright should exit 2 and leave evidence untouched.
      const result = krudo(['run', '--root', p, '--runner', 'playwright'], p)
      expect(result.status, shown(result)).toBe(2)
      expect(result.stderr, shown(result)).toContain('nothing to run under playwright')
      expect(
        records(p).map((r) => r.id),
        shown(result)
      ).toEqual(['search.i-can-search'])
    },
    LONG
  )

  runnerIt(
    'a file filter at a krudo root without a config leaves the evidence alone',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), { config: true })
      // Package y has a claim but no config.
      const yDir = join(w, 'packages', 'y')
      write(
        join(yDir, 'package.json'),
        JSON.stringify({ name: 'y', type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(yDir, 'node_modules'), 'dir')
      write(
        join(yDir, 'krudo', 'claims.feature.ts'),
        `import { feature, requirement } from '@krudo/core'
export const F = feature('F')
export const canDo = requirement('I can do', F)
`
      )
      // Write evidence from a previous run in y.
      write(
        join(yDir, 'krudo', 'evidence', 'latest.json'),
        JSON.stringify({
          at: '',
          root: yDir,
          records: [{ id: 'search.i-can-search', boundary: 'api', vacuous: false, status: 'passed' }],
          known: {}
        })
      )
      const result = krudo(['run', '--file', join('krudo', 'claims.feature.ts')], yDir)
      expect(result.status, shown(result)).toBe(2)
      expect(result.stderr, shown(result)).toContain('--file needs a krudo.config.ts')
      expect(
        records(yDir).map((r) => r.id),
        shown(result)
      ).toEqual(['search.i-can-search'])
      // The config of the package beside it is not borrowed, and nothing is written at the top.
      expect(passed(x), shown(result)).toEqual([])
      expect(existsSync(join(w, 'krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'a package beside the krudo root is neither run nor reported',
    () => {
      const w = workspaceAt(scratch())
      const x = pkg(join(w, 'packages', 'x'), { config: true })
      // Package y has a claim but no config.
      const yDir = join(w, 'packages', 'y')
      write(
        join(yDir, 'package.json'),
        JSON.stringify({ name: 'y', type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(yDir, 'node_modules'), 'dir')
      write(
        join(yDir, 'krudo', 'claims.feature.ts'),
        `import { feature, requirement } from '@krudo/core'
export const F = feature('F')
export const canDo = requirement('I can do', F)
`
      )
      // Run x with a file filter that touches x only.
      const result = krudo(['run', '--file', join('krudo', CLAIMS)], x)
      expect(result.status, shown(result)).toBe(0)
      expect(result.stderr, shown(result)).not.toContain('skipped')
      expect(passed(x), shown(result)).toEqual(SEARCH)
      expect(existsSync(join(yDir, 'krudo', 'evidence')), shown(result)).toBe(false)
      expect(existsSync(join(w, 'krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // D4: a claims file that cannot be loaded fails the run before anything runs
  // ---------------------------------------------------------------------------

  runnerIt(
    'a claims file that cannot be loaded fails the run before anything runs',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      // Write a broken claims file that imports from @krudo/core so it is picked up.
      write(
        join(p, 'krudo', 'broken.ts'),
        `import { requirement } from '@krudo/core'
THIS IS NOT VALID SYNTAX !!!
`
      )
      // Write the evidence of a previous run so we can confirm it is not touched.
      write(
        join(p, 'krudo', 'evidence', 'latest.json'),
        JSON.stringify({
          at: '',
          root: p,
          records: [{ id: 'search.i-can-search', boundary: 'api', vacuous: false, status: 'passed' }],
          known: {}
        })
      )
      const result = krudo(['run', '--root', p], p)
      expect(result.status, shown(result)).toBe(1)
      expect(result.stderr, shown(result)).toContain('could not load krudo/broken.ts')
      expect(result.stdout, shown(result)).not.toContain('krudo: running')
      expect(
        records(p).map((r) => r.id),
        shown(result)
      ).toEqual(['search.i-can-search'])
      expect(existsSync(join(p, '.krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // D5: dist/krudo.config.js is accepted and the shim imports it
  // ---------------------------------------------------------------------------

  runnerIt(
    'a package with only dist/krudo.config.js runs like a clean package',
    () => {
      const p = join(scratch(), 'pkg')
      write(
        join(p, 'package.json'),
        JSON.stringify({ name: basename(p), type: 'module', packageManager: PACKAGE_MANAGER }) + '\n'
      )
      symlinkSync(runners, join(p, 'node_modules'), 'dir')
      write(join(p, 'krudo', CLAIMS), claimSource({}))
      write(
        join(p, 'dist', 'krudo.config.js'),
        `import { Layer } from 'effect'
import { defineConfig } from '@krudo/core'
import { Handle } from '../krudo/claims.feature.js'
export default defineConfig({ runners: [{ runner: 'vitest', tags: [Handle], executors: Layer.succeed(Handle, { base: 1 }) }] })
`
      )
      // No krudo.config.ts or krudo.config.js at the root — only dist/krudo.config.js.
      const result = krudo(['run', '--root', p], p)
      expect(result.status, shown(result)).toBe(0)
      expect(passed(p), shown(result)).toEqual(SEARCH)
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // D6: an interrupted run leaves no run folder behind
  // ---------------------------------------------------------------------------

  runnerIt(
    'an interrupted run leaves no run folder behind',
    async () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true, slow: true })
      const shims = join(p, '.krudo')
      const evidenceDir = join(p, 'krudo', 'evidence')
      const child = spawn(process.execPath, [bin, 'run', '--root', p], {
        cwd: p,
        env,
        detached: true,
        stdio: 'ignore'
      })
      // Wait for the lock file: by this point openRun has already created the evidence folder.
      await until(() => existsSync(join(shims, 'run.lock')))
      // Send SIGINT to the krudo process only, not the whole process group.
      child.kill('SIGINT')
      await new Promise((resolve) => child.once('exit', resolve))
      // No .krudo folder and no run-* folder in evidence.
      expect(existsSync(shims), 'shims left').toBe(false)
      const runFolders = existsSync(evidenceDir) ? readdirSync(evidenceDir).filter((e) => e.startsWith('run-')) : []
      expect(runFolders, 'run folders left').toEqual([])
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // D7: the lock message names the lock file
  // ---------------------------------------------------------------------------

  runnerIt(
    'a lock held by a process that is not krudo is refused, and the message names the lock',
    async () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      // Start a live process whose number we write into the lock.
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        stdio: 'ignore'
      })
      const exited = new Promise((resolve) => child.once('exit', resolve))
      try {
        // Ensure the process is alive before writing the lock.
        await new Promise((resolve) => setTimeout(resolve, 50))
        write(join(p, '.krudo', 'run.lock'), String(child.pid!))
        const result = krudo(['run', '--root', p], p)
        expect(result.status, shown(result)).toBe(1)
        expect(result.stderr, shown(result)).toContain('another krudo run is active')
        expect(result.stderr, shown(result)).toContain('.krudo/run.lock')
      } finally {
        child.kill()
        await exited
      }
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // D8: a code typed without its namespace is answered with the code it meant
  // ---------------------------------------------------------------------------

  runnerIt(
    'a code typed without its namespace is answered with the code it meant',
    () => {
      // Use a workspace so that the package is at packages/shop, not at the root.
      // This ensures 'i-can-search' resolves to a path that is not inside any package.
      const w = workspaceAt(scratch())
      const shopDir = pkg(join(w, 'packages', 'shop'), { config: true })
      // Write the evidence of a last run so we can confirm it is not touched.
      write(
        join(w, 'krudo', 'evidence', 'latest.json'),
        JSON.stringify({
          at: '',
          root: w,
          records: [{ id: 'search.i-can-search', boundary: 'api', vacuous: false, status: 'passed' }],
          known: {}
        })
      )
      // 'i-can-search' has no namespace prefix, so it is classified as a package, not a code.
      // From the workspace root it resolves to w/i-can-search which is not inside packages/shop.
      const result = krudo(['run', '--root', w, 'i-can-search'], w)
      expect(result.status, shown(result)).toBe(2)
      expect(result.stderr, shown(result)).toContain("did you mean 'SHOP-R.i-can-search'")
      expect(
        records(w).map((r) => r.id),
        shown(result)
      ).toEqual(['search.i-can-search'])
      void shopDir
    },
    LONG
  )

  // ---------------------------------------------------------------------------
  // O1: with --json, stdout is the evidence and nothing else
  // ---------------------------------------------------------------------------

  runnerIt(
    'with --json, stdout is the evidence and nothing else',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      const result = krudo(['run', '--root', p, '--json'], p)
      expect(result.status, shown(result)).toBe(0)
      let parsed: { records: ReadonlyArray<unknown> } | undefined
      expect(() => {
        parsed = JSON.parse(result.stdout) as { records: ReadonlyArray<unknown> }
      }, 'stdout must be valid JSON').not.toThrow()
      expect(parsed?.records, shown(result)).toHaveLength(2)
      expect(result.stdout, shown(result)).not.toContain('krudo: running')
      expect(result.stderr, shown(result)).toContain('krudo: running')
    },
    LONG
  )

  runnerIt(
    'with --json, the output of a command after -- goes to stderr',
    () => {
      const p = pkg(join(scratch(), 'pkg'), { config: true })
      // The command both records evidence and prints to stdout (which should go to stderr with --json).
      const script = `
const fs = require('node:fs');
const ev = process.env.KRUDO_EVIDENCE;
fs.writeFileSync(ev + '/a.jsonl', '{"id":"search.i-can-search","boundary":"api","vacuous":false,"status":"passed"}\\n');
console.log('from the command');
`
      const result = krudo(['run', '--root', p, '--json', '--', 'node', '-e', script], p)
      expect(result.status, shown(result)).toBe(0)
      // stdout must be one JSON document and nothing more.
      expect(() => JSON.parse(result.stdout), 'stdout must be valid JSON').not.toThrow()
      expect(result.stderr, shown(result)).toContain('from the command')
    },
    LONG
  )
})
