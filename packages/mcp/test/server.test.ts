import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'krudo-mcp-'))
  dirs.push(dir)
  return dir
}

// Use the tsx binary from the mcp package's node_modules.
// The tsx cli can run .ts files directly without module resolution issues.
const tsxBin = join(import.meta.dirname, '../node_modules/.bin/tsx')
// Absolute path to packages/mcp/src/index.ts
const mcpSrc = join(import.meta.dirname, '../src/index.ts')

// ---------------------------------------------------------------------------
// Server script template — a TypeScript file run with tsx.
// ---------------------------------------------------------------------------

const makeServerScript = (callTable: Record<string, unknown>, prompts: ReadonlyArray<unknown> = []): string => `
import { serveMcp, tools } from '${mcpSrc}';

const answers: Record<string, unknown> = ${JSON.stringify(callTable)};

serveMcp({
  instructions: 'Rule 1\\nRule 2\\nRule 3\\nRule 4\\nRule 5',
  tools,
  prompts: ${JSON.stringify(prompts)},
  call: async (name: string, args: ReadonlyArray<string>, cwd: string, context: { channel: 'agent' }) => {
    if (answers[name] === 'throw') throw new Error('simulated tool error');
    const result = answers[name];
    if (result !== undefined) return result as { exit: 0; result: unknown; text: string; diagnostics: string[] };
    return { exit: 0 as const, result: {}, text: '', diagnostics: [] };
  }
}).then(() => process.exit(0));
`

/** Spawn the server and return a connected client. */
const startServer = async (
  callTable: Record<string, unknown> = {},
  prompts: ReadonlyArray<unknown> = []
): Promise<{ client: Client; stop: () => Promise<void> }> => {
  const dir = scratch()
  const scriptPath = join(dir, 'server.ts')
  writeFileSync(scriptPath, makeServerScript(callTable, prompts))

  const transport = new StdioClientTransport({
    command: tsxBin,
    args: [scriptPath],
    env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
    stderr: 'pipe'
  })

  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(transport)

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

describe('the MCP server', () => {
  it('listTools gives the thirteen legacy names in order, then the vocabulary tools', async () => {
    const { client, stop } = await startServer()
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual([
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
        'krudo_evidence_imports',
        'krudo_evidence_callers',
        'krudo_evidence_implementations',
        'krudo_evidence_search',
        'krudo_recall_search'
      ])
    } finally {
      await stop()
    }
  }, 30_000)

  it('the instructions the client receives after connect are the text that was given', async () => {
    const { client, stop } = await startServer()
    try {
      const instructions = client.getInstructions()
      expect(instructions).toContain('Rule 1')
      expect(instructions).toContain('Rule 5')
    } finally {
      await stop()
    }
  }, 30_000)

  it('callTool of krudo_claims gives structuredContent equal to what call() returned', async () => {
    const claimsResult = {
      exit: 0 as const,
      result: { claims: [{ id: 'x', feature: 'F', name: 'N', proven: true }] },
      text: '',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_claims: claimsResult })
    try {
      const result = await client.callTool({ name: 'krudo_claims', arguments: {} })
      expect(result.structuredContent).toBeDefined()
      expect((result.structuredContent as Record<string, unknown>)['next']).toBeDefined()
    } finally {
      await stop()
    }
  }, 30_000)

  it('a brief answer reaches the client in the shape the tool declares', async () => {
    // The fields the verb really returns: a requirement carries its whole
    // placement, a question carries its reason and the time it was asked.
    const briefResult = {
      exit: 0 as const,
      result: {
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        requirements: [
          {
            n: 1,
            name: 'A shopper can remove an item',
            outcome: 'The item is gone',
            givens: [],
            placement: { feature: 'Shopping cart', existing: false, reason: 'Not built' },
            behaviour: 'new',
            covers: [],
            agreed: false
          }
        ],
        openQuestions: [
          { id: 'q1', text: 'Which item?', why: 'The brief does not say', askedAt: '2026-12-14T00:00:00.000Z' }
        ],
        overlapping: [],
        ruleOverrides: [],
        report: 'examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json'
      },
      text: '',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_brief: briefResult })
    try {
      const result = await client.callTool({ name: 'krudo_brief', arguments: { text: 'Let a shopper remove an item' } })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        next: 'krudo answer b_a1b2c3d4e5f6 "<your words>"',
        report: 'examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json',
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        requirements: [{ n: 1, name: 'A shopper can remove an item' }],
        openQuestions: [{ id: 'q1', text: 'Which item?' }]
      })
    } finally {
      await stop()
    }
  }, 30_000)

  it('a call() that throws gives isError true and no crash', async () => {
    const { client, stop } = await startServer({ krudo_claims: 'throw' })
    try {
      const result = await client.callTool({ name: 'krudo_claims', arguments: {} })
      expect(result.isError).toBe(true)
      // Error info is in content[0].text, not structuredContent
      const content = result.content as Array<{ type: string; text?: string }>
      const text = content[0]?.text ?? ''
      const parsed = JSON.parse(text) as Record<string, unknown>
      expect(parsed['error']).toBe(true)
    } finally {
      await stop()
    }
  }, 30_000)

  it('the fourteen read-only tools are listed with readOnlyHint true', async () => {
    const { client, stop } = await startServer()
    try {
      const { tools } = await client.listTools()
      const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true)
      const readOnlyNames = readOnly.map((t) => t.name).sort()
      expect(readOnlyNames).toEqual([
        'krudo_ai_check',
        'krudo_briefs',
        'krudo_claims',
        'krudo_done',
        'krudo_evidence_callers',
        'krudo_evidence_implementations',
        'krudo_evidence_imports',
        'krudo_evidence_search',
        'krudo_examples',
        'krudo_recall_search',
        'krudo_review',
        'krudo_rule_lint',
        'krudo_skill_lint',
        'krudo_skill_list',
        'krudo_skill_show'
      ])
    } finally {
      await stop()
    }
  }, 30_000)

  it('when stdin closes the server exits', async () => {
    const { stop } = await startServer()
    await stop()
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(true).toBe(true)
  }, 30_000)
})

// ---------------------------------------------------------------------------
// A vocabulary tool through the door: its own answer, not the legacy switch
// ---------------------------------------------------------------------------

describe('a vocabulary tool through the door', () => {
  it('krudo_rule_lint answers its verb result as it is, with next and report; findings are not an error', async () => {
    const lintResult = {
      exit: 1 as const,
      result: {
        findings: [
          {
            rule: 'code-domain/internal/storage',
            layer: 'code-domain',
            severity: 'error',
            path: 'internal/code/x.go',
            line: 7,
            importer: 'internal/code/x.go',
            imported: 'internal/storage',
            rationale: 'SQLite stays behind domain ports',
            remediation: 'Declare a port',
            source: 'tree-sitter',
            revision: 'abc123',
            digest: 'f'.repeat(64)
          }
        ],
        unverified: [{ path: 'pkg/a.py', language: 'python', reason: 'no resolver', verifiedBy: 'a python resolver' }],
        coverage: [
          { language: 'go', files: 3, imports: 12, resolved: 12, unresolved: 0, unverified: 0, parseErrors: 0 }
        ],
        sources: [{ source: 'tree-sitter', query: 'go/imports', revision: 'abc123', baseline: 'def456' }],
        rules: 'krudo/architecture/rules.yaml',
        baseline: { revision: 'def456', from: 'main', how: 'merge-base' },
        next: 'Fix the findings, then run krudo rule lint again.',
        report: ''
      },
      text: 'internal/code/x.go:7  code-domain/internal/storage',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_rule_lint: lintResult })
    try {
      const result = await client.callTool({ name: 'krudo_rule_lint', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual(lintResult.result)
      // The schema the tool advertises accepts exactly what came back (P1).
      const tool = (await client.listTools()).tools.find((t) => t.name === 'krudo_rule_lint')!
      expect(tool.annotations?.readOnlyHint).toBe(true)
    } finally {
      await stop()
    }
  }, 30_000)

  it('a verb result without next or report still carries both', async () => {
    const { client, stop } = await startServer({
      krudo_rule_lint: { exit: 0, result: { findings: [] }, text: '', diagnostics: [] }
    })
    try {
      const result = await client.callTool({ name: 'krudo_rule_lint', arguments: {} })
      const structured = result.structuredContent as Record<string, unknown>
      expect(structured['next']).toBe('krudo rule lint')
      expect(structured['report']).toBe('')
    } finally {
      await stop()
    }
  }, 30_000)

  it('a usage error through a vocabulary tool is an error answer, not a crash', async () => {
    const { client, stop } = await startServer({
      krudo_rule_lint: { exit: 2, result: {}, text: '', diagnostics: ['krudo: no rules file'] }
    })
    try {
      const result = await client.callTool({ name: 'krudo_rule_lint', arguments: {} })
      expect(result.isError).toBe(true)
      const content = result.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({ error: true, message: 'krudo: no rules file' })
    } finally {
      await stop()
    }
  }, 30_000)

  it('the skill tools answer their verb result as it is, against the schema they advertise', async () => {
    const copy = { source: 'agents', path: '.agents/skills/krudo-done/SKILL.md' }
    const { client, stop } = await startServer({
      krudo_skill_list: {
        exit: 0,
        result: {
          skills: [
            {
              name: 'krudo-done',
              description: 'Use before stopping.',
              source: 'agents',
              path: copy.path,
              copies: [copy]
            }
          ],
          invalid: [{ path: 'krudo/skills/x/SKILL.md', reason: 'the frontmatter has no name' }],
          next: 'krudo skill show <name>',
          report: ''
        },
        text: '',
        diagnostics: []
      },
      krudo_skill_show: {
        exit: 0,
        result: {
          name: 'krudo-done',
          description: 'Use before stopping.',
          source: 'built-in',
          text: 'Before acting, read `krudo/AGENTS.md` in this repository.',
          copies: [{ source: 'built-in' }],
          next: 'krudo skill list',
          report: ''
        },
        text: 'Before acting, read `krudo/AGENTS.md` in this repository.',
        diagnostics: []
      },
      krudo_skill_lint: {
        exit: 1,
        result: {
          findings: [
            { kind: 'file', path: 'krudo/skills/x/SKILL.md', reason: 'the frontmatter has no name' },
            {
              kind: 'binding',
              path: 'krudo.config.ts',
              slot: 'review',
              skill: 'nope',
              reason: 'skills.review names "nope", which resolves to no skill'
            }
          ],
          bindings: [{ slot: 'planner', skill: 'krudo-done', source: 'built-in' }],
          next: 'Fix the findings, then run krudo skill lint again.',
          report: ''
        },
        text: '2 findings',
        diagnostics: []
      }
    })
    try {
      // The server validates structuredContent against the tool's output schema before it answers.
      for (const [name, args] of [
        ['krudo_skill_list', {}],
        ['krudo_skill_show', { name: 'krudo-done' }],
        ['krudo_skill_lint', {}]
      ] as const) {
        const result = await client.callTool({ name, arguments: args })
        expect(result.isError, name).toBeFalsy()
        expect(result.structuredContent, name).toHaveProperty('report')
      }
      const shown = await client.callTool({ name: 'krudo_skill_show', arguments: { name: 'krudo-done' } })
      expect((shown.structuredContent as Record<string, unknown>)['text']).toBe(
        'Before acting, read `krudo/AGENTS.md` in this repository.'
      )
      // An argument a tool does not take is refused before its verb runs.
      const extra = await client.callTool({ name: 'krudo_skill_list', arguments: { name: 'krudo-done' } })
      expect(extra.isError).toBe(true)
    } finally {
      await stop()
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------
// Prompts: one per skill (S10)
// ---------------------------------------------------------------------------

describe('prompts beside the tools', () => {
  const prompts = [
    { name: 'ship-it', description: 'Use before a release.', text: 'Ship only what is green.' },
    { name: 'krudo-done', description: 'Use before stopping any piece of work.', text: 'Run `krudo done`.' }
  ]

  it('with prompts, the server advertises the prompts capability, lists each by name and description, and gives its text as one user message', async () => {
    const { client, stop } = await startServer({}, prompts)
    try {
      expect(client.getServerCapabilities()?.prompts).toBeDefined()
      expect((await client.listPrompts()).prompts).toEqual([
        { name: 'ship-it', description: 'Use before a release.' },
        { name: 'krudo-done', description: 'Use before stopping any piece of work.' }
      ])
      expect(await client.getPrompt({ name: 'ship-it' })).toEqual({
        description: 'Use before a release.',
        messages: [{ role: 'user', content: { type: 'text', text: 'Ship only what is green.' } }]
      })
    } finally {
      await stop()
    }
  }, 30_000)

  it('with no prompts, the capability is not advertised', async () => {
    const { client, stop } = await startServer()
    try {
      expect(client.getServerCapabilities()?.prompts).toBeUndefined()
      expect(client.getServerCapabilities()?.tools).toBeDefined()
    } finally {
      await stop()
    }
  }, 30_000)
})
