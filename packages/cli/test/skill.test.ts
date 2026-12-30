import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commands, main, verbs } from '../src/index.js'
import {
  skillList,
  skillLint,
  skillListVerb,
  skillShow,
  skillShowVerb,
  skillLintVerb,
  type SkillListResult,
  type SkillLintResult,
  type SkillShowResult
} from '../src/skill.js'
import { skills } from '../src/skills.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-skill-')))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): void => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text, 'utf8')
}

const skillFile = (name: string, description: string, body: string): string =>
  ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n')

/**
 * A project with a skill in every root, one file that is not a skill, and a
 * binding. `KRUDO_SKILLS_HOME` keeps the user root away from the machine's.
 */
const project = (config?: string): { root: string; userHome: string } => {
  const root = scratch()
  write(root, 'package.json', '{"name":"@test/pkg","type":"module"}\n')
  write(
    root,
    'krudo/skills/ship-it/SKILL.md',
    skillFile('ship-it', 'Use before a release.', 'Ship only what is green.')
  )
  write(root, '.agents/skills/krudo-done/SKILL.md', skillFile('krudo-done', 'From .agents.', 'Done from .agents.'))
  write(root, '.claude/skills/notes/SKILL.md', skillFile('notes', 'Take notes.', '# Notes\n\nWrite them down.'))
  write(root, 'krudo/skills/broken/SKILL.md', 'no frontmatter here')
  if (config !== undefined) write(root, 'krudo.config.ts', config)
  const userHome = scratch()
  write(userHome, 'mine/SKILL.md', skillFile('mine', 'Mine alone.', '# Mine\n\nOnly mine.'))
  vi.stubEnv('KRUDO_SKILLS_HOME', userHome)
  return { root, userHome }
}

const names = (): ReadonlyArray<string> => [
  'krudo-brief',
  'krudo-build',
  'krudo-design',
  'krudo-done',
  'krudo-evidence',
  'krudo-goalposts',
  'krudo-inbox',
  'krudo-review',
  'krudo-rule-lint'
]

/** What krudo ships under a name. */
const shipped = (name: string): { readonly description: string } => {
  const found = skills.find((skill) => skill.name === name)
  if (found === undefined) throw new Error(`no built-in ${name}`)
  return found
}

/** Every file under a directory with its modification time, to prove a verb wrote nothing. */
const snapshot = (root: string): ReadonlyArray<string> => {
  const out: Array<string> = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      out.push(`${abs}:${entry.isDirectory() ? 'd' : statSync(abs).mtimeMs}`)
      if (entry.isDirectory()) visit(abs)
    }
  }
  visit(root)
  return out.sort()
}

let stdout = ''
let stderr = ''

const capture = (): void => {
  stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => {
    stdout += String(text)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
    stderr += String(text)
    return true
  })
}

// ---------------------------------------------------------------------------
// krudo skill list (S2, S9)
// ---------------------------------------------------------------------------

describe('krudo skill list', () => {
  it('names every skill with the copy that resolves and its other copies, and the files that are not skills', async () => {
    const { root, userHome } = project()
    const answer = await skillListVerb.run(['--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.result).toEqual({
      skills: [
        {
          name: 'krudo-brief',
          description: shipped('krudo-brief').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-build',
          description: shipped('krudo-build').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-design',
          description: shipped('krudo-design').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-done',
          description: 'From .agents.',
          source: 'agents',
          path: '.agents/skills/krudo-done/SKILL.md',
          copies: [{ source: 'agents', path: '.agents/skills/krudo-done/SKILL.md' }, { source: 'built-in' }]
        },
        {
          name: 'krudo-evidence',
          description: shipped('krudo-evidence').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-goalposts',
          description: shipped('krudo-goalposts').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-inbox',
          description: shipped('krudo-inbox').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-review',
          description: shipped('krudo-review').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'krudo-rule-lint',
          description: shipped('krudo-rule-lint').description,
          source: 'built-in',
          copies: [{ source: 'built-in' }]
        },
        {
          name: 'mine',
          description: 'Mine alone.',
          source: 'user',
          path: join(userHome, 'mine', 'SKILL.md'),
          copies: [{ source: 'user', path: join(userHome, 'mine', 'SKILL.md') }]
        },
        {
          name: 'notes',
          description: 'Take notes.',
          source: 'claude',
          path: '.claude/skills/notes/SKILL.md',
          copies: [{ source: 'claude', path: '.claude/skills/notes/SKILL.md' }]
        },
        {
          name: 'ship-it',
          description: 'Use before a release.',
          source: 'repo',
          path: 'krudo/skills/ship-it/SKILL.md',
          copies: [{ source: 'repo', path: 'krudo/skills/ship-it/SKILL.md' }]
        }
      ],
      invalid: [
        { path: 'krudo/skills/broken/SKILL.md', reason: 'the file does not open with a frontmatter block (---)' }
      ],
      next: 'krudo skill show <name> reads one in full.',
      report: ''
    })
    expect(answer.diagnostics).toEqual([])
  })

  it('the text lists each skill with its source and file, its description, and the copies it shadows', async () => {
    const { root } = project()
    const answer = await skillListVerb.run(['--root', root], root)
    const lines = answer.text.split('\n')

    expect(lines[0]).toBe('12 skills:')
    // Two fixed columns (name, pill) then description with path appended in parens.
    expect(answer.text).toContain('[built-in]')
    expect(answer.text).toContain('[agents]')
    expect(answer.text).toContain(shipped('krudo-brief').description)
    expect(answer.text).toContain('Use before a release.')
    // Path appears in parentheses at the end of the description line.
    expect(answer.text).toContain('(.agents/skills/krudo-done/SKILL.md)')
    expect(answer.text).toContain('(krudo/skills/ship-it/SKILL.md)')
    // Shadow copies appear below the description.
    expect(answer.text).toContain('also built-in')
    // Every skill name appears at the start of its row (after the 2-char indent).
    expect(
      lines
        .filter((line) => line.startsWith('  ') && !line.startsWith('    '))
        .map((line) => line.trim().split(/\s+/)[0])
    ).toEqual([...names(), 'mine', 'notes', 'ship-it'])
    // A file that is not a skill is counted and points at the lint.
    expect(lines).toContain('1 file is not a skill krudo can read; krudo skill lint says why.')
    expect(lines.at(-1)).toBe('next: krudo skill show <name> reads one in full.')
  })

  it('a project with no invalid file has no line about one', async () => {
    const root = scratch()
    write(root, 'package.json', '{"name":"@test/pkg"}\n')
    vi.stubEnv('KRUDO_SKILLS_HOME', join(root, 'no-user-skills'))
    const answer = await skillListVerb.run(['--root', root], root)
    expect(answer.text).not.toContain('not a skill')
    expect(answer.text.split('\n')[0]).toBe('9 skills:')
  })

  it('takes no argument, and refuses an unknown option', async () => {
    const { root } = project()
    const extra = await skillListVerb.run(['--root', root, 'ship-it'], root)
    expect(extra.exit).toBe(2)
    expect(extra.diagnostics.join('\n')).toContain('skill list takes no argument')
    expect(extra.text).toBe('')
    const unknown = await skillListVerb.run(['--root', root, '--nope'], root)
    expect(unknown.exit).toBe(2)
  })

  it('the krudo root is found upward from the current directory', async () => {
    const { root } = project()
    mkdirSync(join(root, 'src', 'deep'), { recursive: true })
    const found = await skillListVerb.run([], join(root, 'src', 'deep'))
    expect(found.exit).toBe(0)
    expect((found.result as SkillListResult).skills.some((skill) => skill.name === 'ship-it')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// krudo skill show (S9)
// ---------------------------------------------------------------------------

describe('krudo skill show', () => {
  it('prints the body with the frontmatter stripped, and the result says which copy resolved', async () => {
    const { root } = project()
    const answer = await skillShowVerb.run(['ship-it', '--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.text).toBe('Ship only what is green.')
    expect(answer.result).toEqual({
      name: 'ship-it',
      description: 'Use before a release.',
      source: 'repo',
      path: 'krudo/skills/ship-it/SKILL.md',
      text: 'Ship only what is green.',
      copies: [{ source: 'repo', path: 'krudo/skills/ship-it/SKILL.md' }],
      next: 'krudo skill list names every skill.',
      report: ''
    })
    expect(answer.diagnostics).toEqual([])
  })

  it('a name in several roots shows the copy that resolves, and names the others', async () => {
    const { root } = project()
    const answer = await skillShowVerb.run(['krudo-done', '--root', root], root)
    const result = answer.result as SkillShowResult
    expect(result.source).toBe('agents')
    expect(result.text).toBe('Done from .agents.')
    expect(result.copies.map((copy) => copy.source)).toEqual(['agents', 'built-in'])
  })

  it('a built-in shows the text krudo ships, with its frontmatter stripped', async () => {
    const { root } = project()
    const answer = await skillShowVerb.run(['krudo-rule-lint', '--root', root], root)
    const result = answer.result as SkillShowResult
    expect(result.source).toBe('built-in')
    expect(result.path).toBeUndefined()
    expect(result.text).not.toContain('description:')
    expect(result.text.startsWith('Before acting, read `krudo/AGENTS.md` in this repository.')).toBe(true)
    expect(answer.text).toBe(result.text)
  })

  it('a skill of the user is found too', async () => {
    const { root } = project()
    const answer = await skillShowVerb.run(['mine', '--root', root], root)
    expect((answer.result as SkillShowResult).source).toBe('user')
    expect(answer.text).toBe('# Mine\n\nOnly mine.')
  })

  it('a name that resolves to nothing, or a file that is not a skill, is a usage error that points at krudo skill list', async () => {
    const { root } = project()
    for (const name of ['no-such-skill', 'broken']) {
      const answer = await skillShowVerb.run([name, '--root', root], root)
      expect(answer.exit, name).toBe(2)
      expect(answer.text, name).toBe('')
      expect(answer.diagnostics.join('\n'), name).toBe(
        `krudo: no skill named "${name}"; krudo skill list names the skills`
      )
    }
  })

  it('takes exactly one name, and it must be a skill name', async () => {
    const { root } = project()
    const none = await skillShowVerb.run(['--root', root], root)
    expect(none.exit).toBe(2)
    expect(none.diagnostics.join('\n')).toContain('skill show takes one name')
    const two = await skillShowVerb.run(['ship-it', 'mine', '--root', root], root)
    expect(two.exit).toBe(2)
    const junk = await skillShowVerb.run(['--all', '--root', root], root)
    expect(junk.exit).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// krudo skill lint (S3, S5, S9)
// ---------------------------------------------------------------------------

describe('krudo skill lint', () => {
  it('a bad file and a bad binding are findings with a path and a reason, and the exit is 1', async () => {
    const { root } = project(`export default { runners: [], skills: { review: 'nope', planner: 'ship-it' } }\n`)
    const answer = await skillLintVerb.run(['--root', root], root)
    expect(answer.exit).toBe(1)
    expect(answer.result).toEqual({
      skills: 12,
      findings: [
        {
          kind: 'file',
          path: 'krudo/skills/broken/SKILL.md',
          reason: 'the file does not open with a frontmatter block (---)'
        },
        {
          kind: 'binding',
          path: 'krudo.config.ts',
          slot: 'review',
          skill: 'nope',
          reason: 'skills.review names "nope", which resolves to no skill'
        }
      ],
      bindings: [{ slot: 'planner', skill: 'ship-it', source: 'repo', path: 'krudo/skills/ship-it/SKILL.md' }],
      next: 'Fix the 2 findings, then run krudo skill lint again.',
      report: ''
    })
    expect(answer.diagnostics).toEqual([])
  })

  it('the text names each finding by its file, with its reason under it', async () => {
    const { root } = project(`export default { runners: [], skills: { review: 'nope' } }\n`)
    const answer = await skillLintVerb.run(['--root', root], root)
    const lines = answer.text.split('\n')
    expect(lines[0]).toBe('2 findings:')
    expect(lines).toContain('  krudo/skills/broken/SKILL.md')
    expect(lines).toContain('    the file does not open with a frontmatter block (---)')
    expect(lines).toContain('  krudo.config.ts')
    expect(lines).toContain('    skills.review names "nope", which resolves to no skill')
    expect(lines.at(-1)).toBe('next: Fix the 2 findings, then run krudo skill lint again.')
  })

  it('one finding reads as one, and several in one file each get their own line', async () => {
    const one = project()
    write(one.root, 'krudo.config.ts', `export default { runners: [], skills: { review: 'nope' } }\n`)
    rmSync(join(one.root, 'krudo/skills/broken/SKILL.md'))
    const answer = await skillLintVerb.run(['--root', one.root], one.root)
    expect(answer.text.split('\n')[0]).toBe('1 finding:')
    expect(answer.text).toContain('next: Fix the 1 finding, then run krudo skill lint again.')
  })

  it('clean with a binding: exit 0, the binding named with where its skill resolves', async () => {
    const { root } = project(`export default { runners: [], skills: { review: 'ship-it', summarize: 'mine' } }\n`)
    rmSync(join(root, 'krudo/skills/broken/SKILL.md'))
    const answer = await skillLintVerb.run(['--root', root], root)
    expect(answer.exit).toBe(0)
    const result = answer.result as SkillLintResult
    expect(result.findings).toEqual([])
    const mine = `${process.env['KRUDO_SKILLS_HOME']}/mine/SKILL.md`
    expect(result.bindings).toEqual([
      { slot: 'review', skill: 'ship-it', source: 'repo', path: 'krudo/skills/ship-it/SKILL.md' },
      { slot: 'summarize', skill: 'mine', source: 'user', path: mine }
    ])
    const lines = answer.text.split('\n')
    expect(lines[0]).toBe('Every skill file reads and every binding resolves: 12 skills, 2 bindings.')
    expect(lines).toContain('  review     ship-it  repo    krudo/skills/ship-it/SKILL.md')
    expect(lines).toContain(`  summarize  mine     user    ${mine}`)
    expect(lines.at(-1)).toBe('next: Run krudo skill lint again after adding a skill or changing a binding.')
  })

  it('clean with no binding says so', async () => {
    const { root } = project()
    rmSync(join(root, 'krudo/skills/broken/SKILL.md'))
    const answer = await skillLintVerb.run(['--root', root], root)
    expect(answer.exit).toBe(0)
    expect(answer.text.split('\n')[0]).toBe(
      'Every skill file reads and every binding resolves: 12 skills, no bindings.'
    )
    expect((answer.result as SkillLintResult).bindings).toEqual([])
  })

  it('a krudo.config.ts that cannot be loaded is one finding at that file, and the skill files are still checked', async () => {
    const { root } = project()
    write(root, 'krudo.config.ts', `export default [1, 2, 3]\n`)
    const answer = await skillLintVerb.run(['--root', root], root)
    expect(answer.exit).toBe(1)
    const findings = (answer.result as SkillLintResult).findings
    expect(findings).toHaveLength(2)
    expect(findings[1]).toMatchObject({ kind: 'config', path: 'krudo.config.ts' })
    expect((findings[1] as { reason: string }).reason).toContain('krudo.config.ts could not be loaded')
    expect((findings[1] as { reason: string }).reason).toContain('old array config format')
  })

  it('a skills field that is not a mapping, or names a slot that does not exist, is a finding', async () => {
    const { root } = project(`export default { runners: [], skills: { build: 'ship-it', design: '' } }\n`)
    rmSync(join(root, 'krudo/skills/broken/SKILL.md'))
    const answer = await skillLintVerb.run(['--root', root], root)
    expect((answer.result as SkillLintResult).findings).toEqual([
      { kind: 'config', path: 'krudo.config.ts', reason: 'skills.design must be a skill name' },
      {
        kind: 'config',
        path: 'krudo.config.ts',
        reason: 'skills.build is not a slot (review, design, planner, summarize, explain)'
      }
    ])
  })

  it('takes no argument', async () => {
    const { root } = project()
    const answer = await skillLintVerb.run(['--root', root, 'x'], root)
    expect(answer.exit).toBe(2)
    expect(answer.diagnostics.join('\n')).toContain('skill lint takes no argument')
  })
})

// ---------------------------------------------------------------------------
// Read only, on every door (P2, P4)
// ---------------------------------------------------------------------------

describe('the skill verbs write nothing and print nothing themselves', () => {
  it('list, show and lint leave the project as it was, and write to neither stdout nor stderr', async () => {
    const { root } = project(`export default { runners: [], skills: { review: 'nope' } }\n`)
    const before = snapshot(root)
    capture()
    await skillListVerb.run(['--root', root], root)
    await skillShowVerb.run(['ship-it', '--root', root], root)
    await skillLintVerb.run(['--root', root], root)
    expect(stdout).toBe('')
    expect(stderr).toBe('')
    expect(snapshot(root)).toEqual(before)
    for (const verb of [skillListVerb, skillShowVerb, skillLintVerb]) {
      const help = await verb.run(['--help', '--root', root], root)
      expect(help.exit, verb.name).toBe(0)
    }
    expect(stdout).toBe('')
  })
})

// ---------------------------------------------------------------------------
// Through the dispatcher
// ---------------------------------------------------------------------------

describe('krudo skill through the command line', () => {
  it('the registry names skill_list, skill_show and skill_lint, and each dispatches to its own verb', () => {
    expect([verbs['skill_list'], verbs['skill_show'], verbs['skill_lint']]).toEqual([
      skillListVerb,
      skillShowVerb,
      skillLintVerb
    ])
    expect(commands.map((command) => command.name)).toEqual(
      expect.arrayContaining(['rule lint', 'skill list', 'skill show', 'skill lint'])
    )
    expect([skillList.name, skillShow.name, skillLint.name]).toEqual(['skill list', 'skill show', 'skill lint'])
  })

  it('krudo skill shows the group help, and --help shows a command its own help', async () => {
    capture()
    expect(await main(['skill'], '/')).toBe(0)
    expect(stdout).toContain('krudo skill list')
    expect(stdout).toContain('krudo skill show <name>')
    expect(stdout).toContain('krudo skill lint')
    stdout = ''
    expect(await main(['skill', 'show', '--help'], '/')).toBe(0)
    expect(stdout).toContain('krudo skill show:')
    expect(stdout).toMatch(/relative to the current/i)
  })

  it('krudo skill list --json prints the result the verb gives', async () => {
    const { root } = project()
    capture()
    expect(await main(['skill', 'list', '--json', '--root', root], root)).toBe(0)
    const verb = await skillListVerb.run(['--root', root], root)
    expect(JSON.parse(stdout)).toEqual(verb.result)
  })

  it('the text goes to stdout, and a usage error to stderr only', async () => {
    const { root } = project()
    capture()
    expect(await main(['skill', 'show', 'ship-it', '--root', root], root)).toBe(0)
    expect(stdout.trim()).toBe('Ship only what is green.')
    stdout = ''
    expect(await main(['skill', 'show', 'nope', '--root', root], root)).toBe(2)
    expect(stdout).toBe('')
    expect(stderr).toContain('no skill named "nope"')
  })
})

// ---------------------------------------------------------------------------
// The text of a skill with a description of several lines
// ---------------------------------------------------------------------------

describe('a description of several lines in the list', () => {
  it('reads as one line in the text, in the right column of its row; the JSON keeps it as written', async () => {
    const { root } = project()
    write(
      root,
      'krudo/skills/essay/SKILL.md',
      [
        '---',
        'name: essay',
        'description: >',
        '  A first paragraph,',
        '',
        '  and a second one.',
        '---',
        '',
        'Body.'
      ].join('\n')
    )

    const answer = await skillListVerb.run(['--root', root], root)

    // The description is collapsed to one line; path in parens at the end.
    expect(answer.text).toContain('A first paragraph, and a second one.')
    expect(answer.text).not.toContain('\nand a second one.')
    expect((answer.result as SkillListResult).skills.find((skill) => skill.name === 'essay')?.description).toBe(
      'A first paragraph,\nand a second one.'
    )
  })
})

// ---------------------------------------------------------------------------
// A KRUDO_SKILLS_HOME that names the folder above the skills
// ---------------------------------------------------------------------------

describe('a KRUDO_SKILLS_HOME that names the folder above the skills', () => {
  /** A user root that holds the skills one folder down, under `skills/`. */
  const tooHigh = (): { root: string; above: string; skills: string } => {
    const { root } = project()
    const above = scratch()
    const skills = join(above, 'skills')
    write(skills, 'mine/SKILL.md', skillFile('mine', 'Mine alone.', '# Mine\n\nOnly mine.'))
    vi.stubEnv('KRUDO_SKILLS_HOME', above)
    return { root, above, skills }
  }

  it('skill list still exits 0 with the skills it could read, and says on stderr where the others are', async () => {
    const { root, above, skills } = tooHigh()

    const answer = await skillListVerb.run(['--root', root], root)

    expect(answer.exit).toBe(0)
    expect((answer.result as SkillListResult).skills.some((skill) => skill.name === 'mine')).toBe(false)
    expect(answer.diagnostics).toEqual([
      `krudo: KRUDO_SKILLS_HOME names the folder that holds the skills themselves; ${above} holds none, and ${skills} holds 1 skill. Set KRUDO_SKILLS_HOME to ${skills}.`
    ])
  })

  it('skill show of a skill in that folder says no skill has the name, then where it is', async () => {
    const { root, above, skills } = tooHigh()

    const answer = await skillShowVerb.run(['mine', '--root', root], root)

    expect(answer.exit).toBe(2)
    expect(answer.diagnostics).toEqual([
      'krudo: no skill named "mine"; krudo skill list names the skills',
      `krudo: KRUDO_SKILLS_HOME names the folder that holds the skills themselves; ${above} holds none, and ${skills} holds 1 skill. Set KRUDO_SKILLS_HOME to ${skills}.`
    ])
  })

  it('skill lint reports it as a finding at the folder that holds the skills, and the exit is 1', async () => {
    const { root, above, skills } = tooHigh()
    rmSync(join(root, 'krudo/skills/broken/SKILL.md'))

    const answer = await skillLintVerb.run(['--root', root], root)

    expect(answer.exit).toBe(1)
    expect((answer.result as SkillLintResult).findings).toEqual([
      {
        kind: 'config',
        path: skills,
        reason: `KRUDO_SKILLS_HOME names the folder that holds the skills themselves; ${above} holds none, and this folder holds 1 skill. Set KRUDO_SKILLS_HOME to it.`
      }
    ])
    expect(answer.text).toContain(`  ${skills}`)
  })
})
