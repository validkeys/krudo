import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Command, UsageError, err, out, runEffect } from './command.js'
import { claudeHooks, mergeMcpConfig, mergeSettings } from './hooks.js'
import { POINTER_BEGIN, POINTER_END, pointerBlock, projectRulesTemplate, upsertBlock } from './projectrules.js'
import { skills } from './skills.js'
import { relativeTo, resolveWorkspace } from './workspace.js'

/** The action taken for one file written (or not written) by init. */
type InitAction = 'created' | 'skipped' | 'updated'

interface InitEntry {
  readonly path: string
  readonly action: InitAction
}

/** Returns `created` after writing, or `skipped` when the file already has the same text. */
const write = (abs: string, text: string): InitAction => {
  if (existsSync(abs)) {
    const existing = readFileSync(abs, 'utf8')
    if (existing === text) return 'skipped'
    writeFileSync(abs, text, 'utf8')
    return 'updated'
  }
  mkdirSync(abs.slice(0, abs.lastIndexOf('/')), { recursive: true })
  writeFileSync(abs, text, 'utf8')
  return 'created'
}

/** Returns `created` after writing, or `skipped` when the file already exists (project-owned). */
const writeOnce = (abs: string, text: string): InitAction => {
  if (existsSync(abs)) return 'skipped'
  mkdirSync(abs.slice(0, abs.lastIndexOf('/')), { recursive: true })
  writeFileSync(abs, text, 'utf8')
  return 'created'
}

export const init: Command = {
  name: 'init',
  summary: 'Install the skills and scaffold project rules for each agent host',
  help: `krudo init: install the skills, scaffold project rules, and configure agent hooks

Writes four kinds of file, each path relative to the workspace root:

  Skills          .agents/skills/<name>/SKILL.md
                  Four skills: krudo-done, krudo-brief, krudo-goalposts, krudo-build.
                  Owned by krudo — updated when the text changes.

  Project rules   krudo/AGENTS.md in each package in scope that has a krudo
                  folder or a krudo.config.ts. Written once and never touched
                  again, so the project can fill in its own content.

  Pointer         Root AGENTS.md, with a managed block that lists every
                  krudo/AGENTS.md and says to read it before writing tests.
                  Created when absent; the block is kept up to date on each run.

  MCP entry       .mcp.json at the root. Adds a "krudo" server entry that runs
                  "npx --no-install krudo mcp". Other servers already in the
                  file are kept. Claude Code reads this file to start the MCP
                  server over stdio.

  Hooks           .claude/settings.json (with --hooks). The Claude Code stop
                  hook runs krudo done and blocks Claude when it is not done.

Running again is safe. Skills are updated only when the text changes. Project
rules are never overwritten. The pointer block is replaced in place. The MCP
entry is added or updated, other servers kept.

Usage:
  krudo init [--root <dir>] [--hooks] [--dry-run] [--json]

Options:
  --root <dir>   The workspace root. Default: found upward from the current directory
  --hooks        Also write the Claude Code stop hook into .claude/settings.json
  --dry-run      Report what would be written and write nothing
  --json         Print JSON instead of text: { skills, projectRules, pointer, mcp, hooks }
  -h, --help     Show this help

Exit codes: 0 on success, 1 when a write failed or the hooks could not be merged, 2 for a usage error.

Example:
  $ krudo init
  created  .agents/skills/krudo-done/SKILL.md
  created  .agents/skills/krudo-brief/SKILL.md
  created  .agents/skills/krudo-goalposts/SKILL.md
  created  .agents/skills/krudo-build/SKILL.md
  created  packages/cart/krudo/AGENTS.md
  created  AGENTS.md
  created  .mcp.json

  $ krudo init --hooks
  skipped  .agents/skills/krudo-done/SKILL.md
  skipped  .agents/skills/krudo-brief/SKILL.md
  skipped  .agents/skills/krudo-goalposts/SKILL.md
  skipped  .agents/skills/krudo-build/SKILL.md
  skipped  packages/cart/krudo/AGENTS.md
  skipped  AGENTS.md
  skipped  .mcp.json
  created  .claude/settings.json

Each package path is relative to the current directory.`,

  main: async (args, cwd) => {
    // Parse the flags init adds on top of the shared set.
    const positionals: string[] = []
    let rootArg: string | undefined
    let hooks = false
    let dryRun = false
    let json = false

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--hooks') {
        hooks = true
      } else if (arg === '--dry-run') {
        dryRun = true
      } else if (arg === '--json') {
        json = true
      } else if (arg === '--root') {
        rootArg = args[++i]
        if (!rootArg) throw new UsageError({ message: '--root requires a value' })
      } else if (arg === '-h' || arg === '--help') {
        out(init.help)
        return 0
      } else if (arg.startsWith('-')) throw new UsageError({ message: `unknown option: ${arg}` })
      else positionals.push(arg)
    }

    const workspace = await runEffect(resolveWorkspace({ start: cwd, root: rootArg }))
    const root = workspace.root

    // --- Skills ---
    const skillEntries: InitEntry[] = []
    for (const s of skills) {
      const abs = join(root, '.agents', 'skills', s.name, 'SKILL.md')
      const rel = relativeTo(root, abs)
      if (dryRun) {
        skillEntries.push({ path: rel, action: existsSync(abs) ? 'skipped' : 'created' })
      } else {
        skillEntries.push({ path: rel, action: write(abs, s.text) })
      }
    }

    // --- Project rules ---
    // A package qualifies when it has a krudo/ folder or a krudo.config.ts.
    const qualifiedPackages = workspace.packages.filter(
      (pkg) => existsSync(join(pkg.path, 'krudo')) || existsSync(join(pkg.path, 'krudo.config.ts'))
    )
    const projectRulesEntries: InitEntry[] = []
    const projectRulesPaths: string[] = []
    for (const pkg of qualifiedPackages) {
      const abs = join(pkg.path, 'krudo', 'AGENTS.md')
      const rel = relativeTo(root, abs)
      projectRulesPaths.push(rel)
      if (dryRun) {
        projectRulesEntries.push({ path: rel, action: existsSync(abs) ? 'skipped' : 'created' })
      } else {
        projectRulesEntries.push({ path: rel, action: writeOnce(abs, projectRulesTemplate(pkg.name)) })
      }
    }

    // --- Pointer ---
    const pointerAbs = join(root, 'AGENTS.md')
    const pointerRel = relativeTo(root, pointerAbs)
    const block = pointerBlock(projectRulesPaths)
    let pointerEntry: InitEntry
    if (dryRun) {
      pointerEntry = { path: pointerRel, action: existsSync(pointerAbs) ? 'updated' : 'created' }
    } else {
      const existing = existsSync(pointerAbs) ? readFileSync(pointerAbs, 'utf8') : undefined
      // Check if the block is already present and identical
      if (existing !== undefined && existing.includes(POINTER_BEGIN) && existing.includes(POINTER_END)) {
        // Try upserting and check if it changed
        const updated = upsertBlock(existing, block)
        if (updated === existing) {
          pointerEntry = { path: pointerRel, action: 'skipped' }
        } else {
          writeFileSync(pointerAbs, updated, 'utf8')
          pointerEntry = { path: pointerRel, action: 'updated' }
        }
      } else {
        const newContent = upsertBlock(existing, block)
        writeFileSync(pointerAbs, newContent, 'utf8')
        pointerEntry = { path: pointerRel, action: existing === undefined ? 'created' : 'updated' }
      }
    }

    // --- MCP entry ---
    const mcpAbs = join(root, '.mcp.json')
    const mcpRel = relativeTo(root, mcpAbs)
    let mcpEntry: InitEntry
    if (dryRun) {
      mcpEntry = { path: mcpRel, action: existsSync(mcpAbs) ? 'updated' : 'created' }
    } else {
      const existingMcp = existsSync(mcpAbs) ? readFileSync(mcpAbs, 'utf8') : undefined
      const result = mergeMcpConfig(existingMcp)
      if ('reason' in result) {
        err(`krudo init: ${result.reason}`)
        return 1
      }
      if (existingMcp !== undefined && result.text === existingMcp) {
        mcpEntry = { path: mcpRel, action: 'skipped' }
      } else {
        writeFileSync(mcpAbs, result.text, 'utf8')
        mcpEntry = { path: mcpRel, action: existingMcp === undefined ? 'created' : 'updated' }
      }
    }

    // --- Hooks ---
    let hooksEntry: InitEntry | undefined
    if (hooks) {
      const settingsAbs = join(root, '.claude', 'settings.json')
      const settingsRel = relativeTo(root, settingsAbs)
      if (dryRun) {
        hooksEntry = { path: settingsRel, action: existsSync(settingsAbs) ? 'updated' : 'created' }
      } else {
        const existing = existsSync(settingsAbs) ? readFileSync(settingsAbs, 'utf8') : undefined
        const result = mergeSettings(existing, claudeHooks())
        if ('reason' in result) {
          err(`krudo init: ${result.reason}`)
          return 1
        }
        // Check if anything changed
        if (existing !== undefined && result.text === existing) {
          hooksEntry = { path: settingsRel, action: 'skipped' }
        } else {
          mkdirSync(join(root, '.claude'), { recursive: true })
          writeFileSync(settingsAbs, result.text, 'utf8')
          hooksEntry = { path: settingsRel, action: existing === undefined ? 'created' : 'updated' }
        }
      }
    }

    // --- Output ---
    if (json) {
      out(
        JSON.stringify(
          {
            skills: skillEntries,
            projectRules: projectRulesEntries,
            pointer: pointerEntry,
            mcp: mcpEntry,
            hooks: hooksEntry ?? null
          },
          null,
          2
        )
      )
    } else {
      const all: InitEntry[] = [...skillEntries, ...projectRulesEntries, pointerEntry, mcpEntry]
      if (hooksEntry) all.push(hooksEntry)
      for (const entry of all) {
        out(`${entry.action.padEnd(8)} ${entry.path}`)
      }
    }
    return 0
  }
}
