import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readRoster, rosterLintVerb, rosterListVerb } from '../src/roster.js'
import type { VerbResult } from '../src/verb.js'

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
    expect(roster.invalid[0]!.path).toBe('krudo/agents/Shipper.md')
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
    expect(roster.invalid.map((i) => i.path)).toEqual([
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
    expect(roster.invalid.map((i) => i.path)).toEqual([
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

  it('a roster folder reached through a symlink shows the same relative paths', () => {
    const root = scratch()
    write(root, 'krudo/agents/pilot.md', agentFile('pilot'))
    const link = join(root, 'link')
    symlinkSync(root, link, 'dir')
    try {
      // The same folder, reached through the link: the file is named relative
      // to the root, as reading the folder without the link names it.
      const throughLink = readRoster(root, { roster: join(link, 'krudo', 'agents') })
      expect(throughLink.agents.map((a) => a.file)).toEqual(['krudo/agents/pilot.md'])
      expect(throughLink.agents.map((a) => a.file)).toEqual(readRoster(root).agents.map((a) => a.file))
    } finally {
      // The link goes before the afterEach rmSync, so the scratch root is
      // cleaned up as files and folders, not through the link.
      rmSync(link)
    }
  })

  it('sorts the agents by name and the invalid by file', () => {
    const root = scratch()
    write(root, 'krudo/agents/zebra.md', agentFile('zebra'))
    write(root, 'krudo/agents/alpha.md', agentFile('alpha'))
    write(root, 'krudo/agents/Bad.md', agentFile('Bad'))
    const roster = readRoster(root)
    expect(roster.agents.map((a) => a.name)).toEqual(['alpha', 'zebra'])
    expect(roster.invalid.map((i) => i.path)).toEqual(['krudo/agents/Bad.md'])
  })
})

// ---------------------------------------------------------------------------
// agents list — the roster on one screen (R3, decision 104)
// ---------------------------------------------------------------------------

const runVerb = async <R>(
  verb: { readonly run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<R>> },
  root: string,
  args: ReadonlyArray<string> = []
): Promise<VerbResult<R>> => verb.run(args, root)

describe('agents list', () => {
  it('answers every agent with its fields, and the invalid files', async () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper'))
    write(
      root,
      'krudo/agents/pilot.md',
      agentFile('pilot', ['description: Flies the releases.', 'runner: headless-agent'])
    )
    write(root, 'krudo/agents/Bad.md', agentFile('Bad'))
    const answer = await runVerb(rosterListVerb, root)
    expect(answer.exit).toBe(0)
    expect(answer.result.agents.map((a: { name: string }) => a.name)).toEqual(['pilot', 'shipper'])
    expect(answer.result.agents[0]).toMatchObject({ runner: 'headless-agent' })
    expect(answer.result.invalid.map((i: { path: string }) => i.path)).toEqual(['krudo/agents/Bad.md'])
    expect(answer.result.next).toContain('agents lint')
    expect(answer.result.report).toBe('')
  })

  it('answers an empty roster with exit 0 and how to add an agent without code', async () => {
    const root = scratch()
    const answer = await runVerb(rosterListVerb, root)
    expect(answer.exit).toBe(0)
    expect(answer.result.agents).toEqual([])
    expect(answer.result.next).toContain('krudo/agents')
  })

  it('names the folder designs.roster names, in the empty-roster text and next', async () => {
    const root = scratch()
    write(root, 'package.json', '{"name":"@test/roster-config","type":"module"}\n')
    write(root, 'krudo.config.ts', "export default { runners: [], designs: { roster: 'docs/agents' } }\n")
    const answer = await runVerb(rosterListVerb, root, ['--root', root])
    expect(answer.exit).toBe(0)
    expect(answer.text).toContain('docs/agents/<name>.md')
    expect(answer.text).not.toContain('krudo/agents')
    expect(answer.result.next).toContain('docs/agents/<name>.md')
    expect(answer.result.next).not.toContain('krudo/agents')
  })

  it('takes --root and refuses a missing one with exit 2', async () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper'))
    const answer = await runVerb(rosterListVerb, root, ['--root', root])
    expect(answer.exit).toBe(0)
    expect(answer.result.agents).toHaveLength(1)
    const bad = await runVerb(rosterListVerb, root, ['--root', join(root, 'nowhere')])
    expect(bad.exit).toBe(2)
    const help = await runVerb(rosterListVerb, root, ['--help'])
    expect(help.exit).toBe(0)
    expect(String(help.text)).toContain('No model is called')
  })
})

// ---------------------------------------------------------------------------
// agents lint — the only gate (R2, decision 103)
// ---------------------------------------------------------------------------

describe('agents lint', () => {
  it('says the roster is empty when no agent file is there', async () => {
    const root = scratch()
    const answer = await runVerb(rosterLintVerb, root)
    expect(answer.exit).toBe(0)
    expect(answer.text).toBe(
      'The agents list is empty: nothing to lint.\n\nAdd the first: krudo/agents/<name>.md — no code, description required.'
    )
    expect(answer.result.next).toBe('Add the first: krudo/agents/<name>.md')
  })

  it('refuses a missing description', async () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper', ['model: claude-sonnet-4-5']))
    const answer = await runVerb(rosterLintVerb, root)
    expect(answer.exit).toBe(1)
    expect(answer.result.findings).toEqual([
      {
        file: 'krudo/agents/shipper.md',
        check: 'description',
        text: 'the frontmatter has no description — add description: <what this agent does>'
      }
    ])
  })

  it('refuses a bad glob: blank, or one no path can ever match', async () => {
    const root = scratch()
    write(
      root,
      'krudo/agents/shipper.md',
      agentFile('shipper', ['description: Ships.', 'permissions:', '  edit:', '    - ""', '  read:', '    - "src/**"'])
    )
    const answer = await runVerb(rosterLintVerb, root)
    expect(answer.exit).toBe(1)
    expect(answer.result.findings).toEqual([
      { file: 'krudo/agents/shipper.md', check: 'glob', text: 'the edit glob "" is empty' }
    ])
  })

  it('refuses an unresolved skill, naming the roots it was sought in', async () => {
    const root = scratch()
    write(root, 'krudo/agents/shipper.md', agentFile('shipper', ['description: Ships.', 'skills:', '  - nowhere']))
    const answer = await runVerb(rosterLintVerb, root)
    expect(answer.exit).toBe(1)
    expect(answer.result.findings).toHaveLength(1)
    expect(answer.result.findings[0]!.check).toBe('skill')
    expect(answer.result.findings[0]!.text).toContain('nowhere')
  })

  it('accepts a skill that resolves in any root, and a permissions shape it can read', async () => {
    const root = scratch()
    write(
      root,
      'krudo/skills/ship-it/SKILL.md',
      ['---', 'name: ship-it', 'description: Ship it well.', '---', '', 'Do it.'].join('\n')
    )
    write(
      root,
      'krudo/agents/shipper.md',
      agentFile('shipper', [
        'description: Ships.',
        'permissions:',
        '  read:',
        '    - "src/**"',
        '  edit:',
        '    - "src/cart/**"',
        'skills:',
        '  - ship-it'
      ])
    )
    const answer = await runVerb(rosterLintVerb, root)
    expect(answer.exit).toBe(0)
    expect(answer.result.findings).toEqual([])
    expect(answer.result.next).toContain('clean')
  })

  it('reports an invalid file and exits 1, and still reports the valid agents findings', async () => {
    const root = scratch()
    write(root, 'krudo/agents/broken.md', 'not an agent\n')
    write(root, 'krudo/agents/shipper.md', agentFile('shipper', ['model: claude-sonnet-4-5']))
    const answer = await runVerb(rosterLintVerb, root)
    expect(answer.exit).toBe(1)
    expect(answer.result.invalid.map((i: { path: string }) => i.path)).toEqual(['krudo/agents/broken.md'])
    expect(answer.result.findings).toEqual([
      {
        file: 'krudo/agents/shipper.md',
        check: 'description',
        text: 'the frontmatter has no description — add description: <what this agent does>'
      }
    ])
  })

  it('exits 0 on an empty roster and 2 on a usage error', async () => {
    const root = scratch()
    const clean = await runVerb(rosterLintVerb, root)
    expect(clean.exit).toBe(0)
    const bad = await runVerb(rosterLintVerb, root, ['--root', join(root, 'nowhere')])
    expect(bad.exit).toBe(2)
  })
})
