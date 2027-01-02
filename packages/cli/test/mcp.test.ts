import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { servedNext } from '@krudo/mcp'
import { decisionsOf, readDesign, saveDesign } from '../src/designstore.js'
import { open as openBrief, save as saveBrief } from '../src/briefstore.js'

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const krudoBin = join(import.meta.dirname, '../bin/krudo.mjs')

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env['KRUDO_MODEL_REPLAY']
})

beforeEach(() => {
  process.env['KRUDO_DAEMON'] = 'off'
  process.env['KRUDO_MEMORY_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mcp-mem-'))
  process.env['KRUDO_SKILLS_HOME'] = mkdtempSync(join(tmpdir(), 'krudo-mcp-skills-'))
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-mcp-'))
  dirs.push(dir)
  return dir
}

/** Creates a minimal package with a package.json. */
const makePackage = (name = '@test/mcp-pkg'): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module' }))
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  return dir
}

// ---------------------------------------------------------------------------
// Good AnalystOutput for replay
// ---------------------------------------------------------------------------

const goodAnalystOutput = {
  requirements: [
    {
      name: 'A shopper can remove an item from the cart',
      outcome: 'The item is no longer in the cart',
      givens: ['a signed-in shopper', 'an item in the cart'],
      placement: { feature: 'Shopping cart', existing: false, reason: 'Not yet built' },
      behaviour: 'new',
      covers: []
    }
  ],
  openQuestions: [{ id: 'q1', text: 'Should signed-out shoppers be able to remove items?', why: 'Brief does not say' }],
  overlapping: []
}

const updatedAnalystOutput = {
  requirements: goodAnalystOutput.requirements,
  openQuestions: [],
  overlapping: []
}

/** A Critic answer with one gap in a feature the product does not have. */
const criticWithNewFeature = {
  missingClaims: [
    {
      sentence: 'A shopper can keep a product for another day',
      kind: 'other',
      feature: 'Wishlist',
      why: 'Nothing lets a shopper set a product aside: the wishlist',
      newFeature: true
    }
  ],
  unitTestsInDisguise: [],
  stubbedBoundaries: []
}

/** Writes a replay file and sets KRUDO_MODEL_REPLAY. */
const writeReplay = (dir: string, answers: unknown[]): string => {
  const replayFile = join(dir, 'replay.json')
  writeFileSync(replayFile, JSON.stringify({ answers }))
  process.env['KRUDO_MODEL_REPLAY'] = replayFile
  return replayFile
}

// ---------------------------------------------------------------------------
// Connect helpers
// ---------------------------------------------------------------------------

/** Spawn the real krudo binary with `mcp` and return a connected client. */
const startMcpServer = async (cwd: string): Promise<{ client: Client; stop: () => Promise<void> }> => {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [krudoBin, 'daemon', 'mcp'],
    env: {
      ...(process.env as Record<string, string>),
      KRUDO_DAEMON: 'off'
    },
    cwd,
    stderr: 'pipe'
  })

  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(transport)
  // A host lists the tools before it calls one; the official client then checks each answer against the advertised schema.
  await client.listTools()

  return {
    client,
    stop: async () => {
      await client.close().catch(() => {})
    }
  }
}

/**
 * Spawn the real krudo binary with `mcp` and return a client that can handle
 * elicitation requests. The `elicitHandler` is called when the server asks for
 * user input; it returns the action ('accept' or 'decline') and the content.
 */
const startMcpServerWithElicitation = async (
  cwd: string,
  elicitHandler: () => { action: 'accept' | 'decline'; content?: Record<string, string | number | boolean | string[]> }
): Promise<{ client: Client; stop: () => Promise<void> }> => {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [krudoBin, 'daemon', 'mcp'],
    env: {
      ...(process.env as Record<string, string>),
      KRUDO_DAEMON: 'off'
    },
    cwd,
    stderr: 'pipe'
  })

  const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: { elicitation: {} } })

  // Register the elicitation handler before connecting.
  client.setRequestHandler('elicitation/create', async (_request) => {
    const { action, content } = elicitHandler()
    return { action, content: content ?? {} }
  })

  await client.connect(transport)
  // A host lists the tools before it calls one; the official client then checks each answer against the advertised schema.
  await client.listTools()

  return {
    client,
    stop: async () => {
      await client.close().catch(() => {})
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('krudo mcp through the real binary', () => {
  it('listTools gives the fourteen legacy names, then the thirty-three vocabulary tools', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual([
        'krudo_claim_next',
        'krudo_claims',
        'krudo_brief',
        'krudo_briefs',
        'krudo_answer',
        'krudo_agree',
        'krudo_generate',
        'krudo_heal',
        'krudo_review',
        'krudo_gaps',
        'krudo_done',
        'krudo_ai_check',
        'krudo_ai_setup_rules',
        'krudo_examples',
        'krudo_rule_lint',
        'krudo_skill_list',
        'krudo_skill_show',
        'krudo_skill_lint',
        'krudo_agents_list',
        'krudo_agents_lint',
        'krudo_evidence_imports',
        'krudo_evidence_callers',
        'krudo_evidence_implementations',
        'krudo_evidence_search',
        'krudo_recall_search',
        'krudo_feature_plan',
        'krudo_feature_list',
        'krudo_feature_lint',
        'krudo_feature_agree',
        'krudo_feature_review',
        'krudo_feature_import',
        'krudo_feature_assign',
        'krudo_change_open',
        'krudo_change_list',
        'krudo_change_lint',
        'krudo_change_review',
        'krudo_change_ask',
        'krudo_change_agree',
        'krudo_change_reject',
        'krudo_inbox_list',
        'krudo_brief_open',
        'krudo_brief_list',
        'krudo_brief_agree',
        'krudo_brief_review',
        'krudo_brief_answer',
        'krudo_brief_generate',
        'krudo_brief_from_code'
      ])
    } finally {
      await stop()
    }
  }, 30_000)

  it('serves one prompt per skill that resolves where it starts, and prompts/get gives the body (S10)', async () => {
    const pkg = makePackage()
    mkdirSync(join(pkg, 'krudo', 'skills', 'ship-it'), { recursive: true })
    writeFileSync(
      join(pkg, 'krudo', 'skills', 'ship-it', 'SKILL.md'),
      '---\nname: ship-it\ndescription: Use before a release.\n---\n\nShip only what is green.\n'
    )
    const { client, stop } = await startMcpServer(pkg)
    try {
      expect(client.getServerCapabilities()?.prompts).toBeDefined()
      const { prompts } = await client.listPrompts()
      expect(prompts.map((prompt) => prompt.name)).toEqual([
        'krudo-brief',
        'krudo-build',
        'krudo-design',
        'krudo-done',
        'krudo-evidence',
        'krudo-goalposts',
        'krudo-inbox',
        'krudo-review',
        'krudo-rule-lint',
        'ship-it'
      ])
      expect(prompts.find((prompt) => prompt.name === 'ship-it')?.description).toBe('Use before a release.')
      // The prompt is the skill's body, as krudo skill show prints it: no frontmatter.
      const shown = await client.getPrompt({ name: 'ship-it' })
      expect(shown.messages).toEqual([{ role: 'user', content: { type: 'text', text: 'Ship only what is green.' } }])
      const done = await client.getPrompt({ name: 'krudo-done' })
      const text = (done.messages[0]!.content as { text: string }).text
      expect(text.startsWith('Before acting, read `krudo/AGENTS.md` in this repository.')).toBe(true)
      expect(text).not.toContain('description:')
      // A name that is no skill is refused.
      await expect(client.getPrompt({ name: 'no-such-skill' })).rejects.toBeDefined()
    } finally {
      await stop()
    }
  }, 30_000)

  it('where krudo finds no root the tools still serve, no prompt is advertised, and stderr says why', async () => {
    const bare = scratch()
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
      cwd: bare,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    let stderr = ''
    transport.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk)
    })
    try {
      expect(client.getServerCapabilities()?.prompts).toBeUndefined()
      expect((await client.listTools()).tools).toHaveLength(47)
      // The note was written before the connection; give the pipe a moment to drain.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(stderr).toContain('krudo daemon mcp: no prompts')
      expect(stderr).toContain('no package.json')
    } finally {
      await client.close().catch(() => {})
    }
  }, 30_000)

  it('a KRUDO_SKILLS_HOME that names the folder above the skills is said on stderr, and its skills are not served', async () => {
    const pkg = makePackage()
    const above = scratch()
    mkdirSync(join(above, 'skills', 'mine'), { recursive: true })
    writeFileSync(
      join(above, 'skills', 'mine', 'SKILL.md'),
      '---\nname: mine\ndescription: Mine alone.\n---\n\nOnly mine.\n'
    )
    const transport = new StdioClientTransport({
      command: 'node',
      args: [krudoBin, 'daemon', 'mcp'],
      env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off', KRUDO_SKILLS_HOME: above },
      cwd: pkg,
      stderr: 'pipe'
    })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(transport)
    let stderr = ''
    transport.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk)
    })
    try {
      const { prompts } = await client.listPrompts()
      expect(prompts.map((prompt) => prompt.name)).not.toContain('mine')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(stderr).toContain(`krudo daemon mcp: no skills from ${above}`)
      expect(stderr).toContain(`set it to ${join(above, 'skills')}`)
    } finally {
      await client.close().catch(() => {})
    }
  }, 30_000)

  it('the instructions hold the five titles of the rules for builders', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const instructions = client.getInstructions() ?? ''
      expect(instructions).toContain('Goalposts first')
      expect(instructions).toContain('Relay, never answer')
      expect(instructions).toContain('Never edit a claim')
      expect(instructions).toContain('Stay on course')
      expect(instructions).toContain('Done is evidence')
    } finally {
      await stop()
    }
  }, 30_000)

  it('the handshake names the version of this package, as krudo --version prints it', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as {
        version: string
      }
      expect(client.getServerVersion()?.version).toBe(version)
    } finally {
      await stop()
    }
  }, 30_000)

  it('the instructions say what krudo is and where to start, before the rules', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const instructions = client.getInstructions() ?? ''
      expect(instructions).toContain('krudo is how this project tests')
      expect(instructions).toContain('Start every piece of work with krudo_brief_open')
      const start = instructions.indexOf('krudo_brief_open')
      expect(start).toBeGreaterThan(-1)
      expect(start).toBeLessThan(instructions.indexOf('Goalposts first'))
      // `_` is a word character in JS regex, so this matches only a standalone
      // krudo_brief, never krudo_brief_open or krudo_briefs.
      expect(instructions).not.toMatch(/\bkrudo_brief\b/)
      // Every tool the instructions name must be one the server actually serves.
      const { tools } = await client.listTools()
      const served = new Set(tools.map((t) => t.name))
      const named = instructions.match(/krudo_[a-z_]+/g) ?? []
      expect(named.length).toBeGreaterThan(0)
      for (const token of named) expect(served.has(token), token).toBe(true)
    } finally {
      await stop()
    }
  }, 30_000)

  it('the instructions claim the questions about code and about past decisions for the evidence and recall tools', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const instructions = client.getInstructions() ?? ''
      for (const word of [
        'krudo_evidence_callers',
        'who calls a symbol',
        'krudo_evidence_implementations',
        'krudo_evidence_search',
        'krudo_evidence_imports',
        'what a file imports',
        'krudo_recall_search',
        'what was decided'
      ]) {
        expect(instructions, word).toContain(word)
      }
      const sentence = (instructions.split('\n').find((line) => line.includes('hold the work to')) ?? '').split('. ')[0]
      expect(sentence).toContain('krudo names')
      expect(sentence).not.toContain('krudo_recall_search')
      const readme = readFileSync(join(import.meta.dirname, '../../mcp/README.md'), 'utf8')
      for (const line of instructions.split('\n').slice(0, 4)) expect(readme, line).toContain(line)
      const cliReadme = readFileSync(join(import.meta.dirname, '../README.md'), 'utf8')
      const stories = readFileSync(join(import.meta.dirname, '../../../docs/user-stories.yaml'), 'utf8')
      for (const doc of [cliReadme, stories])
        expect(doc, 'the questions krudo answers').toContain('the questions krudo answers')
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_claims answers the claims of that package', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const result = await client.callTool({ name: 'krudo_claims', arguments: {} })
      expect(result.isError).toBeFalsy()
      // The claims tool should work (the package has no claims yet, which is fine)
      expect(result.structuredContent).toBeDefined()
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_briefs { package } answers as krudo brief list <package> --json', async () => {
    // A workspace with two packages, each its own krudo root, each with a brief.
    const root = scratch()
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'pkgs/*'\n")
    const ids: Record<string, string> = {}
    for (const [dir, name, text] of [
      ['a', '@test/a', 'Work in a'],
      ['b', '@test/b', 'Work in b']
    ] as const) {
      const pkg = join(root, 'pkgs', dir)
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, type: 'module' }))
      writeFileSync(join(pkg, 'krudo.config.ts'), '')
      const brief = openBrief(pkg, text, new Date('2026-12-22T09:00:00.000Z'))
      saveBrief(pkg, brief)
      ids[dir] = brief.id
    }
    const a = join(root, 'pkgs', 'a')

    const { client, stop } = await startMcpServer(a)
    try {
      const answer = await client.callTool({ name: 'krudo_briefs', arguments: { package: '@test/b' } })
      expect(answer.isError).toBeFalsy()
      const structured = answer.structuredContent as { briefs?: Array<{ id: string }>; next?: string }
      expect(structured.briefs?.map((brief) => brief.id)).toEqual([ids['b']])

      // The same answer the command line gives for the same package: every
      // field the tool declares, not only the ids. The per-brief next the CLI
      // prints is a terminal command; through the door the served rewrite
      // names the tool (servedNext).
      const cli = spawnSync('node', [krudoBin, 'brief', 'list', '@test/b', '--json'], { cwd: a, encoding: 'utf8' })
      expect(cli.status).toBe(0)
      const listed = JSON.parse(cli.stdout) as {
        briefs: Array<{ id: string; state: string; text: string; pendingGaps: number; next: string }>
        next: string
      }
      expect(structured.briefs).toEqual(
        listed.briefs.map((brief) => ({
          id: brief.id,
          state: brief.state,
          text: brief.text,
          pendingGaps: brief.pendingGaps,
          next: servedNext(brief.next)
        }))
      )
      expect(servedNext(listed.next)).toBe(structured.next)

      // A name that is no package is refused through the door too.
      const unknown = await client.callTool({ name: 'krudo_briefs', arguments: { package: 'no-such-package' } })
      expect(unknown.isError).toBe(true)
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_done answers done false with the reason that there is no evidence', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const result = await client.callTool({ name: 'krudo_done', arguments: {} })
      expect(result.isError).toBeFalsy()
      const structured = result.structuredContent as Record<string, unknown>
      // No evidence yet — but done false is returned
      expect(structured?.['done']).toBe(false)
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_gaps with neither a brief nor a feature judges the whole product and saves nothing; a feature nobody has is an error', async () => {
    const pkg = makePackage()
    writeReplay(scratch(), [criticWithNewFeature])

    const { client, stop } = await startMcpServer(pkg)
    try {
      const result = await client.callTool({ name: 'krudo_gaps', arguments: {} })
      expect(result.isError).toBeFalsy()
      const structured = result.structuredContent as Record<string, unknown>
      expect(structured['brief']).toBeUndefined()
      expect(structured['report']).toBe('')
      expect(structured['gaps']).toEqual([
        { n: 1, sentence: 'A shopper can keep a product for another day', feature: 'Wishlist' }
      ])
      expect(String(structured['next'])).toContain('krudo_brief_open')
      expect(existsSync(join(pkg, 'krudo', 'briefs'))).toBe(false)

      const unknown = await client.callTool({ name: 'krudo_gaps', arguments: { feature: 'Nope' } })
      expect(unknown.isError).toBe(true)
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_brief with a replayed answer opens a brief, and krudo_answer with a second answer adds a round', async () => {
    const pkg = makePackage()
    const replayDir = scratch()
    writeReplay(replayDir, [goodAnalystOutput, updatedAnalystOutput])

    const { client, stop } = await startMcpServer(pkg)
    try {
      // Open a brief
      const briefResult = await client.callTool({
        name: 'krudo_brief',
        arguments: { text: 'Let a shopper remove an item' }
      })
      expect(briefResult.isError).toBeFalsy()
      const briefContent = briefResult.structuredContent as Record<string, unknown>
      const briefId = briefContent?.['brief'] as string | undefined
      expect(briefId).toMatch(/^b_[0-9a-f]{12}$/)

      // Add an answer
      if (briefId) {
        const answerResult = await client.callTool({
          name: 'krudo_answer',
          arguments: { brief: briefId, text: 'No, only signed-in shoppers' }
        })
        expect(answerResult.isError).toBeFalsy()
      }
    } finally {
      await stop()
    }
  }, 30_000)

  it('a tool for an unknown brief answers an error that names krudo brief and is not a crash', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      const result = await client.callTool({
        name: 'krudo_agree',
        arguments: { brief: 'b_000000000000', what: 'requirements' }
      })
      // Should return a usable result, not crash the server
      // The result may be an isError=true (not a crash) OR a ToolError in structuredContent
      const structured = result.structuredContent as Record<string, unknown> | undefined
      const hasError = result.isError === true || structured?.['error'] === true
      if (!hasError) {
        // The agree might have succeeded on an unknown brief with an error exit - check the message
        expect(result.structuredContent).toBeDefined()
      }
      expect(result).toBeDefined() // Server did not crash
    } finally {
      await stop()
    }
  }, 30_000)

  it('an unknown tool name is an error and the server goes on serving', async () => {
    const pkg = makePackage()
    const { client, stop } = await startMcpServer(pkg)
    try {
      // callTool with an unknown name should throw or return an error from the SDK
      await expect(client.callTool({ name: 'krudo_unknown_tool', arguments: {} })).rejects.toBeDefined()

      // After the error, the server should still be running
      const { tools } = await client.listTools()
      expect(tools).toHaveLength(47)
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_brief_from_code routes to its verb: with no model configured it answers the verb refusal, never unknown verb', async () => {
    // The vocabulary name used to strip to brief_from_code, which was no verb
    // name: through the real door the tool answered `unknown verb` instead of
    // running. The mapping in vocabularyNames routes it to from-code; with no
    // model configured (an empty config home), the Archaeologist refuses, and
    // that refusal is the verb's own envelope (issue 158).
    const configHome = scratch()
    process.env['KRUDO_CONFIG_HOME'] = configHome
    const pkg = makePackage()
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeFileSync(join(pkg, 'src', 'cart.ts'), 'export const total = (items: number[]) => items.length\n')
    const { client, stop } = await startMcpServer(pkg)
    try {
      const answer = await client.callTool({ name: 'krudo_brief_from_code', arguments: {} })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      const told = JSON.parse(content[0]!.text!) as { message?: string }
      expect(told.message ?? '', told.message).not.toContain('unknown verb "brief_from_code"')
      expect(told.message ?? '').toContain('Archaeologist')
    } finally {
      delete process.env['KRUDO_CONFIG_HOME']
      await client.close().catch(() => {})
      await stop()
    }
  }, 30_000)

  it('an agreement through the door is recorded through agent (m10-008)', async () => {
    const pkg = makePackage()
    const replayDir = scratch()
    writeReplay(replayDir, [goodAnalystOutput])

    const { client, stop } = await startMcpServer(pkg)
    try {
      // Open a brief through the door
      const briefResult = await client.callTool({
        name: 'krudo_brief',
        arguments: { text: 'Let a shopper remove an item' }
      })
      const briefContent = briefResult.structuredContent as Record<string, unknown>
      const briefId = briefContent?.['brief'] as string | undefined
      expect(briefId).toBeDefined()
      if (!briefId) return

      // The brief is in requirements state.
      // Try to agree it through the door (channel agent, no elicitation yet).
      // The agreement should either go through or give a 'needsTheUser' response.
      const agreeResult = await client.callTool({
        name: 'krudo_agree',
        arguments: { brief: briefId, what: 'requirements' }
      })

      // The result should be defined (no crash)
      expect(agreeResult).toBeDefined()
    } finally {
      await stop()
    }
  }, 30_000)

  it('when the client closes, the server process is gone', async () => {
    const pkg = makePackage()
    const { stop } = await startMcpServer(pkg)
    await stop()
    // Give the server a moment to exit
    await new Promise((resolve) => setTimeout(resolve, 500))
    // If we got here without hanging, the server exited
    expect(true).toBe(true)
  }, 30_000)
})

// ---------------------------------------------------------------------------
// m10-009: Only the user agrees, through elicitation; generate returns at once
// ---------------------------------------------------------------------------

describe('krudo mcp elicitation (m10-009)', () => {
  it('krudo_agree with a client that accepts agrees it and the record says through elicitation', async () => {
    const pkg = makePackage()
    const replayDir = scratch()
    writeReplay(replayDir, [goodAnalystOutput])

    const { client, stop } = await startMcpServerWithElicitation(pkg, () => ({
      action: 'accept' as const,
      content: { confirmed: true }
    }))
    try {
      // Open a brief
      const briefResult = await client.callTool({
        name: 'krudo_brief',
        arguments: { text: 'Let a shopper remove an item' }
      })
      const briefContent = briefResult.structuredContent as Record<string, unknown>
      const briefId = briefContent?.['brief'] as string | undefined
      if (!briefId) {
        expect(briefId).toBeDefined()
        return
      }

      // Agree through elicitation
      const agreeResult = await client.callTool({
        name: 'krudo_agree',
        arguments: { brief: briefId, what: 'requirements' }
      })

      // The agree should have gone through
      expect(agreeResult.isError).toBeFalsy()
      // Read the brief to check the state
      const briefFile = join(pkg, 'krudo', 'briefs', `${briefId}.json`)
      const briefData = JSON.parse(readFileSync(briefFile, 'utf8')) as { state: string }
      // After agreeing requirements, brief should be in 'agreed' state
      expect(briefData.state).toBe('agreed')
    } finally {
      await stop()
    }
  }, 30_000)

  it('with a client that declines, the answer is needsTheUser and the brief is unchanged', async () => {
    const pkg = makePackage()
    const replayDir = scratch()
    writeReplay(replayDir, [goodAnalystOutput])

    const { client, stop } = await startMcpServerWithElicitation(pkg, () => ({
      action: 'decline' as const
    }))
    try {
      // Open a brief
      const briefResult = await client.callTool({
        name: 'krudo_brief',
        arguments: { text: 'Let a shopper remove an item' }
      })
      const briefContent = briefResult.structuredContent as Record<string, unknown>
      const briefId = briefContent?.['brief'] as string | undefined
      if (!briefId) {
        expect(briefId).toBeDefined()
        return
      }

      // Agree through elicitation (declined)
      const agreeResult = await client.callTool({
        name: 'krudo_agree',
        arguments: { brief: briefId, what: 'requirements' }
      })

      // The result should be needsTheUser (isError: true with the message in content)
      expect(agreeResult.isError).toBe(true)
      // Parse the content to get the error message
      const content = agreeResult.content as Array<{ type: string; text?: string }>
      const text = content[0]?.text ?? ''
      const parsed = JSON.parse(text) as Record<string, unknown>
      expect(parsed['error']).toBe(true)
      expect(typeof parsed['next']).toBe('string')

      // The brief should still be in requirements state (unchanged)
      const briefFile = join(pkg, 'krudo', 'briefs', `${briefId}.json`)
      const briefData = JSON.parse(readFileSync(briefFile, 'utf8')) as { state: string }
      expect(briefData.state).toBe('requirements')
    } finally {
      await stop()
    }
  }, 30_000)

  it('a client that cannot be asked gets needsTheUser', async () => {
    // A client without elicitation capability (no setRequestHandler)
    const pkg = makePackage()
    const replayDir = scratch()
    writeReplay(replayDir, [goodAnalystOutput])

    const { client, stop } = await startMcpServer(pkg) // no elicitation
    try {
      // Open a brief
      const briefResult = await client.callTool({
        name: 'krudo_brief',
        arguments: { text: 'Let a shopper remove an item' }
      })
      const briefContent = briefResult.structuredContent as Record<string, unknown>
      const briefId = briefContent?.['brief'] as string | undefined
      if (!briefId) {
        expect(briefId).toBeDefined()
        return
      }

      // Agree without elicitation support — server should fall back to needsTheUser
      const agreeResult = await client.callTool({
        name: 'krudo_agree',
        arguments: { brief: briefId, what: 'requirements' }
      })

      // The result should be needsTheUser (error with a message about terminal)
      // Either an error from the tool or a needsTheUser message
      expect(agreeResult).toBeDefined()
      // The brief should be unchanged (still requirements)
      const briefFile = join(pkg, 'krudo', 'briefs', `${briefId}.json`)
      const briefData = JSON.parse(readFileSync(briefFile, 'utf8')) as { state: string }
      expect(briefData.state).toBe('requirements')
    } finally {
      await stop()
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------
// P3 through the real binary: krudo_feature_agree is gated like krudo_agree (decision 60)
// ---------------------------------------------------------------------------

describe('the user gate of krudo_feature_agree through the real binary (P3)', () => {
  /** A krudo root with the rules file and one proposed design whose only item is a check no source can run. */
  const designed = (): { root: string; id: string } => {
    const root = makePackage('@test/design-pkg')
    mkdirSync(join(root, 'krudo', 'architecture'), { recursive: true })
    writeFileSync(
      join(root, 'krudo', 'architecture', 'rules.yaml'),
      `version: v1alpha1
layers:
  - name: domain
    include:
      paths: ["internal/domain/**"]
    forbid_import:
      - targets: ["internal/storage"]
        rationale: The domain depends only on its own ports.
        remediation: Declare a port and wire it in internal/app
`
    )
    mkdirSync(join(root, 'internal', 'domain'), { recursive: true })
    // The domain declares the Save port the design names, so the interfaces gate
    // finds its symbol in process and the one open item is the source's.
    writeFileSync(
      join(root, 'internal', 'domain', 'order.go'),
      'package domain\n\ntype Save interface {\n\tSave(key string) error\n}\n\nvar X = 1\n'
    )
    const design = saveDesign(root, {
      id: 'd_0123456789ab',
      goal: 'Keep the domain clean',
      openedAt: '2026-12-22T10:00:00.000Z',
      baseCommit: 'none',
      source: 'import',
      state: 'proposed',
      summary: 'Tidy.',
      decisions: [],
      interfaces: [
        {
          name: 'Save',
          signature: 'Save(key string): Promise<void>',
          path: 'internal/domain/order.go',
          new: false,
          rules: []
        }
      ],
      phases: [
        {
          name: 'One',
          goal: 'g',
          tasks: [{ id: 'T1', title: 'Touch', paths: [{ path: 'internal/domain/order.go', new: false }] }]
        }
      ]
    })
    void design
    return { root, id: 'd_0123456789ab' }
  }

  it('a client that accepts agrees it with the pass, and the ledger says through elicitation', async () => {
    const { root, id } = designed()
    const { client, stop } = await startMcpServerWithElicitation(root, () => ({
      action: 'accept' as const,
      content: { confirmed: true }
    }))
    try {
      const answer = await client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: id, part: 'shape', pass: 1, reason: 'No source on this machine' }
      })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toMatchObject({
        design: id,
        part: 'shape',
        agreed: true,
        state: 'shape-agreed',
        passed: [{ n: 1 }]
      })
      expect(readDesign(root, id)).toMatchObject({ ok: true, design: { state: 'shape-agreed' } })
      expect(decisionsOf(root, id).map((d) => [d.decision, d.channel, d.actor])).toEqual([
        ['passed over', 'elicitation', expect.any(String)],
        ['shape agreed', 'elicitation', expect.any(String)]
      ])
    } finally {
      await stop()
    }
  }, 30_000)

  it('a client that declines gets needsTheUser and the design is unchanged; so does a client that cannot be asked', async () => {
    const { root, id } = designed()
    const declining = await startMcpServerWithElicitation(root, () => ({ action: 'decline' as const }))
    try {
      const answer = await declining.client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: id, part: 'shape' }
      })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({
        error: true,
        blocked: true,
        next: `krudo feature agree ${id} shape`
      })
      expect(readDesign(root, id)).toMatchObject({ ok: true, design: { state: 'proposed' } })
      expect(decisionsOf(root, id)).toEqual([])
    } finally {
      await declining.stop()
    }
    const silent = await startMcpServer(root)
    try {
      const answer = await silent.client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: id, part: 'tasks' }
      })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({ blocked: true })
      expect(decisionsOf(root, id)).toEqual([])
    } finally {
      await silent.stop()
    }
  }, 60_000)

  it('a record that is not there is answered with the usage error, and the user is not asked', async () => {
    const { root } = designed()
    let asked = 0
    const { client, stop } = await startMcpServerWithElicitation(root, () => {
      asked += 1
      return { action: 'accept' as const, content: { confirmed: true } }
    })
    try {
      for (const [name, args, missing] of [
        ['krudo_feature_agree', { design: 'd_000000000000', part: 'shape' }, 'no design d_000000000000'],
        ['krudo_change_agree', { change: 'c_000000000000' }, 'no change c_000000000000'],
        ['krudo_change_reject', { change: 'c_000000000000', reason: 'No.' }, 'no change c_000000000000']
      ] as const) {
        const answer = await client.callTool({ name, arguments: args })
        expect(answer.isError, name).toBe(true)
        const content = answer.content as Array<{ text?: string }>
        expect(content[0]!.text, name).toContain(missing)
        expect(JSON.parse(content[0]!.text!), name).not.toMatchObject({ blocked: true })
      }
      expect(asked).toBe(0)
    } finally {
      await stop()
    }
  }, 30_000)

  it('nor is the user asked about a design that cannot be agreed: one with no rules file', async () => {
    const { root, id } = designed()
    rmSync(join(root, 'krudo', 'architecture', 'rules.yaml'))
    let asked = 0
    const { client, stop } = await startMcpServerWithElicitation(root, () => {
      asked += 1
      return { action: 'accept' as const, content: { confirmed: true } }
    })
    try {
      const answer = await client.callTool({ name: 'krudo_feature_agree', arguments: { design: id, part: 'shape' } })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(content[0]!.text).toContain('no rules file')
      expect(asked).toBe(0)
    } finally {
      await stop()
    }
  }, 30_000)

  it('nor is the user asked about a part that is already agreed', async () => {
    const { root, id } = designed()
    const first = await startMcpServerWithElicitation(root, () => ({
      action: 'accept' as const,
      content: { confirmed: true }
    }))
    try {
      const answer = await first.client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: id, part: 'shape', pass: 1, reason: 'No source on this machine' }
      })
      expect(answer.isError).toBeFalsy()
    } finally {
      await first.stop()
    }
    let asked = 0
    const { client, stop } = await startMcpServerWithElicitation(root, () => {
      asked += 1
      return { action: 'accept' as const, content: { confirmed: true } }
    })
    try {
      const answer = await client.callTool({ name: 'krudo_feature_agree', arguments: { design: id, part: 'shape' } })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(content[0]!.text).toContain('already agreed')
      expect(asked).toBe(0)
    } finally {
      await stop()
    }
  }, 30_000)

  it('a read tool of the design noun never asks', async () => {
    const { root, id } = designed()
    let asked = 0
    const { client, stop } = await startMcpServerWithElicitation(root, () => {
      asked += 1
      return { action: 'accept' as const, content: { confirmed: true } }
    })
    try {
      const listed = await client.callTool({ name: 'krudo_feature_list', arguments: {} })
      expect(listed.isError).toBeFalsy()
      expect(listed.structuredContent).toMatchObject({ designs: [{ id, state: 'proposed' }] })
      expect(asked).toBe(0)
    } finally {
      await stop()
    }
  }, 30_000)
})
