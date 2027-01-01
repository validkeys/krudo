import { describe, it, expect } from 'vitest'
import { skills, skill } from '../src/skills.js'
import { renderRules, builderRules } from '@krudo/agents'
import { commands } from '../src/index.js'

describe('skill()', () => {
  it('the text starts with frontmatter that has a name and a description', () => {
    const text = skill('my-skill', 'Use when you need my skill.', 'body here')
    expect(text).toMatch(/^---\n/)
    expect(text).toMatch(/name: my-skill/)
    expect(text).toMatch(/description: Use when you need my skill\./)
    expect(text).toMatch(/---/)
  })

  it('the first line of the body names krudo/AGENTS.md', () => {
    const text = skill('my-skill', 'desc', 'extra body')
    // After frontmatter, the body starts; it must reference krudo/AGENTS.md
    const afterFrontmatter = text.split('---\n').slice(2).join('---\n')
    const firstContentLine = afterFrontmatter.trim().split('\n')[0]!
    expect(firstContentLine).toContain('krudo/AGENTS.md')
  })

  it('the text contains renderRules(builderRules) exactly', () => {
    const text = skill('my-skill', 'desc', 'extra body')
    expect(text).toContain(renderRules(builderRules))
  })
})

describe('skills', () => {
  it('holds exactly nine skills: krudo-done, krudo-brief, krudo-goalposts, krudo-build, krudo-rule-lint, krudo-evidence, krudo-design, krudo-review and krudo-inbox', () => {
    expect(skills.map((s) => s.name)).toEqual([
      'krudo-done',
      'krudo-brief',
      'krudo-goalposts',
      'krudo-build',
      'krudo-rule-lint',
      'krudo-evidence',
      'krudo-design',
      'krudo-review',
      'krudo-inbox'
    ])
  })

  it('the krudo-evidence skill names the four evidence questions and recall search, says none calls a model, and how to read an unverified answer', () => {
    const evidence = skills.find((shipped) => shipped.name === 'krudo-evidence')!
    for (const word of [
      'krudo evidence callers',
      'krudo evidence implementations',
      'krudo evidence imports',
      'krudo evidence search',
      'krudo recall search',
      'designs.sources',
      'unverified',
      'never clean',
      'None of them calls a model',
      // The blind run asked for a record's decisions and missed: nothing said its id is the query.
      'search for its id'
    ]) {
      expect(evidence.text, word).toContain(word)
    }
    // The description is what a host reads to decide to load the skill: it says the question in the words a task would use.
    expect(evidence.description).toContain('what was decided before')
    expect(evidence.description).toContain('who calls a symbol')
    expect(evidence.description).toContain('none calls a model')
  })

  it('the krudo-review skill names the verbs an agent may run, the gates, unverified, and tells the agent never to agree or reject for the user (S8)', () => {
    const text = skills.find((shipped) => shipped.name === 'krudo-review')!.text
    for (const word of [
      'krudo change open',
      'krudo change list',
      'krudo change lint',
      'krudo change review',
      'krudo change ask',
      'rules',
      'guard',
      'scope',
      'contract',
      'claims',
      'unverified',
      '--design',
      '--brief',
      '--delivers'
    ]) {
      expect(text, word).toContain(word)
    }
    expect(text).toMatch(/Never call `krudo change agree` or `krudo change reject`[^.]*\./)
  })

  it('the krudo-design skill names every design verb, the four gates, and tells the agent never to agree for the user (S8)', () => {
    const text = skills.find((shipped) => shipped.name === 'krudo-design')!.text
    for (const word of [
      'krudo feature plan',
      'krudo feature list',
      'krudo feature lint',
      'krudo feature agree',
      'krudo feature review',
      'krudo feature import',
      'touched-paths',
      'layers',
      'blast-radius',
      'interfaces',
      'unverified'
    ]) {
      expect(text, word).toContain(word)
    }
    expect(text).toMatch(/Never call `krudo feature agree`[^.]*\./)
  })

  it('the krudo-inbox skill points from the rows to the tools that tell a thing its story', () => {
    const text = skills.find((shipped) => shipped.name === 'krudo-inbox')!.text
    for (const word of ['krudo feature list', 'krudo change list', 'krudo recall search', 'what was decided']) {
      expect(text, word).toContain(word)
    }
    expect(text).not.toContain('before you read any file')
  })

  it('every skill name is lower case with hyphens', () => {
    for (const s of skills) {
      expect(s.name).toMatch(/^[a-z][a-z0-9-]*$/)
    }
  })

  it('every skill name is unique', () => {
    const names = skills.map((s) => s.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('every krudo <word> in every shipped skill names a registered command', () => {
    const registeredNames = new Set(commands.map((c) => c.name))
    // Also accept group names alone (brief, claim, setup, daemon) as valid references
    const validGroups = new Set(['brief', 'claim', 'setup', 'daemon', 'run', 'done'])
    for (const s of skills) {
      // Every `krudo <word>` or `krudo <noun> <verb>` in backticks names a registered command or a group.
      const matches = [...s.text.matchAll(/`krudo ([a-z][\w-]*(?: [a-z][\w-]*)?)(?: [^`]*)?`/g)]
      for (const match of matches) {
        const commandName = match[1]!
        expect(
          registeredNames.has(commandName) || validGroups.has(commandName),
          `skill "${s.name}" names unregistered command "krudo ${commandName}"`
        ).toBe(true)
      }
    }
  })

  it('the krudo-rule-lint skill says when to lint, how to read the coverage line, and never to touch the rules file', () => {
    const lint = skills.find((s) => s.name === 'krudo-rule-lint')!
    expect(lint).toBeDefined()
    expect(lint.text).toContain('krudo rule lint')
    expect(lint.description).toMatch(/architecture/i)
    // Reads the coverage line; an unverified file is never clean.
    expect(lint.text).toContain('coverage')
    expect(lint.text).toMatch(/unverified/i)
    expect(lint.text).toMatch(/never clean/i)
    // Fixes the code, not the rule.
    expect(lint.text).toMatch(/never edit .*rules/i)
    // Only the user changes the rules.
    expect(lint.text).toMatch(/only the user/i)
  })

  it('the krudo-brief skill text says only the user agrees, and names krudo brief, krudo answer and krudo agree', () => {
    const briefSkill = skills.find((s) => s.name === 'krudo-brief')!
    expect(briefSkill).toBeDefined()
    expect(briefSkill.text).toContain('krudo brief')
    expect(briefSkill.text).toContain('krudo brief answer')
    expect(briefSkill.text).toContain('krudo brief agree')
    // Says only the user agrees.
    expect(briefSkill.text).toMatch(/only the user/i)
    // Hands an in-flight brief to the goalposts skill instead of reopening it.
    expect(briefSkill.text).toContain('krudo-goalposts')
    expect(briefSkill.text).toContain('krudo brief list')
    // Relays one question at a time, through the harness's question UI when there is one.
    expect(briefSkill.text).toContain('built-in question UI')
    expect(briefSkill.text).toContain('One question at a time')
    // Covers new features, bug fixes and changes (not only building).
    expect(briefSkill.description).toMatch(/feature/i)
    expect(briefSkill.description).toMatch(/bug fix/i)
  })

  it('the krudo-brief skill routes move-only work through --kind refactor', () => {
    const briefSkill = skills.find((s) => s.name === 'krudo-brief')!
    expect(briefSkill).toBeDefined()
    // The body names the flag and the no-Analyst gate for a pure refactor.
    expect(briefSkill.text).toContain('--kind refactor')
    expect(briefSkill.text).toContain('No Analyst runs')
    expect(briefSkill.text).toContain('the existing suite staying green')
    expect(briefSkill.text).toContain('krudo brief generate')
    // The description routes refactor work to the skill too.
    expect(briefSkill.description).toMatch(/refactor/i)
  })

  it('the krudo-goalposts skill text names krudo generate and krudo agree, and says only the user approves', () => {
    const goalposts = skills.find((s) => s.name === 'krudo-goalposts')!
    expect(goalposts).toBeDefined()
    expect(goalposts.text).toContain('krudo brief generate')
    expect(goalposts.text).toContain('krudo brief agree')
    expect(goalposts.text).toMatch(/only the user/i)
    // The walkthrough ends in one batch command, not one command per gap.
    expect(goalposts.text).toContain('proposals 1,3 --pass 2,5')
    expect(goalposts.text).toContain('closes every pending gap')
  })

  it('the krudo-build skill text names krudo heal, krudo review and krudo gaps', () => {
    const build = skills.find((s) => s.name === 'krudo-build')!
    expect(build).toBeDefined()
    expect(build.text).toContain('krudo claim heal')
    expect(build.text).toContain('krudo brief review')
    expect(build.text).toContain('krudo claim gaps')
  })
})
