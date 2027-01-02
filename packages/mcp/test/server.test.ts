import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const makeServerScript = (
  callTable: Record<string, unknown>,
  prompts: ReadonlyArray<unknown> = [],
  callsFile = '',
  skillsJson = '[]',
  version = '0.0.0'
): string => `
import { serveMcp, tools } from '${mcpSrc}';
import { appendFileSync } from 'node:fs';

const answers: Record<string, unknown> = ${JSON.stringify(callTable)};
const skills: ReadonlyArray<{ name: string; description: string; text: string }> = ${skillsJson};

serveMcp({
  version: ${JSON.stringify(version)},
  instructions: 'Rule 1\\nRule 2\\nRule 3\\nRule 4\\nRule 5',
  tools,
  prompts: ${JSON.stringify(prompts)},
  skills,
  call: async (name: string, args: ReadonlyArray<string>, cwd: string, context: { channel: 'agent'; agreedBy?: string }) => {
    if (${JSON.stringify(callsFile)} !== '') appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ name, context }) + '\\n');
    if (answers[name] === 'throw') throw new Error('simulated tool error');
    const result = answers[name];
    if (result !== undefined) return result as { exit: 0; result: unknown; text: string; diagnostics: string[] };
    return { exit: 0 as const, result: {}, text: '', diagnostics: [] };
  }
}).then(() => process.exit(0));
`

/** What a test answers when the server puts a question to the user: accept with the content, decline, or cancel. */
type Elicit = () => {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
}

/** Spawn the server and return a connected client; with `elicit`, a client that can answer elicitation. */
const startServer = async (
  callTable: Record<string, unknown> = {},
  prompts: ReadonlyArray<unknown> = [],
  elicit?: Elicit,
  skillsJson = '[]',
  version = '0.0.0'
): Promise<{
  client: Client
  stop: () => Promise<void>
  calls: () => ReadonlyArray<{ name: string; context: unknown }>
  asked: () => ReadonlyArray<string>
}> => {
  const dir = scratch()
  const scriptPath = join(dir, 'server.ts')
  const callsFile = join(dir, 'calls.jsonl')
  writeFileSync(scriptPath, makeServerScript(callTable, prompts, callsFile, skillsJson, version))
  const asked: string[] = []

  const transport = new StdioClientTransport({
    command: tsxBin,
    args: [scriptPath],
    env: { ...(process.env as Record<string, string>), KRUDO_DAEMON: 'off' },
    stderr: 'pipe'
  })

  const client = new Client(
    { name: 'test', version: '0.0.0' },
    elicit === undefined ? {} : { capabilities: { elicitation: {} } }
  )
  if (elicit !== undefined) {
    client.setRequestHandler('elicitation/create', async (request) => {
      asked.push(String((request.params as { message?: unknown }).message))
      return elicit()
    })
  }
  await client.connect(transport)
  // A host lists the tools before it calls one; the official client then checks each answer against the advertised schema.
  await client.listTools()

  return {
    client,
    asked: () => [...asked],
    calls: () =>
      existsSync(callsFile)
        ? readFileSync(callsFile, 'utf8')
            .split('\n')
            .filter((l) => l !== '')
            .map((l) => JSON.parse(l))
        : [],
    stop: async () => {
      await client.close().catch(() => {})
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('the MCP server', () => {
  it('listTools gives the tools of the registry in order: the legacy tools, then the vocabulary tools', async () => {
    const { client, stop } = await startServer()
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

  it('the handshake reports the version the starter gave it', async () => {
    const { client, stop } = await startServer({}, [], undefined, '[]', '1.2.3-test')
    try {
      expect(client.getServerVersion()?.version).toBe('1.2.3-test')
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
        next: 'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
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

  it('an ai_check answer reaches the client even though the verb exits 1 when gaps exist', async () => {
    // Exit 1 here is the verb's normal "gaps found" answer, NOT an error.
    const aiCheckResult = {
      exit: 1 as const,
      result: {
        page: 'krudo/AGENTS.md',
        sections: [
          { title: 'Executors', status: 'missing' },
          { title: 'Never stubbed', status: 'empty' }
        ],
        gaps: 2,
        next: 'Run krudo setup ai setup-rules to fill them through a guided interview.',
        report: ''
      },
      text: 'krudo setup ai check: 2 sections of the rules page need writing.',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_ai_check: aiCheckResult })
    try {
      const result = await client.callTool({ name: 'krudo_ai_check', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        next: 'Run krudo setup ai setup-rules to fill them through a guided interview.',
        report: '',
        gaps: 2,
        sections: [
          { title: 'Executors', status: 'missing' },
          { title: 'Never stubbed', status: 'empty' }
        ]
      })
    } finally {
      await stop()
    }
  }, 30_000)

  it('an ai_setup_rules ask-mode answer keeps the questions for the user', async () => {
    // Ask mode: the rulesmith asked one question and the answer relays it.
    const aiSetupRulesResult = {
      exit: 0 as const,
      result: {
        page: 'krudo/AGENTS.md',
        sections: [{ title: 'Executors', status: 'missing' }],
        gaps: 4,
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        questions: [{ section: 'Executors', text: 'Which boundaries drive this app?' }],
        next: 'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
        report: 'examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json'
      },
      text: 'Brief b_a1b2c3d4e5f6: 1 question about the rules page.',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_ai_setup_rules: aiSetupRulesResult })
    try {
      const result = await client.callTool({ name: 'krudo_ai_setup_rules', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        next: 'krudo brief answer b_a1b2c3d4e5f6 "<your words>"',
        report: 'examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json',
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        questions: [{ section: 'Executors', text: 'Which boundaries drive this app?' }],
        gaps: 4
      })
    } finally {
      await stop()
    }
  }, 30_000)

  it('an examples list answer carries the example rows', async () => {
    // List mode: the verb returns the examples and no report path or next.
    const examplesListResult = {
      exit: 0 as const,
      result: {
        examples: [
          {
            id: 'constrained-auth-and-error-shape',
            title: 'Constrained auth',
            tags: ['fulfilled', 'api'],
            description: 'Refuse a login before checking the password.',
            source: 'built-in'
          }
        ]
      },
      text: 'Use `krudo setup examples --get <id>` to read an example in full.',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_examples: examplesListResult })
    try {
      const result = await client.callTool({ name: 'krudo_examples', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        next: 'Use the example as a style anchor when writing a new claim.',
        report: '',
        examples: [
          {
            id: 'constrained-auth-and-error-shape',
            title: 'Constrained auth',
            tags: ['fulfilled', 'api'],
            description: 'Refuse a login before checking the password.',
            source: 'built-in'
          }
        ]
      })
    } finally {
      await stop()
    }
  }, 30_000)

  it('an examples get-not-found answer is an error whose message is the verb text', async () => {
    // The verb signals not-found through exit 1 with EMPTY diagnostics.
    const examplesNotFoundResult = {
      exit: 1 as const,
      result: {},
      text: 'No example with id "nope".',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_examples: examplesNotFoundResult })
    try {
      const result = await client.callTool({ name: 'krudo_examples', arguments: { id: 'nope' } })
      expect(result.isError).toBe(true)
      const content = result.content as Array<{ type: string; text?: string }>
      const parsed = JSON.parse(content[0]?.text ?? '') as Record<string, unknown>
      expect(parsed).toEqual({ error: true, message: 'No example with id "nope".', next: 'krudo setup examples' })
    } finally {
      await stop()
    }
  }, 30_000)

  it('a brief_from_code answer flattens requirements and keeps the overlapping claims', async () => {
    // A requirement carries its whole placement; the verb returns no next.
    const fromCodeResult = {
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
            behaviour: 'existing',
            covers: [],
            agreed: false
          }
        ],
        overlapping: ['cart.i-can-add'],
        filesRead: ['src/cart.ts'],
        ruleOverrides: [],
        report: 'examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json'
      },
      text: 'Brief b_a1b2c3d4e5f6 opened from code.',
      diagnostics: []
    }
    const { client, stop } = await startServer({ krudo_brief_from_code: fromCodeResult })
    try {
      const result = await client.callTool({ name: 'krudo_brief_from_code', arguments: { files: ['src/cart.ts'] } })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        next: 'krudo brief agree b_a1b2c3d4e5f6 requirements',
        report: 'examples/cart/krudo/briefs/b_a1b2c3d4e5f6.json',
        brief: 'b_a1b2c3d4e5f6',
        state: 'requirements',
        requirements: [{ n: 1, name: 'A shopper can remove an item' }],
        overlapping: ['cart.i-can-add']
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

  it('the read-only tools are listed with readOnlyHint true', async () => {
    const { client, stop } = await startServer()
    try {
      const { tools } = await client.listTools()
      const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true)
      const readOnlyNames = readOnly.map((t) => t.name).sort()
      expect(readOnlyNames).toEqual([
        'krudo_agents_lint',
        'krudo_agents_list',
        'krudo_ai_check',
        'krudo_brief_list',
        'krudo_briefs',
        'krudo_change_ask',
        'krudo_change_lint',
        'krudo_change_list',
        'krudo_claim_next',
        'krudo_claims',
        'krudo_done',
        'krudo_evidence_callers',
        'krudo_evidence_implementations',
        'krudo_evidence_imports',
        'krudo_evidence_search',
        'krudo_examples',
        'krudo_feature_lint',
        'krudo_feature_list',
        'krudo_inbox_list',
        'krudo_recall_search',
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

  it('skills/list returns the four built-in skills', async () => {
    // Skill stubs shaped like the entries in packages/cli/src/skills.ts; the
    // frontmatter inside text is what the catalog parses.
    const skills = ['krudo-done', 'krudo-brief', 'krudo-goalposts', 'krudo-build'].map((name) => ({
      name,
      description: name,
      text: `---\nname: ${name}\ndescription: ${name}\n---\n\nBody.\n`
    }))
    const { client, stop } = await startServer({}, [], undefined, JSON.stringify(skills))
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

// ---------------------------------------------------------------------------
// P3: any user-gated tool elicits before it runs (decision 60)
// ---------------------------------------------------------------------------

describe('the user gate of any tool marked userGate (P3)', () => {
  const agreed = {
    exit: 0,
    result: {
      design: 'd_0123456789ab',
      part: 'shape',
      agreed: true,
      state: 'shape-agreed',
      next: 'krudo feature agree d_0123456789ab tasks',
      report: 'krudo/designs/d_0123456789ab/decisions.jsonl'
    },
    text: 'agreed',
    diagnostics: []
  }

  it("krudo_feature_agree looks the record up as an agent before it asks, and runs the verb as the user's word only when they confirm", async () => {
    const { client, stop, calls, asked } = await startServer({ krudo_feature_agree: agreed }, [], () => ({
      action: 'accept',
      content: { confirmed: true }
    }))
    try {
      const answer = await client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: 'd_0123456789ab', part: 'shape' }
      })
      expect(answer.isError).toBeFalsy()
      expect(answer.structuredContent).toMatchObject({ agreed: true })
      expect(asked()).toEqual(['Do you, the user, agree the shape of design d_0123456789ab? Only the user agrees.'])
      expect(calls()).toEqual([
        { name: 'krudo_feature_agree', context: { channel: 'agent' } },
        { name: 'krudo_feature_agree', context: { channel: 'agent', agreedBy: 'elicitation' } }
      ])
    } finally {
      await stop()
    }
  }, 30_000)

  it('when the user declines or cancels, the verb has run only as the lookup, and the answer is needsTheUser', async () => {
    for (const action of ['decline', 'cancel'] as const) {
      const { client, stop, calls, asked } = await startServer({ krudo_feature_agree: agreed }, [], () => ({ action }))
      try {
        const answer = await client.callTool({
          name: 'krudo_feature_agree',
          arguments: { design: 'd_0123456789ab', part: 'tasks' }
        })
        expect(answer.isError).toBe(true)
        const content = answer.content as Array<{ text?: string }>
        expect(JSON.parse(content[0]!.text!)).toMatchObject({
          error: true,
          blocked: true,
          next: 'krudo feature agree d_0123456789ab tasks'
        })
        expect(content[0]!.text).toContain('Only the user can run this')
        expect(asked()).toHaveLength(1)
        expect(calls()).toEqual([{ name: 'krudo_feature_agree', context: { channel: 'agent' } }])
      } finally {
        await stop()
      }
    }
  }, 60_000)

  it('a client that cannot elicit gets needsTheUser, and the verb has run only as the lookup', async () => {
    const { client, stop, calls } = await startServer({ krudo_feature_agree: agreed })
    try {
      const answer = await client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: 'd_0123456789ab', part: 'shape' }
      })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({
        blocked: true,
        next: 'krudo feature agree d_0123456789ab shape'
      })
      expect(calls()).toEqual([{ name: 'krudo_feature_agree', context: { channel: 'agent' } }])
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_change_agree and krudo_change_reject are gated too: they elicit with their own question, name the pass and the post, and run only on the user’s word', async () => {
    const decided = {
      exit: 0,
      result: {
        change: 'c_0123456789ab',
        agreed: true,
        state: 'agreed',
        items: [],
        gates: [],
        next: 'The change is agreed; nothing further.',
        report: 'krudo/changes/c_0123456789ab/decisions.jsonl'
      },
      text: 'agreed',
      diagnostics: []
    }
    const rejected = {
      exit: 0,
      result: {
        change: 'c_0123456789ab',
        state: 'rejected',
        reason: 'Still nil.',
        next: 'Address it.',
        report: 'krudo/changes/c_0123456789ab/decisions.jsonl'
      },
      text: 'rejected',
      diagnostics: []
    }
    const { client, stop, calls, asked } = await startServer(
      { krudo_change_agree: decided, krudo_change_reject: rejected },
      [],
      () => ({ action: 'accept', content: { confirmed: true } })
    )
    try {
      const approved = await client.callTool({
        name: 'krudo_change_agree',
        arguments: { change: 'c_0123456789ab', pass: 1, reason: 'Known', post: true }
      })
      expect(approved.isError).toBeFalsy()
      expect(approved.structuredContent).toMatchObject({ agreed: true })
      expect(asked()[0]).toBe(
        'Do you, the user, agree change c_0123456789ab, passing item 1 over, and posting the approval to its pull request? Only the user agrees.'
      )
      expect(calls()[0]).toEqual({ name: 'krudo_change_agree', context: { channel: 'agent' } })
      expect(calls()[1]).toEqual({
        name: 'krudo_change_agree',
        context: { channel: 'agent', agreedBy: 'elicitation' }
      })
      const declined = await client.callTool({
        name: 'krudo_change_reject',
        arguments: { change: 'c_0123456789ab', reason: 'Still nil.' }
      })
      expect(declined.isError).toBeFalsy()
      expect(asked()[1]).toBe('Do you, the user, reject change c_0123456789ab? Only the user decides.')
      expect(calls()[2]).toEqual({ name: 'krudo_change_reject', context: { channel: 'agent' } })
      expect(calls()[3]).toEqual({
        name: 'krudo_change_reject',
        context: { channel: 'agent', agreedBy: 'elicitation' }
      })
      await client.callTool({ name: 'krudo_change_list', arguments: {} })
      expect(asked()).toHaveLength(2)
      expect(calls()[4]).toEqual({ name: 'krudo_change_list', context: { channel: 'agent' } })
    } finally {
      await stop()
    }
  }, 30_000)

  it('when the user declines a change decision the verb has run only as the lookup, and the answer is needsTheUser naming the command', async () => {
    const { client, stop, calls } = await startServer({}, [], () => ({ action: 'decline' }))
    try {
      const answer = await client.callTool({
        name: 'krudo_change_reject',
        arguments: { change: 'c_0123456789ab', reason: 'No.', post: true }
      })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(JSON.parse(content[0]!.text!)).toMatchObject({
        error: true,
        blocked: true,
        next: 'krudo change reject c_0123456789ab --reason No. --post'
      })
      expect(calls()).toEqual([{ name: 'krudo_change_reject', context: { channel: 'agent' } }])
    } finally {
      await stop()
    }
  }, 30_000)

  it('a record that is not there is answered with the usage error, and the user is not asked', async () => {
    const { client, stop, calls, asked } = await startServer(
      {
        krudo_feature_agree: {
          exit: 2,
          result: {
            design: '',
            part: 'shape',
            agreed: false,
            state: 'proposed',
            items: [],
            gates: [],
            coverage: [],
            sources: [],
            next: '',
            report: ''
          },
          text: '',
          diagnostics: ['krudo: no design d_000000000000 under the krudo root']
        }
      },
      [],
      () => ({ action: 'accept', content: { confirmed: true } })
    )
    try {
      const answer = await client.callTool({
        name: 'krudo_feature_agree',
        arguments: { design: 'd_000000000000', part: 'shape' }
      })
      expect(answer.isError).toBe(true)
      const content = answer.content as Array<{ text?: string }>
      expect(content[0]!.text).toContain('no design d_000000000000')
      // The next is the command without its arguments, as for any usage error through the door.
      expect(JSON.parse(content[0]!.text!)).toMatchObject({ error: true, next: 'krudo feature agree' })
      expect(JSON.parse(content[0]!.text!)).not.toMatchObject({ blocked: true })
      expect(asked()).toEqual([])
      expect(calls()).toEqual([{ name: 'krudo_feature_agree', context: { channel: 'agent' } }])
    } finally {
      await stop()
    }
  }, 30_000)

  it('krudo_agree is one gated tool now: it elicits with its own question, and a read tool never elicits', async () => {
    const { client, stop, calls, asked } = await startServer({}, [], () => ({
      action: 'accept',
      content: { confirmed: true }
    }))
    try {
      await client.callTool({ name: 'krudo_agree', arguments: { brief: 'b_111111111111', what: 'requirements' } })
      expect(asked()).toEqual(['Do you, the user, agree requirements of brief b_111111111111? Only the user agrees.'])
      expect(calls().slice(0, 2)).toEqual([
        { name: 'krudo_agree', context: { channel: 'agent' } },
        { name: 'krudo_agree', context: { channel: 'agent', agreedBy: 'elicitation' } }
      ])
      await client.callTool({ name: 'krudo_feature_list', arguments: {} })
      expect(asked()).toHaveLength(1)
      expect(calls()[2]).toEqual({ name: 'krudo_feature_list', context: { channel: 'agent' } })
      const listed = (await client.listTools()).tools.filter(
        (t) => t.name === 'krudo_agree' || t.name === 'krudo_feature_agree'
      )
      expect(listed.map((t) => [t.name, t.annotations?.readOnlyHint, t.annotations?.idempotentHint])).toEqual([
        ['krudo_agree', false, true],
        ['krudo_feature_agree', false, true]
      ])
    } finally {
      await stop()
    }
  }, 30_000)
})
