import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SkillBindings } from '@krudo/core'
import { explainer, planner, referee, reviewer, summarizer } from '@krudo/agents'
import {
  boundSkill,
  readSkill,
  resolveSkills,
  skillBindings,
  skillSlotOf,
  skillSources,
  skillsHomeTooHigh,
  userSkillsHome,
  withSkill
} from '../src/skillfiles.js'
import { skills } from '../src/skills.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-skills-')))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): string => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text, 'utf8')
  return join(root, path)
}

const project = (): string => {
  const root = scratch()
  write(root, 'package.json', '{"name":"@test/pkg"}\n')
  return root
}

const nowhere = (root: string): string => join(root, 'no-user-skills')

const skillFile = (
  name: string,
  description = `Use ${name} when testing.`,
  body = `# ${name}\n\nDo it well.`
): string => ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n')

// ---------------------------------------------------------------------------
// readSkill — the format (S1) and invalid files (S3)
// ---------------------------------------------------------------------------

describe('readSkill', () => {
  const at = { source: 'repo' as const, path: 'krudo/skills/ship-it/SKILL.md', folder: 'ship-it' }

  it('a valid file gives its name, its description and its body with the frontmatter stripped', () => {
    const read = readSkill(skillFile('ship-it', 'Use before a release.', 'Ship only what is green.'), at)
    expect(read).toEqual({
      ok: true,
      skill: {
        name: 'ship-it',
        description: 'Use before a release.',
        body: 'Ship only what is green.',
        source: 'repo',
        path: 'krudo/skills/ship-it/SKILL.md'
      }
    })
  })

  it('the body keeps its own lines and loses the blank ones around it', () => {
    const text = [
      '---',
      'name: ship-it',
      'description: Use before a release.',
      '---',
      '',
      '',
      '## Before',
      '',
      'Run the suite.',
      '  - twice',
      '',
      ''
    ].join('\n')
    const read = readSkill(text, at)
    expect(read.ok && read.skill.body).toBe('## Before\n\nRun the suite.\n  - twice')
  })

  it('a description that YAML quotes or folds is read as written', () => {
    const descriptionOf = (lines: ReadonlyArray<string>): string | undefined => {
      const read = readSkill(['---', 'name: ship-it', ...lines, '---', 'Body'].join('\n'), at)
      return read.ok ? read.skill.description : undefined
    }
    expect(descriptionOf(['description: "Review: the changes, and only those"'])).toBe(
      'Review: the changes, and only those'
    )
    expect(descriptionOf(["description: 'It''s for releases'"])).toBe("It's for releases")
    expect(descriptionOf(['description: >', '  Use before a release,', '  and after a fix'])).toBe(
      'Use before a release, and after a fix'
    )
  })

  it('fields beyond name and description are allowed', () => {
    const text = [
      '---',
      'name: ship-it',
      'description: Use before a release.',
      'license: MIT',
      'metadata:',
      '  author: someone',
      'allowed-tools: [bash]',
      '---',
      'Body'
    ].join('\n')
    expect(readSkill(text, at).ok).toBe(true)
  })

  it('a file with Windows line endings reads', () => {
    const text = ['---', 'name: ship-it', 'description: Use before a release.', '---', '', 'Body'].join('\r\n')
    const read = readSkill(text, at)
    expect(read.ok && read.skill.body).toBe('Body')
  })

  it('a body that opens with its own --- line keeps it: the first line after the fields closes the frontmatter', () => {
    const text = [
      '---',
      'name: ship-it',
      'description: Use before a release.',
      '---',
      '---',
      'title: a table',
      '---',
      'Body'
    ].join('\n')
    const read = readSkill(text, at)
    expect(read.ok && read.skill.body).toBe('---\ntitle: a table\n---\nBody')
  })

  it('each invalid file is refused with its reason', () => {
    const reasonOf = (lines: ReadonlyArray<string>, folder = 'ship-it'): string => {
      const read = readSkill(lines.join('\n'), { ...at, folder })
      return read.ok ? 'read' : read.reason
    }
    const valid = ['name: ship-it', 'description: Use before a release.']

    expect(reasonOf(['# No frontmatter', '', 'Body'])).toBe('the file does not open with a frontmatter block (---)')
    expect(reasonOf(['---', ...valid, 'Body goes on'])).toBe('the frontmatter is never closed (--- or ...)')
    expect(reasonOf(['---', 'name: ship-it', 'description: [unclosed', '---', 'Body'])).toContain(
      'the frontmatter is not valid YAML'
    )
    expect(reasonOf(['---', '- name: ship-it', '---', 'Body'])).toBe('the frontmatter is not a mapping of fields')
    expect(reasonOf(['---', 'description: Use before a release.', '---', 'Body'])).toBe('the frontmatter has no name')
    expect(reasonOf(['---', 'name: 42', 'description: Use before a release.', '---', 'Body'])).toBe(
      'the frontmatter has no name'
    )
    expect(reasonOf(['---', 'name: Ship_It', 'description: Use.', '---', 'Body'], 'Ship_It')).toBe(
      'the name "Ship_It" is not lower-case letters, digits and single hyphens'
    )
    expect(reasonOf(['---', 'name: -ship-it', 'description: Use.', '---', 'Body'], '-ship-it')).toBe(
      'the name "-ship-it" is not lower-case letters, digits and single hyphens'
    )
    const long = 'a'.repeat(65)
    expect(reasonOf(['---', `name: ${long}`, 'description: Use.', '---', 'Body'], long)).toBe(
      'the name is longer than 64 characters'
    )
    expect(reasonOf(['---', ...valid, '---', 'Body'], 'shipit')).toBe(
      'the name "ship-it" differs from its folder "shipit"'
    )
    expect(reasonOf(['---', 'name: ship-it', '---', 'Body'])).toBe('the frontmatter has no description')
    expect(reasonOf(['---', 'name: ship-it', 'description:', '---', 'Body'])).toBe('the frontmatter has no description')
    expect(reasonOf(['---', 'name: ship-it', `description: ${'a'.repeat(1025)}`, '---', 'Body'])).toBe(
      'the description is longer than 1024 characters'
    )
  })
})

// ---------------------------------------------------------------------------
// The built-ins are skills like any other
// ---------------------------------------------------------------------------

describe('the built-ins', () => {
  it('every built-in reads as a valid skill, under the name it ships under', () => {
    for (const shipped of skills) {
      const read = readSkill(shipped.text, { source: 'built-in' })
      expect(read.ok, `${shipped.name}: ${read.ok ? '' : read.reason}`).toBe(true)
      if (!read.ok) continue
      expect(read.skill.name, shipped.name).toBe(shipped.name)
      expect(read.skill.description, shipped.name).toBe(shipped.description)
      expect(read.skill.path, shipped.name).toBeUndefined()
      // The body is what a role or an agent reads: the rules, then the skill's own text.
      expect(read.skill.body, shipped.name).toContain('krudo/AGENTS.md')
    }
  })

  it('every built-in is named krudo-*, so setup init owns every skill it writes', () => {
    for (const shipped of skills) expect(shipped.name).toMatch(/^krudo-[a-z0-9]+(-[a-z0-9]+)*$/)
  })
})

// ---------------------------------------------------------------------------
// resolveSkills — the four roots and precedence (S2)
// ---------------------------------------------------------------------------

describe('resolveSkills', () => {
  it('names the roots in the order of precedence: the host root has two directories', () => {
    expect(skillSources).toEqual(['repo', 'agents', 'claude', 'built-in', 'user'])
  })

  it('a project with no skills of its own has the built-ins, one copy each, and nothing invalid', () => {
    const root = project()
    const index = resolveSkills({ root, userHome: nowhere(root) })
    expect(index.skills.map((s) => s.name)).toEqual(skills.map((s) => s.name).sort())
    expect(index.invalid).toEqual([])
    for (const resolved of index.skills) {
      expect(resolved.skill.source, resolved.name).toBe('built-in')
      expect(resolved.copies, resolved.name).toHaveLength(1)
    }
  })

  it('a name in every root resolves to the highest, and lists every copy', () => {
    const root = project()
    const userHome = scratch()
    write(root, 'krudo/skills/krudo-done/SKILL.md', skillFile('krudo-done', 'From the repo.'))
    write(root, '.agents/skills/krudo-done/SKILL.md', skillFile('krudo-done', 'From .agents.'))
    write(root, '.claude/skills/krudo-done/SKILL.md', skillFile('krudo-done', 'From .claude.'))
    write(userHome, 'krudo-done/SKILL.md', skillFile('krudo-done', 'From the user.'))

    const done = resolveSkills({ root, userHome }).skills.find((s) => s.name === 'krudo-done')!

    expect(done.skill.source).toBe('repo')
    expect(done.skill.path).toBe('krudo/skills/krudo-done/SKILL.md')
    expect(done.skill.description).toBe('From the repo.')
    expect(done.copies.map((copy) => [copy.source, copy.path])).toEqual([
      ['repo', 'krudo/skills/krudo-done/SKILL.md'],
      ['agents', '.agents/skills/krudo-done/SKILL.md'],
      ['claude', '.claude/skills/krudo-done/SKILL.md'],
      ['built-in', undefined],
      ['user', join(userHome, 'krudo-done', 'SKILL.md')]
    ])
  })

  it('.agents/skills comes before .claude/skills', () => {
    const root = project()
    write(root, '.claude/skills/notes/SKILL.md', skillFile('notes', 'From .claude.'))
    write(root, '.agents/skills/notes/SKILL.md', skillFile('notes', 'From .agents.'))

    const notes = resolveSkills({ root, userHome: nowhere(root) }).skills.find((s) => s.name === 'notes')!

    expect(notes.skill.source).toBe('agents')
    expect(notes.copies.map((copy) => copy.source)).toEqual(['agents', 'claude'])
  })

  it('a skill of the project is listed beside the built-ins, every skill in name order', () => {
    const root = project()
    write(root, 'krudo/skills/ship-it/SKILL.md', skillFile('ship-it'))
    write(root, '.claude/skills/aaa-notes/SKILL.md', skillFile('aaa-notes'))

    const names = resolveSkills({ root, userHome: nowhere(root) }).skills.map((s) => s.name)

    expect(names.slice(0, 2)).toEqual(['aaa-notes', 'krudo-brief'])
    expect(names.at(-1)).toBe('ship-it')
    expect(names).toEqual([...names].sort())
  })

  it('a skill of the user comes from the user root, named by its path, and never overrides a built-in', () => {
    const root = project()
    const userHome = scratch()
    write(userHome, 'mine/SKILL.md', skillFile('mine'))
    write(userHome, 'krudo-done/SKILL.md', skillFile('krudo-done', "Mine, not krudo's."))

    const index = resolveSkills({ root, userHome })

    const mine = index.skills.find((s) => s.name === 'mine')!
    expect(mine.skill.source).toBe('user')
    expect(mine.skill.path).toBe(join(userHome, 'mine', 'SKILL.md'))
    const done = index.skills.find((s) => s.name === 'krudo-done')!
    expect(done.skill.source).toBe('built-in')
    expect(done.copies.map((copy) => copy.source)).toEqual(['built-in', 'user'])
  })

  it('the user root is ~/.config/krudo/skills, or KRUDO_SKILLS_HOME', () => {
    vi.stubEnv('KRUDO_SKILLS_HOME', '')
    expect(userSkillsHome()).toBe(join(homedir(), '.config', 'krudo', 'skills'))
    const home = scratch()
    vi.stubEnv('KRUDO_SKILLS_HOME', home)
    expect(userSkillsHome()).toBe(home)
  })

  it('an invalid file is reported with its path and reason and is no skill: the next copy of its name resolves', () => {
    const root = project()
    const userHome = scratch()
    write(root, 'krudo/skills/krudo-done/SKILL.md', '---\nname: krudo-done\n---\nNo description here.')
    write(root, '.agents/skills/krudo-done/SKILL.md', skillFile('krudo-done', 'From .agents.'))
    write(root, '.claude/skills/broken/SKILL.md', '# Never was a skill')
    write(userHome, 'worse/SKILL.md', '---\nname: worse\ndescription: fine\n---\n')

    const index = resolveSkills({ root, userHome })

    // In the order of the roots, so the report reads like the table of precedence.
    expect(index.invalid).toEqual([
      { path: 'krudo/skills/krudo-done/SKILL.md', reason: 'the frontmatter has no description' },
      { path: '.claude/skills/broken/SKILL.md', reason: 'the file does not open with a frontmatter block (---)' }
    ])
    const done = index.skills.find((s) => s.name === 'krudo-done')!
    expect(done.skill.source).toBe('agents')
    expect(done.copies.map((copy) => copy.source)).toEqual(['agents', 'built-in'])
    // An empty body is still a skill: it says nothing, and nothing breaks.
    expect(index.skills.find((s) => s.name === 'worse')?.skill.body).toBe('')
    expect(index.skills.some((s) => s.name === 'broken')).toBe(false)
  })

  it('a folder with no SKILL.md is not a skill and is not reported', () => {
    const root = project()
    write(root, 'krudo/skills/notes/README.md', '# Not a skill file')
    write(root, 'krudo/skills/ship-it/scripts/run.sh', 'echo run\n')

    const index = resolveSkills({ root, userHome: nowhere(root) })

    expect(index.skills.some((s) => s.name === 'notes' || s.name === 'ship-it')).toBe(false)
    expect(index.invalid).toEqual([])
  })

  it('a skill folder that is a link is read like any other', () => {
    const root = project()
    const elsewhere = scratch()
    write(elsewhere, 'linked/SKILL.md', skillFile('linked'))
    mkdirSync(join(root, '.agents', 'skills'), { recursive: true })
    symlinkSync(join(elsewhere, 'linked'), join(root, '.agents', 'skills', 'linked'), 'dir')

    const linked = resolveSkills({ root, userHome: nowhere(root) }).skills.find((s) => s.name === 'linked')

    expect(linked?.skill.path).toBe('.agents/skills/linked/SKILL.md')
  })
})

// ---------------------------------------------------------------------------
// Bindings — a skill for a role slot (S5)
// ---------------------------------------------------------------------------

describe('skillSlotOf', () => {
  it('the Referee answers the review slot; a role with no slot gets none', () => {
    expect(skillSlotOf(referee.name)).toBe('review')
    expect(skillSlotOf('analyst')).toBeUndefined()
  })

  it('the change roles answer their slots: the change Reviewer shares review with the Referee, the Summarizer takes summarize and the Explainer explain (decision 83)', () => {
    expect(skillSlotOf(reviewer.name)).toBe('review')
    expect(skillSlotOf(summarizer.name)).toBe('summarize')
    expect(skillSlotOf(explainer.name)).toBe('explain')
    expect(skillSlotOf(planner.name)).toBe('planner')
  })
})

describe('skillBindings', () => {
  const withSkills = (): ReturnType<typeof resolveSkills> => {
    const root = project()
    write(root, 'krudo/skills/ship-it/SKILL.md', skillFile('ship-it'))
    write(root, 'krudo/skills/broken/SKILL.md', 'no frontmatter')
    return resolveSkills({ root, userHome: nowhere(root) })
  }

  it('a binding that names a skill gives its slot, its skill and where the skill resolved', () => {
    const result = skillBindings({ planner: 'krudo-done', review: 'ship-it' }, withSkills())
    expect(result.findings).toEqual([])
    expect(result.bindings).toEqual([
      { slot: 'review', skill: 'ship-it', source: 'repo', path: 'krudo/skills/ship-it/SKILL.md' },
      { slot: 'planner', skill: 'krudo-done', source: 'built-in', path: undefined }
    ])
  })

  it('no skills in the config binds nothing', () => {
    expect(skillBindings(undefined, withSkills())).toEqual({ findings: [], bindings: [] })
  })

  it('a binding that names no skill is a finding at krudo.config.ts', () => {
    const index = withSkills()
    const finding = (skill: string) => ({
      kind: 'binding',
      path: 'krudo.config.ts',
      slot: 'review',
      skill,
      reason: `skills.review names "${skill}", which resolves to no skill`
    })
    expect(skillBindings({ review: 'no-such-skill' }, index).findings).toEqual([finding('no-such-skill')])
    // A file that is not a skill does not answer its name.
    expect(skillBindings({ review: 'broken' }, index).findings).toEqual([finding('broken')])
  })

  it('a slot outside the five, a name that is not a word, and a skills field that is not a mapping are each a finding', () => {
    const index = withSkills()
    const at = 'krudo.config.ts'

    expect(skillBindings({ build: 'ship-it' } as unknown as SkillBindings, index).findings).toEqual([
      { kind: 'config', path: at, reason: 'skills.build is not a slot (review, design, planner, summarize, explain)' }
    ])
    expect(skillBindings({ review: '' } as unknown as SkillBindings, index).findings).toEqual([
      { kind: 'config', path: at, reason: 'skills.review must be a skill name' }
    ])
    expect(skillBindings({ review: 42 } as unknown as SkillBindings, index).findings).toEqual([
      { kind: 'config', path: at, reason: 'skills.review must be a skill name' }
    ])
    expect(skillBindings(['ship-it'] as unknown as SkillBindings, index).findings).toEqual([
      { kind: 'config', path: at, reason: 'skills must map a slot to a skill name' }
    ])
  })
})

// ---------------------------------------------------------------------------
// The text a bound skill adds to a role (S5)
// ---------------------------------------------------------------------------

describe('withSkill', () => {
  it('puts the skill under its own heading after the instructions, its body as skill show prints it', () => {
    const read = readSkill(skillFile('ship-it', 'Use before a release.', 'Ship only what is green.'), {
      source: 'repo',
      path: 'krudo/skills/ship-it/SKILL.md',
      folder: 'ship-it'
    })
    if (!read.ok) throw new Error(read.reason)
    expect(withSkill('You are the Referee.', read.skill)).toBe(
      'You are the Referee.\n\n### Skill: ship-it\n\nShip only what is green.'
    )
  })
})

describe('boundSkill', () => {
  it('gives the Referee the skill bound to review; a role with no slot, or a binding that names no skill, gets none', () => {
    const root = project()
    write(root, 'krudo/skills/ship-it/SKILL.md', skillFile('ship-it'))
    vi.stubEnv('KRUDO_SKILLS_HOME', nowhere(root))

    expect(boundSkill({ planner: 'krudo-done', review: 'ship-it' }, 'referee', root)?.name).toBe('ship-it')
    expect(boundSkill({ review: 'ship-it' }, 'analyst', root)).toBeUndefined()
    expect(boundSkill({ planner: 'ship-it' }, 'referee', root)).toBeUndefined()
    expect(boundSkill({ review: 'no-such-skill' }, 'referee', root)).toBeUndefined()
    expect(boundSkill(undefined, 'referee', root)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// A user root that was moved one folder too high
// ---------------------------------------------------------------------------

describe('skillsHomeTooHigh', () => {
  /** A folder that holds skill folders directly. */
  const skillsIn = (dir: string, ...names: ReadonlyArray<string>): string => {
    for (const name of names) write(dir, `${name}/SKILL.md`, skillFile(name))
    return dir
  }

  it('says nothing when the variable is unset, when the root holds skills itself, or when it is empty', () => {
    vi.stubEnv('KRUDO_SKILLS_HOME', '')
    expect(skillsHomeTooHigh()).toBeUndefined()

    const holds = skillsIn(scratch(), 'mine', 'yours')
    vi.stubEnv('KRUDO_SKILLS_HOME', holds)
    expect(skillsHomeTooHigh()).toBeUndefined()

    const empty = scratch()
    vi.stubEnv('KRUDO_SKILLS_HOME', empty)
    expect(skillsHomeTooHigh()).toBeUndefined()
    vi.stubEnv('KRUDO_SKILLS_HOME', join(empty, 'not-there'))
    expect(skillsHomeTooHigh()).toBeUndefined()
  })

  it('names the folder that holds the skills when KRUDO_SKILLS_HOME names the folder above it', () => {
    const above = scratch()
    skillsIn(join(above, 'skills'), 'mine', 'yours')
    vi.stubEnv('KRUDO_SKILLS_HOME', above)

    expect(skillsHomeTooHigh()).toEqual({ home: above, skills: join(above, 'skills'), held: 2 })
  })

  it('finds the skills one folder down, whatever that folder is called', () => {
    const above = scratch()
    skillsIn(join(above, 'nested'), 'mine')
    vi.stubEnv('KRUDO_SKILLS_HOME', above)

    expect(skillsHomeTooHigh()).toEqual({ home: above, skills: join(above, 'nested'), held: 1 })
  })
})
