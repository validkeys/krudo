import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readRoster } from '../src/roster.js'

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-roster-')))
  dirs.push(dir)
  return dir
}

const write = (root: string, path: string, text: string): string => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text, 'utf8')
  return join(root, path)
}

const agentFile = (
  name: string,
  fields: ReadonlyArray<string> = ['description: Ships the cart changes.'],
  body = '# Shipper\n\nEdit the cart, run the claims, hand back a diff.'
): string => ['---', ...fields, '---', '', body, ''].join('\n')

// ---------------------------------------------------------------------------
// readRoster — the agent file (R1, decision 102)
// ---------------------------------------------------------------------------

describe('readRoster', () => {
  it('reads one agent per file: the name from the filename, the frontmatter and the body', () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper'))
    const roster = readRoster(root)
    expect(roster.invalid).toEqual([])
    expect(roster.agents).toHaveLength(1)
    const agent = roster.agents[0]!
    expect(agent.name).toBe('shipper')
    expect(agent.description).toBe('Ships the cart changes.')
    expect(agent.runner).toBe('model')
    expect(agent.model).toBeUndefined()
    expect(agent.permissions).toBeUndefined()
    expect(agent.steps).toEqual([])
    expect(agent.skills).toEqual([])
    expect(agent.body).toContain('Edit the cart, run the claims')
    expect(agent.file).toBe('krudo/agents/shipper.md')
  })

  it('reads the optional fields: model, runner, permissions, steps and skills', () => {
    const root = scratch()
    write(
      root,
      'krudo/agents/shipper.md',
      agentFile('shipper', [
        'description: Ships the cart changes.',
        'model: claude-sonnet-4-5',
        'runner: headless-agent',
        'permissions:',
        '  read:',
        '    - "src/**"',
        '  edit:',
        '    - "src/cart/**"',
        '  tools:',
        '    - shell',
        'steps:',
        '  - Read the task and its paths.',
        '  - Edit only inside the edit globs.',
        'skills:',
        '  - ship-it'
      ])
    )
    const roster = readRoster(root)
    expect(roster.invalid).toEqual([])
    const agent = roster.agents[0]!
    expect(agent.model).toBe('claude-sonnet-4-5')
    expect(agent.runner).toBe('headless-agent')
    expect(agent.permissions).toEqual({
      read: ['src/**'],
      edit: ['src/cart/**'],
      tools: ['shell']
    })
    expect(agent.steps).toEqual(['Read the task and its paths.', 'Edit only inside the edit globs.'])
    expect(agent.skills).toEqual(['ship-it'])
  })

  it('refuses a name that is not lower-case letters, digits and hyphens', () => {
    const root = scratch()
    write(root, 'krudo/agents/Shipper.md', agentFile('Shipper'))
    const roster = readRoster(root)
    expect(roster.agents).toEqual([])
    expect(roster.invalid).toHaveLength(1)
    expect(roster.invalid[0]!.file).toBe('krudo/agents/Shipper.md')
    expect(roster.invalid[0]!.reason).toContain('lower-case')
  })

  it('refuses a file whose frontmatter is not a closed block or is not a mapping, and keeps the valid ones', () => {
    const root = scratch()
    write(root, 'krudo/agents/broken.md', 'no frontmatter here\n')
    write(root, 'krudo/agents/unclosed.md', '---\ndescription: never closed\n')
    write(root, 'krudo/agents/badyaml.md', '---\ndescription: [unclosed\n---\n')
    write(root, 'krudo/agents/shipper.md', agentFile('shipper'))
    const roster = readRoster(root)
    expect(roster.agents.map((a) => a.name)).toEqual(['shipper'])
    expect(roster.invalid.map((i) => i.file)).toEqual([
      'krudo/agents/badyaml.md',
      'krudo/agents/broken.md',
      'krudo/agents/unclosed.md'
    ])
  })

  it('refuses a runner that is neither model nor headless-agent', () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper', ['description: Ships.', 'runner: cron']))
    const roster = readRoster(root)
    expect(roster.agents).toEqual([])
    expect(roster.invalid[0]!.reason).toContain('runner')
  })

  it('refuses permissions, steps or skills that are not the shapes R1 names', () => {
    const root = scratch()
    write(root, 'krudo/agents/perm.md', agentFile('perm', ['description: P.', 'permissions: ["src/**"]']))
    write(root, 'krudo/agents/steps.md', agentFile('steps', ['description: S.', 'steps: "one step"']))
    write(root, 'krudo/agents/skills.md', agentFile('skills', ['description: K.', 'skills: [1, 2]']))
    const roster = readRoster(root)
    expect(roster.agents).toEqual([])
    expect(roster.invalid.map((i) => i.file)).toEqual([
      'krudo/agents/perm.md',
      'krudo/agents/skills.md',
      'krudo/agents/steps.md'
    ])
  })

  it('reads a file with no description (lint owns that refusal, not the store)', () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper', ['model: claude-sonnet-4-5']))
    const roster = readRoster(root)
    expect(roster.invalid).toEqual([])
    expect(roster.agents[0]!.description).toBe('')
    expect(roster.agents[0]!.model).toBe('claude-sonnet-4-5')
  })

  it('answers an empty roster for a missing folder and ignores non-md files', () => {
    const root = scratch()
    expect(readRoster(root)).toEqual({ agents: [], invalid: [] })
    write(root, 'krudo/agents/notes.txt', 'not an agent')
    const roster = readRoster(root)
    expect(roster).toEqual({ agents: [], invalid: [] })
  })

  it('takes the folder from the roster option, relative to the root or absolute', () => {
    const root = scratch()
    write(root, 'team/pilot.md', agentFile('pilot'))
    const roster = readRoster(root, { roster: 'team' })
    expect(roster.agents.map((a) => a.name)).toEqual(['pilot'])

    const other = scratch()
    write(other, 'agents/pilot.md', agentFile('pilot'))
    expect(readRoster(root, { roster: join(other, 'agents') }).agents.map((a) => a.name)).toEqual(['pilot'])
  })

  it('sorts the agents by name and the invalid by file', () => {
    const root = scratch()
    write(root, 'krudo/agents/zebra.md', agentFile('zebra'))
    write(root, 'krudo/agents/alpha.md', agentFile('alpha'))
    write(root, 'krudo/agents/Bad.md', agentFile('Bad'))
    const roster = readRoster(root)
    expect(roster.agents.map((a) => a.name)).toEqual(['alpha', 'zebra'])
    expect(roster.invalid.map((i) => i.file)).toEqual(['krudo/agents/Bad.md'])
  })
})
