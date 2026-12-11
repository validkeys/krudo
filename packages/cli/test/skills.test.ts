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
  it('holds exactly one skill today, named krudo-done', () => {
    expect(skills).toHaveLength(1)
    expect(skills[0]!.name).toBe('krudo-done')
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
    for (const s of skills) {
      // Find all `krudo <word>` occurrences in the skill text
      const matches = [...s.text.matchAll(/`krudo (\w[\w-]*)`/g)]
      for (const match of matches) {
        const commandName = match[1]!
        expect(
          registeredNames.has(commandName),
          `skill "${s.name}" names unregistered command "krudo ${commandName}"`
        ).toBe(true)
      }
    }
  })
})
