import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import {
  chmodSync,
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

export default defineConfig([{ runner: 'vitest', tags: [Handle], executors: Layer.succeed(Handle, { base: 1 }) }])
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
    'M1: --file runs in the package that owns the file, not in the first package of the workspace',
    () => {
      const w = workspaceAt(scratch())
      for (const name of ['a', 'b']) mkdirSync(join(w, 'packages', name))
      const order = readdirSync(join(w, 'packages'))
      const decoy = join(w, 'packages', order[0]!)
      const owner = join(w, 'packages', order[1]!)
      write(join(decoy, 'package.json'), '{ "name": "decoy", "type": "module" }\n')
      pkg(owner, { config: true })
      const result = krudo(['run', '--root', w, '--file', join('packages', order[1]!, 'krudo', CLAIMS)], w)
      expect(passed(w), shown(result)).toEqual(SEARCH)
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
    "M4: a package without a config is not run on another package's config",
    () => {
      const w = workspaceAt(scratch())
      pkg(join(w, 'packages', 'x'), { config: true })
      pkg(join(w, 'packages', 'y'), {
        feature: 'Basket',
        featureExport: 'Basket',
        claim: 'I can check out',
        claimExport: 'canCheckOut'
      })
      const result = krudo(['run', '--root', w], w)
      expect(result.status, shown(result)).toBe(0)
      expect(result.stderr, shown(result)).toContain('packages/y')
      expect(passed(w)).toEqual(SEARCH)
    },
    LONG
  )

  runnerIt(
    'M4: a package with its own config runs on that config',
    () => {
      const w = workspaceAt(scratch())
      pkg(join(w, 'packages', 'x'), { config: true })
      pkg(join(w, 'packages', 'y'), {
        config: true,
        tag: 'basket',
        feature: 'Basket',
        featureExport: 'Basket',
        claim: 'I can check out',
        claimExport: 'canCheckOut'
      })
      const result = krudo(['run', '--root', w], w)
      expect(passed(w), shown(result)).toEqual([
        'basket.i-can-check-out',
        'basket.i-can-check-out',
        'search.i-can-search',
        'search.i-can-search'
      ])
    },
    LONG
  )

  runnerIt(
    'M4: a package with no claims is left as it was',
    () => {
      const w = workspaceAt(scratch())
      pkg(join(w, 'packages', 'x'), { config: true })
      write(join(w, 'packages', 'z', 'package.json'), '{ "name": "z", "type": "module" }\n')
      const result = krudo(['run', '--root', w], w)
      expect(passed(w), shown(result)).toEqual(SEARCH)
      expect(existsSync(join(w, 'packages', 'z', 'krudo')), shown(result)).toBe(false)
    },
    LONG
  )

  runnerIt(
    'M5: two features with the same name, in two packages, each run under their own export',
    () => {
      const w = workspaceAt(scratch())
      pkg(join(w, 'packages', 'x'), {
        config: true,
        featureExport: 'SearchA',
        claim: 'I can do A',
        claimExport: 'aWorks'
      })
      pkg(join(w, 'packages', 'y'), {
        config: true,
        featureExport: 'SearchB',
        claim: 'I can do B',
        claimExport: 'bWorks'
      })
      const result = krudo(['run', '--root', w], w)
      expect(passed(w), shown(result)).toEqual([
        'search.i-can-do-a',
        'search.i-can-do-a',
        'search.i-can-do-b',
        'search.i-can-do-b'
      ])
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
      const result = krudo(['codes', '--root', p], p)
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
      const result = krudo(['claims', '--json', '--root', p], p)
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
      expect(verdict.stdout).toMatch(/search\.i-can-filter \([^)]*\) was never run/)
    },
    LONG
  )

  it("characterization: the example's codes are not the ones krudo codes derives", () => {
    const dir = join(cart, 'krudo')
    const coded = readdirSync(dir)
      .filter((name) => name.startsWith('CART-R.'))
      .map((name) => {
        const text = readFileSync(join(dir, name), 'utf8')
        return { claim: /requirement\(\s*'([^']+)'/.exec(text)?.[1], code: /code: '([^']+)'/.exec(text)?.[1] }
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
})
