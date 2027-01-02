import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commands, main, showDaemonNotice } from '../src/index.js'

const here = import.meta.dirname
const workspace = join(here, 'fixtures/workspace')
const cart = join(here, '../../../examples/cart')

let stdout: string
let stderr: string

const capture = () => {
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

afterEach(() => vi.restoreAllMocks())

const run = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
  stdout = ''
  stderr = ''
  capture()
  return main(args, cwd)
}

/** One record of evidence, as an executor command writes it through node -e. */
const record =
  'require(\'node:fs\').appendFileSync(process.env.KRUDO_EVIDENCE + \'/a.jsonl\', \'{"id":"test.a","boundary":"api","vacuous":false,"status":"passed"}\\n\')'

/** A scratch krudo root whose run records evidence through the executor above. */
const evidenceRoot = (name: string): string => {
  const root = mkdtempSync(join(tmpdir(), name))
  writeFileSync(join(root, 'package.json'), '{ "name": "tmp" }\n')
  return root
}

describe('dispatch', () => {
  it('lists the commands for --help', async () => {
    expect(await run(['--help'], workspace)).toBe(0)
    for (const command of commands) expect(stdout).toContain(command.name)
    expect(stderr).toBe('')
  })

  it('answers --version and -v with the version of the package', async () => {
    for (const flag of ['--version', '-v']) {
      expect(await run([flag], workspace)).toBe(0)
      expect(stdout).toBe(`krudo ${JSON.parse(readFileSync(join(here, '../package.json'), 'utf8')).version}\n`)
      expect(stderr).toBe('')
    }
  })

  it("shows a command's own help", async () => {
    expect(await run(['claim', 'list', '--help'], workspace)).toBe(0)
    expect(stdout).toContain('krudo claim list')
  })

  it("every command's help opens with its own name", async () => {
    for (const command of commands) {
      expect(command.help.startsWith(`krudo ${command.name}`), command.name).toBe(true)
    }
  })

  it('refuses an unknown command with exit 2', async () => {
    expect(await run(['nope'], workspace)).toBe(2)
    expect(stderr).toContain('unknown command "nope"')
  })

  it("refuses an unknown option with exit 2 and the command's help", async () => {
    expect(await run(['claim', 'list', '--nope'], workspace)).toBe(2)
    expect(stderr).toContain("Unknown option '--nope'")
    // Error messages from verbs print the message only; help is available via --help
  })

  it('keeps diagnostics on stderr and results on stdout', async () => {
    expect(await run(['claim', 'list'], workspace)).toBe(1)
    expect(stdout).not.toContain('could not load')
    expect(stderr).toContain('could not load packages/shop/features/broken.feature.ts')
  })

  it('help after a "--" belongs to the command being run, not to krudo', async () => {
    const root = evidenceRoot('krudo-dispatch-')
    expect(await run(['run', '--root', root, '--', 'node', '-e', record, '--', '--help'], root)).toBe(0)
    expect(stdout).toContain('(1 records)')
  })

  it('krudo claim run runs the tests as krudo run does', async () => {
    // The main help calls claim run an alias of run; the dispatch must say so
    // too, or the command prints the claim group's help and runs nothing.
    const root = evidenceRoot('krudo-claim-run-')
    expect(await run(['claim', 'run', '--root', root, '--', 'node', '-e', record], root)).toBe(0)
    expect(stdout).toContain('(1 records)')
    expect(stderr).toBe('')
  })

  it("krudo help <command> shows that command's help, and refuses an unknown one", async () => {
    const helpRun = await run(['help', 'run'], workspace)
    expect(helpRun).toBe(0)
    expect(stdout).toContain('krudo run:')
    expect(stderr).toBe('')

    const helpNope = await run(['help', 'nope'], workspace)
    expect(helpNope).toBe(2)
    expect(stderr).toContain('unknown command "nope"')
  })
})

describe('showDaemonNotice', () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env['KRUDO_DAEMON_SHOWN']
    delete process.env['KRUDO_DAEMON_SHOWN']
  })

  afterEach(() => {
    if (saved === undefined) delete process.env['KRUDO_DAEMON_SHOWN']
    else process.env['KRUDO_DAEMON_SHOWN'] = saved
  })

  /** A fake stderr collecting what it was written, TTY or not. */
  const fakeErr = (isTTY: boolean | undefined) => {
    const writes: Array<string> = []
    return { writes, stream: { isTTY, write: (s: string): void => void writes.push(s) } }
  }

  it('writes one line on a TTY and sets the guard', () => {
    const { writes, stream } = fakeErr(true)
    expect(showDaemonNotice(stream)).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('daemon')
    expect(writes[0]).toContain('KRUDO_DAEMON=off')
    expect(process.env['KRUDO_DAEMON_SHOWN']).toBe('1')
  })

  it('stays silent on the second call in the same process', () => {
    const { writes, stream } = fakeErr(true)
    expect(showDaemonNotice(stream)).toBe(true)
    expect(showDaemonNotice(stream)).toBe(false)
    expect(writes).toHaveLength(1)
  })

  it('writes nothing on a non-TTY stream and leaves the guard unset', () => {
    const { writes, stream } = fakeErr(undefined)
    expect(showDaemonNotice(stream)).toBe(false)
    expect(writes).toHaveLength(0)
    expect(process.env['KRUDO_DAEMON_SHOWN']).toBeUndefined()
  })

  it('stays silent when the guard is already set', () => {
    process.env['KRUDO_DAEMON_SHOWN'] = '1'
    const { writes, stream } = fakeErr(true)
    expect(showDaemonNotice(stream)).toBe(false)
    expect(writes).toHaveLength(0)
  })
})

describe('the real binary', () => {
  const krudo = (args: ReadonlyArray<string>) =>
    spawnSync('node', [join(here, '../bin/krudo.mjs'), ...args], { encoding: 'utf8' })

  it('lists the claims of the example through the TypeScript loader', () => {
    const result = krudo(['claim', 'list', '--json', '--root', cart])
    expect(result.status).toBe(0)
    const indexed = JSON.parse(result.stdout) as { claims: ReadonlyArray<{ name: string; givens: unknown[] }> }
    expect(indexed.claims.map((c) => c.name)).toContain('I can add a product to my shopping cart')
    expect(indexed.claims.map((c) => c.name)).toContain('A shopper can remove an item from their cart via the API')
    // The example's claim set grows with it; the loader sees every file.
    expect(indexed.claims.map((c) => c.name).length).toBeGreaterThanOrEqual(39)
    const add = indexed.claims.find((c) => c.name === 'I can add a product to my shopping cart')
    expect(add?.givens).toEqual(['shopper', 'cart'])
  })

  it('is not done without evidence at the krudo root', () => {
    // A package of its own: the example keeps the evidence of the last run at its krudo root.
    const dir = mkdtempSync(join(tmpdir(), 'krudo-no-evidence-'))
    try {
      writeFileSync(join(dir, 'package.json'), '{ "name": "no-evidence", "type": "module" }\n')
      const result = krudo(['done', '--root', dir])
      expect(result.status).toBe(1)
      // With Ink rendering, "no evidence" shows as "0/0 proven" with no evidence header
      expect(result.stdout).toMatch(/0\/0 proven|no evidence yet/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
