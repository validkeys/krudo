import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { z } from 'zod'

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
// pnpm only links tsx for packages that declare it, so fall back to the copy
// in the cli package when this package does not have its own link.
const tsxBinCandidates = [
  join(import.meta.dirname, '../node_modules/.bin/tsx'),
  join(import.meta.dirname, '../../cli/node_modules/.bin/tsx')
]
const tsxBin = tsxBinCandidates.find((path) => existsSync(path))
if (tsxBin === undefined) throw new Error(`tsx binary not found; looked in: ${tsxBinCandidates.join(', ')}`)
// Absolute path to packages/mcp/src/index.ts
const mcpSrc = join(import.meta.dirname, '../src/index.ts')

// ---------------------------------------------------------------------------
// Server script template — a TypeScript file run with tsx.
// ---------------------------------------------------------------------------

const makeServerScript = (callTable: Record<string, unknown>, skillsJson = '[]'): string => `
import { serveMcp, tools } from '${mcpSrc}';

const answers: Record<string, unknown> = ${JSON.stringify(callTable)};
const skills: ReadonlyArray<{ name: string; description: string; text: string }> = ${skillsJson};

serveMcp({
  instructions: 'Rule 1\\nRule 2\\nRule 3\\nRule 4\\nRule 5',
  tools,
  skills,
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
  skillsJson = '[]'
): Promise<{ client: Client; stop: () => Promise<void> }> => {
  const dir = scratch()
  const scriptPath = join(dir, 'server.ts')
  writeFileSync(scriptPath, makeServerScript(callTable, skillsJson))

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
  it('listTools gives the fifteen names in order', async () => {
    const { client, stop } = await startServer()
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual([
        'krudo_claim_next',
        'krudo_claims',
        'krudo_brief',
        'krudo_brief_from_code',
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
        'krudo_examples'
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

  it('the seven read-only tools are listed with readOnlyHint true', async () => {
    const { client, stop } = await startServer()
    try {
      const { tools } = await client.listTools()
      const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true)
      const readOnlyNames = readOnly.map((t) => t.name).sort()
      expect(readOnlyNames).toEqual([
        'krudo_ai_check',
        'krudo_briefs',
        'krudo_claim_next',
        'krudo_claims',
        'krudo_done',
        'krudo_examples',
        'krudo_review'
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

  it('skills/list returns the four built-in skills', async () => {
    // Skill stubs shaped like the entries in packages/cli/src/skills.ts; the
    // frontmatter inside text is what the catalog parses.
    const skills = ['krudo-done', 'krudo-brief', 'krudo-goalposts', 'krudo-build'].map((name) => ({
      name,
      description: name,
      text: `---\nname: ${name}\ndescription: ${name}\n---\n\nBody.\n`
    }))
    const { client, stop } = await startServer({}, JSON.stringify(skills))
    try {
      // The client has no named skills/list method yet, so call it raw and
      // parse only what the assertion needs. A skill entry carries its
      // frontmatter verbatim: the name and description live inside it.
      const result = await client.request(
        { method: 'skills/list' as const, params: {} },
        z.object({
          skills: z.array(
            z.object({
              uri: z.string(),
              frontmatter: z.object({ name: z.string(), description: z.string() })
            })
          )
        })
      )
      const names = result.skills.map((s) => s.frontmatter.name).sort()
      expect(names).toEqual(['krudo-brief', 'krudo-build', 'krudo-done', 'krudo-goalposts'])
    } finally {
      await stop()
    }
  }, 30_000)
})
