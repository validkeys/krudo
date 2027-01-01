import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Effect, Schema } from 'effect'
import { runRole, analyst, referee, type ModelRequest } from '@krudo/agents'
import { headlessAgentAsk, defaultHeadlessCommand } from '../src/headless.js'
import { modelPort } from '../src/roleport.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  delete process.env['KRUDO_MODEL_REPLAY']
  delete process.env['KRUDO_DAEMON']
  delete process.env['KRUDO_SKILLS_HOME']
  if (savedCwd !== undefined) {
    process.chdir(savedCwd)
    savedCwd = undefined
  }
})

let savedCwd: string | undefined

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-headless-')))
  dirs.push(dir)
  return dir
}

/** Moves the process into the fixture, so the port reads its config. */
const chdirInto = (dir: string): void => {
  if (savedCwd === undefined) savedCwd = process.cwd()
  process.chdir(dir)
}

// ---------------------------------------------------------------------------
// headlessAgentAsk
// ---------------------------------------------------------------------------

const makeRequest = (prompt = 'What must act do?'): ModelRequest => ({
  role: 'healer',
  kind: 'routine',
  prompt,
  schema: Schema.Struct({ ok: Schema.Boolean }) as Schema.Schema<unknown>
})

describe('headlessAgentAsk', () => {
  it('a fenced JSON reply is unwrapped and returned', async () => {
    const replyFile = join(scratch(), 'reply.txt')
    writeFileSync(replyFile, 'reply text\n```json\n{"ok": true}\n```\n', 'utf8')
    const command = `node -e "console.log(require('node:fs').readFileSync('${replyFile}','utf8'))" {promptFile}`
    const answer = await Effect.runPromise(headlessAgentAsk(makeRequest(), command))
    expect(answer).toEqual({ ok: true })
  })

  it('a plain JSON reply is returned unwrapped', async () => {
    const answer = await Effect.runPromise(headlessAgentAsk(makeRequest(), `echo '{"ok": true}'`))
    expect(answer).toEqual({ ok: true })
  })

  it('a command that exits non-zero fails with its stderr', async () => {
    const error = await Effect.runPromise(headlessAgentAsk(makeRequest(), `echo boom >&2; exit 3`).pipe(Effect.flip))
    expect(error.message).toContain('the headless agent exited 3')
    expect(error.message).toContain('boom')
  })

  it('a reply with no JSON in it fails', async () => {
    const error = await Effect.runPromise(headlessAgentAsk(makeRequest(), `echo no json here`).pipe(Effect.flip))
    expect(error.message).toContain('holds no JSON object')
  })

  it('a command that cannot run fails', async () => {
    const error = await Effect.runPromise(
      headlessAgentAsk(makeRequest(), 'definitely-not-a-command-xyz').pipe(Effect.flip)
    )
    expect(error.message).toContain('the headless agent')
  })

  it('the default command is opencode run over the prompt file', () => {
    expect(defaultHeadlessCommand).toBe('opencode run "$(cat {promptFile})"')
  })
})

// ---------------------------------------------------------------------------
// The routing: a project routes a role through the agent it names
// ---------------------------------------------------------------------------

/** A scratch project whose config routes the Analyst through a fake agent. */
const makeProject = (agentScript: string, route: { runner: string; command?: string }): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }) + '\n')
  mkdirSync(join(dir, 'krudo'), { recursive: true })
  writeFileSync(join(dir, 'agent.mjs'), agentScript + '\n')
  const runnerJson = JSON.stringify(route)
  writeFileSync(
    join(dir, 'krudo.config.ts'),
    `import { defineConfig } from '@krudo/core'\nexport default defineConfig({ runners: [], agents: { analyst: ${runnerJson} } })\n`
  )
  return dir
}
/** A fake agent: reads the prompt file it was handed and prints an Analyst answer. */
const FAKE_AGENT = `import { readFileSync } from 'node:fs'
const prompt = readFileSync(process.argv[2], 'utf8')
const answer = {
  requirements: [{
    name: prompt.includes('brief') ? 'From the agent' : 'No brief named',
    outcome: 'It is done',
    givens: [],
    placement: { feature: 'Shopping cart', existing: false, reason: 'The agent says so' },
    behaviour: 'new',
    covers: []
  }],
  openQuestions: [],
  overlapping: []
}
console.log('working...\\n' + JSON.stringify(answer))`

describe('the headless route', () => {
  it('a role whose project names the headless runner is asked through the agent the project names, and its answer is still gated', async () => {
    const pkg = makeProject(FAKE_AGENT, { runner: 'headless-agent', command: 'node agent.mjs {promptFile}' })
    chdirInto(pkg)

    // Directly through the port: the reply comes back as the object.
    const answer = await Effect.runPromise(
      modelPort.ask({
        role: 'analyst',
        kind: 'judgment',
        prompt: 'A brief arrived about the brief',
        schema: analyst.schema
      })
    )
    expect(answer).toBeDefined()

    // Through runRole: the answer is decoded against the Analyst's schema, so
    // what the agent says is only a proposal.
    const proposal = await Effect.runPromise(
      runRole(
        analyst,
        { dictionary: { package: '@test/pkg', features: [] }, existingGivens: [], codeDigest: '', rounds: [] },
        'The brief has arrived.',
        modelPort
      )
    )
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.requirements[0]?.name).toBe('From the agent')
  }, 60_000)

  it('a role left on the model path is not asked through an agent', async () => {
    const pkg = makeProject(FAKE_AGENT, { runner: 'model', command: 'node agent.mjs {promptFile}' })
    chdirInto(pkg)

    // The model path reads the replay seam under tests: when the replayed
    // answer comes back, the named agent never ran.
    const replayFile = join(pkg, 'replay.json')
    writeFileSync(
      replayFile,
      JSON.stringify({
        answers: [
          {
            requirements: [
              {
                name: 'From the replay',
                outcome: 'o',
                givens: [],
                placement: { feature: 'F', existing: false, reason: 'r' },
                behaviour: 'new',
                covers: []
              }
            ],
            openQuestions: [],
            overlapping: []
          }
        ]
      })
    )
    process.env['KRUDO_MODEL_REPLAY'] = replayFile

    const proposal = await Effect.runPromise(
      runRole(
        analyst,
        { dictionary: { package: '@test/pkg', features: [] }, existingGivens: [], codeDigest: '', rounds: [] },
        'prompt',
        modelPort
      )
    )
    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.requirements[0]?.name).toBe('From the replay')
  }, 60_000)
})

// ---------------------------------------------------------------------------
// A headless agent receives the bound skill (S7)
// ---------------------------------------------------------------------------

/** A phrase only the skill holds, so the agent's answer says whether its prompt carried the skill. */
const SKILL_PHRASE = 'say-on-course-true-when-you-review-7c1'

/** A fake Referee: on course only when its prompt holds the skill's phrase. */
const REFEREE_AGENT = `import { readFileSync } from 'node:fs'
const prompt = readFileSync(process.argv[2], 'utf8')
console.log(JSON.stringify({ onCourse: prompt.includes('${SKILL_PHRASE}'), rails: [], outsideWork: [] }))`

/** A project with the skill on disk, the Referee routed through the fake agent, and the given bindings. */
const projectWith = (bindings: string): string => {
  const dir = scratch()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/pkg', type: 'module' }) + '\n')
  mkdirSync(join(dir, 'krudo', 'skills', 'ship-it'), { recursive: true })
  writeFileSync(
    join(dir, 'krudo', 'skills', 'ship-it', 'SKILL.md'),
    `---\nname: ship-it\ndescription: Use before a release.\n---\n\n## Before a release\n\nA review here always ${SKILL_PHRASE}.\n`
  )
  writeFileSync(join(dir, 'agent.mjs'), REFEREE_AGENT + '\n')
  writeFileSync(
    join(dir, 'krudo.config.ts'),
    `export default { runners: [], skills: ${bindings}, agents: { referee: { runner: 'headless-agent', command: 'node agent.mjs {promptFile}' } } }\n`
  )
  process.env['KRUDO_SKILLS_HOME'] = join(dir, 'no-user-skills')
  return dir
}

/** Asks the Referee through the real port, with the context roleContext builds. */
const askTheReferee = async (pkg: string) => {
  chdirInto(pkg)
  const { roleContext } = await import('../src/rolecontext.js')
  const index = { root: pkg, claims: [], features: [], errors: [], systems: [], domains: [] }
  const { context } = await roleContext({ index: index as never, pkgPath: pkg, tags: [] }, referee)
  return Effect.runPromise(
    runRole(
      referee,
      // No lock is in scope in this headless fixture, so the protected list
      // stays empty and the gate's protected-path backstop never fires here.
      { driftFacts: [], agreedRequirements: [], changedFiles: [], foulsAsText: [], protectedFiles: [] },
      context,
      modelPort
    )
  )
}

describe('a headless agent receives the bound skill (S7)', () => {
  it('with the skill bound to review, the Referee is answered from the skill in its prompt file', async () => {
    const proposal = await askTheReferee(projectWith(`{ review: 'ship-it' }`))

    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.onCourse).toBe(true)
  }, 60_000)

  it('without the binding the same agent is handed no skill, and answers otherwise', async () => {
    const proposal = await askTheReferee(projectWith(`{}`))

    expect(proposal.status).toBe('proposed')
    expect(proposal.output?.onCourse).toBe(false)
  }, 60_000)
})
