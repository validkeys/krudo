import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { commands } from '../src/index.js'
import { claims } from '../src/claims.js'
import { codes } from '../src/codes.js'
import { lint } from '../src/lint.js'
import { run } from '../src/run.js'

const repo = join(import.meta.dirname, '../../..')
const cart = join(repo, 'examples/cart')
const read = (file: string): string => readFileSync(join(repo, file), 'utf8')
const withPnpm = spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).status === 0
const browserIt = withPnpm && existsSync(join(cart, 'node_modules/@playwright/test')) ? it : it.skip

describe('the docs against what the code does', () => {
  it('every command has a row in the table of the CLI README', () => {
    // Table rows now have multi-word names like "brief list", "claim lint"
    const table = [...read('packages/cli/README.md').matchAll(/^\| `([\w ]+)` +\|/gm)].map((match) => match[1]?.trim())
    expect(table).toEqual(commands.map((command) => command.name))
  })

  it('every command is named in the README and in AGENTS.md', () => {
    for (const file of ['README.md', 'AGENTS.md']) {
      for (const command of commands) {
        expect(read(file), `${file}: ${command.name}`).toContain(`krudo ${command.name}`)
      }
    }
  })

  it('the kernel file list in the docs names every file of packages/core/src', () => {
    const kernel = readdirSync(join(repo, 'packages/core/src')).filter(
      (file) => file.endsWith('.ts') && file !== 'index.ts'
    )
    expect(kernel.length).toBeGreaterThan(5)
    for (const doc of ['AGENTS.md', 'CONTRIBUTING.md']) {
      for (const file of kernel) expect(read(doc), `${doc}: ${file}`).toContain(file)
    }
  })

  it('the layout table of the example README lists files that exist', () => {
    const paths = [...read('examples/cart/README.md').matchAll(/^\| `([^`]+)` +\|/gm)].map((match) => match[1]!)
    expect(paths.length).toBeGreaterThan(5)
    for (const path of paths) expect(existsSync(join(repo, 'examples/cart', path)), path).toBe(true)
  })

  it('the CLI README says how claims are found', () => {
    const section = read('packages/cli/README.md').split('## What a claim is')[1]!
    expect(section).toContain('@krudo/core')
  })

  it('the --file example in the help of run names a file of the example', () => {
    const examples = [...run.help.matchAll(/--file (\S+)/g)].map((match) => match[1]!)
    expect(examples.length).toBeGreaterThan(0)
    for (const example of examples) expect(existsSync(join(cart, example)), example).toBe(true)
  })

  browserIt(
    "the example's test:browser script has tests to run",
    () => {
      const { scripts } = JSON.parse(read('examples/cart/package.json')) as { scripts: Record<string, string> }
      const script = scripts['test:browser']
      if (script === undefined) return
      if (script.includes('krudo run')) {
        // krudo run --runner playwright passes when krudo.config.ts has a playwright binding
        expect(existsSync(join(cart, 'krudo.config.ts'))).toBe(true)
        const config = readFileSync(join(cart, 'krudo.config.ts'), 'utf8')
        expect(config).toContain('playwright')
        return
      }
      // A script that runs playwright test keeps the --list check.
      const listing = spawnSync('pnpm', ['exec', 'playwright', 'test', '--list'], { cwd: cart, encoding: 'utf8' })
      expect(listing.stdout).toMatch(/Total: [1-9]\d* tests?/)
    },
    60_000
  )
})

describe('the help texts say what krudo does (Doc1 to Doc4, O2, O4)', () => {
  it('every path under examples/ in a help text names a file of the example', () => {
    const helpTexts = commands.map((cmd) => cmd.help)
    for (const text of helpTexts) {
      const paths = [...text.matchAll(/examples\/cart\/[^\s'"]+/g)].map((m) => m[0]!)
      for (const p of paths) {
        const abs = join(repo, p)
        expect(existsSync(abs), `${p} not found`).toBe(true)
      }
    }
  })

  it('the help of claims and of lint say how claims are found', () => {
    expect(claims.help).toContain('@krudo/core')
    expect(lint.help).toContain('@krudo/core')
  })

  it('the help of codes lists the code of a parent as a source of a namespace', () => {
    expect(codes.help).toMatch(/^\s+4\./m)
  })

  it('the help of run says that a filtered run replaces the evidence', () => {
    // Doc3: the fix added language about the evidence being replaced.
    expect(run.help).toContain('replaces')
  })

  it('the exit codes of run do not promise the exit code of the test command', () => {
    expect(run.help).not.toContain("the test command's")
  })

  it("every command's help that names a root or a package says the path is relative to the current directory", () => {
    for (const cmd of commands) {
      // A command that takes no path at all (up, config) has nothing to say about one.
      const takesPath = cmd.help.includes('--root') || /(^|\n)\s*package\b/m.test(cmd.help)
      if (!takesPath) continue
      expect(cmd.help, cmd.name).toMatch(/relative to the current/i)
    }
  })
})
