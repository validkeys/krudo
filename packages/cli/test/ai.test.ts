import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Effect } from 'effect'
import { afterEach, describe, expect, it } from 'vitest'
import { assessRulesPage, answerRules, fillSections, makeAi, type RulesResult } from '../src/ai.js'
import { read as readBrief } from '../src/briefstore.js'
import type { ModelPort } from '@krudo/agents'

// ---------------------------------------------------------------------------
// Scratch krudo root helpers
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SKELETON = `# How the scratch package tests

This page is how the project tests. Every agent reads it before writing or judging a claim.

## Boundaries

Which executors exist, what each must prove, which claims may be proven at fewer.

## Real and stubbed

What is never stubbed. The few things that are, and how.

## Driving the app

Where the handles and factories are. How to sign in as a user. How to seed data. How to select elements.

## Environment

How to start everything, where it runs, and what to check when it is down.

## House rules

This project's additions to the krudo rules, each with a reason.

## Approval

Who may approve a requirement, a claim or an \`observe\`, and where it is recorded.
`

/** A scratch krudo root: a package.json, a krudo/AGENTS.md skeleton, nothing else. */
const scratch = (page: string | undefined): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-ai-')))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@test/scratch', private: true }))
  if (page !== undefined) {
    mkdirSync(join(dir, 'krudo'), { recursive: true })
    writeFileSync(join(dir, 'krudo', 'AGENTS.md'), page)
  }
  return dir
}

/** A scripted model port: answers in order. */
const scriptedPort = (answers: Array<unknown>): ModelPort => {
  let index = 0
  return {
    ask: () =>
      Effect.sync(() => {
        const answer = answers[index++]
        if (answer instanceof Error) throw answer
        return answer
      })
  }
}

// ---------------------------------------------------------------------------
// assessRulesPage — pure
// ---------------------------------------------------------------------------

describe('assessRulesPage', () => {
  it('a page that does not exist makes every section missing', () => {
    const assessed = assessRulesPage(undefined)
    expect(assessed).toHaveLength(6)
    expect(assessed.every((s) => s.status === 'missing')).toBe(true)
  })

  it('a skeleton page marks every section empty', () => {
    const assessed = assessRulesPage(SKELETON)
    expect(assessed.every((s) => s.status === 'empty')).toBe(true)
  })

  it('a section with real content is ok', () => {
    const page = SKELETON.replace(
      'Which executors exist, what each must prove, which claims may be proven at fewer.',
      'Three executors: domain, api and browser.'
    )
    const assessed = assessRulesPage(page)
    expect(assessed.find((s) => s.title === 'Boundaries')?.status).toBe('ok')
    expect(assessed.find((s) => s.title === 'Environment')?.status).toBe('empty')
  })

  it('a heading with nothing under it is empty', () => {
    const assessed = assessRulesPage('# Test\n\n## Boundaries\n\n## Environment\n\nPostgres on 5432.\n')
    expect(assessed.find((s) => s.title === 'Boundaries')?.status).toBe('empty')
    expect(assessed.find((s) => s.title === 'Environment')?.status).toBe('ok')
  })
})

// ---------------------------------------------------------------------------
// fillSections — pure
// ---------------------------------------------------------------------------

describe('fillSections', () => {
  it('replaces only the body under the named heading', () => {
    const filled = fillSections(SKELETON, [{ name: 'Environment', body: 'Postgres on 127.0.0.1:5432.' }])
    expect(filled).toContain('## Environment\n\nPostgres on 127.0.0.1:5432.')
    expect(filled).toContain('Which executors exist') // untouched section keeps its guidance
    expect(filled).toContain('## Approval')
  })

  it('appends a section the page lacks', () => {
    const short = '# Test\n\n## Boundaries\n\nDomain, api, browser.\n'
    const filled = fillSections(short, [{ name: 'Approval', body: 'The owner approves.' }])
    expect(filled).toContain('## Approval\n\nThe owner approves.')
    expect(filled).toContain('## Boundaries\n\nDomain, api, browser.')
  })
})

// ---------------------------------------------------------------------------
// The verbs, through a scripted port
// ---------------------------------------------------------------------------

describe('krudo ai', () => {
  it('check on a skeleton page exits 1 with one row per section and the next step', async () => {
    const root = scratch(SKELETON)
    const { checkVerb } = makeAi({ modelPort: scriptedPort([]) })
    const result = await checkVerb.run([], root)
    expect(result.exit).toBe(1)
    const rules = result.result as RulesResult
    expect(rules.gaps).toBe(6)
    expect(rules.sections.every((s) => s.status === 'empty')).toBe(true)
    expect(result.text).toMatch(/6 sections.*need writing/)
    expect(result.text).toMatch(/krudo setup ai setup-rules/)
  })

  it('check on a complete page exits 0', async () => {
    const root = scratch(
      '# Test\n\n## Boundaries\n\nDomain, api.\n\n## Real and stubbed\n\nNothing.\n\n## Driving the app\n\nHTTP.\n\n## Environment\n\nPostgres.\n\n## House rules\n\nNone.\n\n## Approval\n\nOwner.\n'
    )
    const { checkVerb } = makeAi({ modelPort: scriptedPort([]) })
    const result = await checkVerb.run([], root)
    expect(result.exit).toBe(0)
    expect((result.result as RulesResult).gaps).toBe(0)
  })

  it('check on a complete page names the House rules indexing hint when noUncheckedIndexedAccess is set', async () => {
    const root = scratch(
      '# Test\n\n## Boundaries\n\nDomain, api.\n\n## Real and stubbed\n\nNothing.\n\n## Driving the app\n\nHTTP.\n\n## Environment\n\nPostgres.\n\n## House rules\n\nNone.\n\n## Approval\n\nOwner.\n'
    )
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
    const { checkVerb } = makeAi({ modelPort: scriptedPort([]) })
    const result = await checkVerb.run([], root)
    expect(result.exit).toBe(0)
    expect(result.text).toContain('noUncheckedIndexedAccess')
    expect(result.text).toContain('House rules')
    expect(result.text).toContain('krudo/AGENTS.md')
  })

  it('check on a page with gaps names the hint too, riding after the existing guidance', async () => {
    const root = scratch(SKELETON)
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }))
    const { checkVerb } = makeAi({ modelPort: scriptedPort([]) })
    const result = await checkVerb.run([], root)
    expect(result.exit).toBe(1)
    expect(result.text).toMatch(/6 sections.*need writing/)
    expect(result.text).toContain('noUncheckedIndexedAccess')
    expect(result.text).toContain('House rules')
  })

  it('check stays silent about noUncheckedIndexedAccess when the flag is not set', async () => {
    const gapped = scratch(SKELETON)
    const { checkVerb } = makeAi({ modelPort: scriptedPort([]) })
    const gappedResult = await checkVerb.run([], gapped)
    expect(gappedResult.text).not.toContain('noUncheckedIndexedAccess')

    const complete = scratch(
      '# Test\n\n## Boundaries\n\nDomain, api.\n\n## Real and stubbed\n\nNothing.\n\n## Driving the app\n\nHTTP.\n\n## Environment\n\nPostgres.\n\n## House rules\n\nNone.\n\n## Approval\n\nOwner.\n'
    )
    const completeResult = await checkVerb.run([], complete)
    expect(completeResult.exit).toBe(0)
    expect(completeResult.text).not.toContain('noUncheckedIndexedAccess')
  })

  it('setup-rules asks first: the questions are saved on a rules brief for krudo answer', async () => {
    const root = scratch(SKELETON)
    const { setupRulesVerb } = makeAi({
      modelPort: scriptedPort([
        {
          questions: [
            { section: 'Boundaries', text: 'Which executors does the project have?' },
            { section: 'Environment', text: 'Where does Postgres run?' }
          ],
          sections: []
        }
      ])
    })
    const result = await setupRulesVerb.run([], root)
    expect(result.exit).toBe(0)
    const rules = result.result as RulesResult
    expect(rules.brief).toMatch(/^b_/)
    expect(rules.questions).toHaveLength(2)
    expect(rules.state).not.toBe('closed')
    expect(result.text).toMatch(/krudo brief answer/)

    // The brief on disk is a rules brief with an agent round carrying the questions.
    const brief = readBrief(root, rules.brief!)
    expect(brief?.kind).toBe('rules')
    expect(brief?.rounds.at(-1)?.by).toBe('agent')
    expect(brief?.rounds.at(-1)?.text).toContain('Which executors does the project have?')
  })

  it('a second setup-rules call resumes the open rules brief instead of opening another', async () => {
    const root = scratch(SKELETON)
    const { setupRulesVerb } = makeAi({
      modelPort: scriptedPort([
        { questions: [{ section: 'Boundaries', text: 'Which executors?' }], sections: [] },
        { questions: [{ section: 'Environment', text: 'Where does Postgres run?' }], sections: [] }
      ])
    })
    const first = await setupRulesVerb.run([], root)
    const second = await setupRulesVerb.run([], root)
    expect((first.result as RulesResult).brief).toBe((second.result as RulesResult).brief)
  })

  it('answering through the loop writes the page and closes the rules brief', async () => {
    const root = scratch(SKELETON)
    const { setupRulesVerb } = makeAi({
      modelPort: scriptedPort([{ questions: [{ section: 'Boundaries', text: 'Which executors?' }], sections: [] }])
    })
    const opened = await setupRulesVerb.run([], root)
    const briefId = (opened.result as RulesResult).brief!

    // The answer turn: the rulesmith writes every section it was given.
    const writePort = scriptedPort([
      {
        questions: [],
        sections: [
          { name: 'Boundaries', body: 'Three executors: domain, api and browser.' },
          { name: 'Real and stubbed', body: 'Nothing is stubbed.' },
          { name: 'Driving the app', body: 'Sign in with as(user).' },
          { name: 'Environment', body: 'Postgres on 127.0.0.1:5432.' },
          { name: 'House rules', body: 'One requirement per file.' },
          { name: 'Approval', body: 'The owner approves through krudo agree.' }
        ]
      }
    ])
    const brief = readBrief(root, briefId)
    expect(brief).toBeDefined()
    const answered = await answerRules(root, root, brief!, 'domain, api, browser; nothing stubbed; postgres', {
      modelPort: writePort
    })
    expect(answered.exit).toBe(0)
    expect((answered.result as RulesResult).written).toHaveLength(6)
    expect((answered.result as RulesResult).state).toBe('closed')

    // The page on disk now holds real content under every heading.
    const page = readFileSync(join(root, 'krudo', 'AGENTS.md'), 'utf8')
    expect(page).toContain('Three executors: domain, api and browser.')
    expect(page).toContain('## Approval')

    // And check confirms the page is complete.
    const { checkVerb } = makeAi({ modelPort: scriptedPort([]) })
    const checked = await checkVerb.run([], root)
    expect(checked.exit).toBe(0)
  })
})
