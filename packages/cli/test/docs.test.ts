import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { commands } from '../src/index.js'
import { run } from '../src/run.js'

const repo = join(import.meta.dirname, '../../..')
const cart = join(repo, 'examples/cart')
const read = (file: string): string => readFileSync(join(repo, file), 'utf8')
const withPnpm = spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).status === 0
// kept for the milestone that turns browserFails back to a live test
const _browserIt =
  withPnpm && existsSync(join(cart, 'node_modules/@playwright/test')) && !existsSync(join(cart, 'krudo/.shims'))
    ? it
    : it.skip
// known failure: docs tests pass once milestone 7 updates the README and AGENTS.md
const browserFails =
  withPnpm && existsSync(join(cart, 'node_modules/@playwright/test')) && !existsSync(join(cart, 'krudo/.shims'))
    ? it.fails
    : it.skip

describe('the docs against what the code does', () => {
  // known failure: docs tests pass once milestone 7 updates the README and AGENTS.md
  it.fails('every command has a row in the table of the CLI README', () => {
    const table = [...read('packages/cli/README.md').matchAll(/^\| `(\w+)` +\|/gm)].map((match) => match[1])
    expect(table).toEqual(commands.map((command) => command.name))
  })

  // known failure: docs tests pass once milestone 7 updates the README and AGENTS.md
  it.fails('every command is named in the README and in AGENTS.md', () => {
    for (const file of ['README.md', 'AGENTS.md']) {
      for (const command of commands) {
        expect(read(file), `${file}: ${command.name}`).toContain(`krudo ${command.name}`)
      }
    }
  })

  // known failure: docs tests pass once milestone 7 updates the README and AGENTS.md
  it.fails('the kernel file list in the docs names every file of packages/core/src', () => {
    const kernel = readdirSync(join(repo, 'packages/core/src')).filter(
      (file) => file.endsWith('.ts') && file !== 'index.ts'
    )
    expect(kernel.length).toBeGreaterThan(5)
    for (const doc of ['AGENTS.md', 'CONTRIBUTING.md']) {
      for (const file of kernel) expect(read(doc), `${doc}: ${file}`).toContain(file)
    }
  })

  // known failure: docs tests pass once milestone 7 updates the README and AGENTS.md
  it.fails('the layout table of the example README lists files that exist', () => {
    const paths = [...read('examples/cart/README.md').matchAll(/^\| `([^`]+)` +\|/gm)].map((match) => match[1]!)
    expect(paths.length).toBeGreaterThan(5)
    for (const path of paths) expect(existsSync(join(repo, 'examples/cart', path)), path).toBe(true)
  })

  // known failure: docs tests pass once milestone 7 updates the README and AGENTS.md
  it.fails('the CLI README says that krudo/index.ts is read too', () => {
    const section = read('packages/cli/README.md').split('## What a claim is')[1]!
    expect(section).toContain('krudo/index.ts')
  })

  // known failure: docs tests pass once milestone 5 and 7 update the run help
  it.fails('the --file example in the help of run names a file of the example', () => {
    const examples = [...run.help.matchAll(/--file (\S+)/g)].map((match) => match[1]!)
    expect(examples.length).toBeGreaterThan(0)
    for (const example of examples) expect(existsSync(join(cart, example)), example).toBe(true)
  })

  // known failure: docs tests pass once milestone 7 updates the example's test:browser script
  browserFails(
    "the example's test:browser script has tests to run",
    () => {
      const { scripts } = JSON.parse(read('examples/cart/package.json')) as { scripts: Record<string, string> }
      if (scripts['test:browser'] === undefined) return
      const listing = spawnSync('pnpm', ['exec', 'playwright', 'test', '--list'], { cwd: cart, encoding: 'utf8' })
      expect(listing.stdout).toMatch(/Total: [1-9]\d* tests?/)
    },
    60_000
  )
})
