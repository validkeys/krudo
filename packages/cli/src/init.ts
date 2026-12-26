import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Command, UsageError, err, out, runEffect } from './command.js'
import { claudeHooks, mergeSettings } from './hooks.js'
import { detectHosts, hostByName, hostNames, type HostName } from './hosts.js'
import { POINTER_BEGIN, POINTER_END, pointerBlock, projectRulesTemplate, upsertBlock } from './projectrules.js'
import { skills } from './skills.js'
import { relativeTo, resolveWorkspace } from './workspace.js'

/**
 * The action taken for one file written (or not written) by init.
 * `manual` marks a host file krudo cannot write; it prints the entry instead.
 */
type InitAction = 'created' | 'skipped' | 'updated' | 'manual'

/** What `krudo setup init` adds to the repository's `.gitignore` (§11): a design and a change are local records, never committed. */
const ignoreComment = '# krudo: a design or a change is a local record of who agreed what; it is never committed'
const krudoIgnores: ReadonlyArray<string> = ['**/krudo/designs/', '**/krudo/changes/']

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
  help: `krudo setup init: install the skills, scaffold project rules, and configure agent hooks

Writes six kinds of file, each path relative to the krudo root:

  Skills          .agents/skills/<name>/SKILL.md
                  Nine skills: krudo-done, krudo-brief, krudo-goalposts,
                  krudo-build, krudo-rule-lint, krudo-evidence, krudo-design,
                  krudo-review, krudo-inbox.
                  Every agent host that looks in .agents/skills reads them.
  Ignore          .gitignore at the krudo root gains **/krudo/designs/ and
                  **/krudo/changes/: a design and a change are local records
                  of who agreed what, never committed. The other lines of the
                  file are kept as they are, and only the lines it lacks are
                  added. Owned by krudo — updated when the text changes.

  Project rules   krudo/AGENTS.md at the krudo root. Written once and never
                  touched again, so the project can fill in its own content.

  krudo note      AGENTS.md at the krudo root, with a managed block that says
                  what krudo is and where to start, then names krudo/AGENTS.md
                  and says to read it before writing tests.
                  CLAUDE.md gets the same block when the project has one,
                  because Claude Code reads AGENTS.md only when there is none.
                  Created when absent; the block is kept up to date on each run.

  MCP entry       One file per agent host the project already uses:
                    Claude Code   .mcp.json
                    opencode      opencode.json
                    Pi            .pi/mcp.json
                    Cursor        .cursor/mcp.json
                    Gemini CLI    .gemini/settings.json
                  Each gets a "krudo" server that runs "npx --no-install
                  krudo daemon mcp". Other servers in the file are kept.
                  A host counts as present when the project has one of its
                  files, or when krudo setup init runs inside it. When none is
                  found, Claude Code is written. Codex keeps its servers in
                  TOML, so krudo prints the entry for it and writes nothing.

  Hooks           .claude/settings.json (with --hooks). The Claude Code stop
                  hook runs krudo done and blocks Claude when it is not done.

Scope: the repository is one unit, and the krudo root is its root, or the
nearest directory upward that uses krudo. --root names the krudo root, as a
path relative to the current directory.

Running again is safe. Skills are updated only when the text changes. Project
rules are never overwritten. The krudo note is replaced in place. Each MCP
entry is added or updated, other servers kept.

Usage:
  krudo setup init [--root <dir>] [--agent <host>[,<host>...]] [--hooks] [--dry-run] [--json]

Options:
  --root <dir>    The krudo root. Default: found upward from the current directory
  --agent <host>  Write the MCP entry for these hosts and no others:
                  ${hostNames()}
                  Repeat the flag or separate names with commas.
  --hooks        Also write the Claude Code stop hook into .claude/settings.json
  --dry-run      Report what would be written and write nothing
  --json         Print JSON instead of text:
                  { skills, projectRules, pointer, claudeMd, mcp, agentHosts, hooks, gitignore }
  -h, --help     Show this help

Exit codes: 0 on success, 1 when a write failed or the hooks could not be merged, 2 for a usage error.

Example:
  $ krudo setup init
  created  .agents/skills/krudo-done/SKILL.md
  created  .agents/skills/krudo-brief/SKILL.md
  created  .agents/skills/krudo-goalposts/SKILL.md
  created  .agents/skills/krudo-build/SKILL.md
  created  .agents/skills/krudo-rule-lint/SKILL.md
  created  .agents/skills/krudo-evidence/SKILL.md
  created  .agents/skills/krudo-design/SKILL.md
  created  .agents/skills/krudo-review/SKILL.md
  created  .agents/skills/krudo-inbox/SKILL.md
  created  krudo/AGENTS.md
  created  AGENTS.md
  created  .mcp.json
  updated  .gitignore

  $ krudo setup init --hooks
  skipped  .agents/skills/krudo-done/SKILL.md
  skipped  .agents/skills/krudo-brief/SKILL.md
  skipped  .agents/skills/krudo-goalposts/SKILL.md
  skipped  .agents/skills/krudo-build/SKILL.md
  skipped  .agents/skills/krudo-rule-lint/SKILL.md
  skipped  .agents/skills/krudo-evidence/SKILL.md
  skipped  .agents/skills/krudo-design/SKILL.md
  skipped  .agents/skills/krudo-review/SKILL.md
  skipped  .agents/skills/krudo-inbox/SKILL.md
  skipped  krudo/AGENTS.md
  skipped  AGENTS.md
  skipped  .mcp.json
  skipped  .gitignore
  created  .claude/settings.json`,

  main: async (args, cwd) => {
    // Parse the flags init adds on top of the shared set. It takes no positional:
    // the krudo root is found from the current directory, or named with --root.
    let rootArg: string | undefined
    let hooks = false
    let dryRun = false
    let json = false
    const forced: HostName[] = []

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--hooks') {
        hooks = true
      } else if (arg === '--dry-run') {
        dryRun = true
      } else if (arg === '--json') {
        json = true
      } else if (arg === '--agent') {
        const value = args[++i]
        if (!value) throw new UsageError({ message: '--agent requires a value' })
        // Several flags or one comma-separated list both name several hosts.
        for (const name of value.split(',').map((part) => part.trim())) {
          const host = hostByName(name)
          if (host === undefined) {
            throw new UsageError({ message: `unknown agent host "${name}"; known hosts: ${hostNames()}` })
          }
          forced.push(host.name)
        }
      } else if (arg === '--root') {
        rootArg = args[++i]
        if (!rootArg) throw new UsageError({ message: '--root requires a value' })
      } else if (arg === '-h' || arg === '--help') {
        out(init.help)
        return 0
      } else if (arg.startsWith('-')) throw new UsageError({ message: `unknown option: ${arg}` })
      else
        throw new UsageError({
          message: `init takes no positional argument ("${arg}"); the krudo root is found from the current directory, or named with --root`
        })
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
    // One file, at the krudo root: the repository is one unit. Written once,
    // so the project fills in its own content and a later run never touches it.
    const rulesAbs = join(root, 'krudo', 'AGENTS.md')
    const rulesRel = relativeTo(root, rulesAbs)
    let projectRulesEntry: InitEntry
    if (dryRun) {
      projectRulesEntry = { path: rulesRel, action: existsSync(rulesAbs) ? 'skipped' : 'created' }
    } else {
      projectRulesEntry = {
        path: rulesRel,
        action: writeOnce(rulesAbs, projectRulesTemplate(workspace.packages[0]!.name))
      }
    }
    const projectRulesEntries: InitEntry[] = [projectRulesEntry]

    // --- Pointer ---
    const pointerAbs = join(root, 'AGENTS.md')
    const pointerRel = relativeTo(root, pointerAbs)
    const block = pointerBlock([rulesRel])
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

    // --- CLAUDE.md ---
    // Claude Code reads AGENTS.md only where there is no CLAUDE.md, so a
    // project that has one needs the same block there. When one is a link to
    // the other, the write above already reached it.
    const claudeAbs = join(root, 'CLAUDE.md')
    const claudeRel = relativeTo(root, claudeAbs)
    let claudeEntry: InitEntry | undefined
    const sameFile =
      existsSync(pointerAbs) && existsSync(claudeAbs) && realpathSync(pointerAbs) === realpathSync(claudeAbs)
    if (existsSync(claudeAbs) && !sameFile) {
      const existing = readFileSync(claudeAbs, 'utf8')
      const updated = upsertBlock(existing, block)
      const action: InitAction = updated === existing ? 'skipped' : 'updated'
      if (!dryRun && action !== 'skipped') writeFileSync(claudeAbs, updated, 'utf8')
      claudeEntry = { path: claudeRel, action }
    }

    // --- Stale note at the repository top ---
    // When the krudo root sits deeper than the repository root, an init run
    // from before the one-root rule may have left its managed note at the top.
    // New sessions read that note and may look in the wrong place. Say so, and
    // never touch the file.
    {
      const repoTop = (() => {
        try {
          return realpathSync(
            execSync('git rev-parse --show-toplevel', {
              cwd,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore']
            }).trim()
          )
        } catch {
          return undefined
        }
      })()
      if (repoTop !== undefined && repoTop !== root) {
        const topAgents = join(repoTop, 'AGENTS.md')
        if (existsSync(topAgents) && readFileSync(topAgents, 'utf8').includes(POINTER_BEGIN)) {
          err(
            `krudo setup init: an old krudo note sits in ${relativeTo(root, topAgents)}, but the krudo root is ${relativeTo(repoTop, root)}. Update or remove that note by hand; krudo left it alone.`
          )
        }
      }
    }

    // --- MCP entry, one per agent host ---
    // `--agent` names the hosts. Otherwise krudo writes for every host the
    // project already uses, and for Claude Code when it cannot tell.
    const detected = detectHosts(root)
    const selected: ReadonlyArray<HostName> =
      forced.length > 0 ? forced : detected.length > 0 ? detected : ['claude-code']
    const mcpEntries: InitEntry[] = []
    const failures: string[] = []
    for (const name of selected) {
      const host = hostByName(name)!
      if (host.mcpFile === undefined) {
        const manual = host.manual!
        mcpEntries.push({ path: manual.path, action: 'manual' })
        err(`krudo setup init: ${manual.note}`)
        continue
      }
      const { path: abs, merge } = host.mcpFile(root)
      const rel = relativeTo(root, abs)
      const existing = existsSync(abs) ? readFileSync(abs, 'utf8') : undefined
      const result = merge(existing)
      if ('reason' in result) {
        failures.push(result.reason)
        continue
      }
      const action: InitAction = existing === undefined ? 'created' : result.text === existing ? 'skipped' : 'updated'
      if (!dryRun && action !== 'skipped') {
        mkdirSync(abs.slice(0, abs.lastIndexOf('/')), { recursive: true })
        writeFileSync(abs, result.text, 'utf8')
      }
      mcpEntries.push({ path: rel, action })
    }
    if (failures.length > 0) {
      for (const failure of failures) err(`krudo setup init: ${failure}`)
      return 1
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
          err(`krudo setup init: ${result.reason}`)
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

    // --- The ignore of krudo's own records (§11): a design and a change are local records of who agreed what ---
    const ignoreAbs = join(root, '.gitignore')
    const ignoreText = existsSync(ignoreAbs) ? readFileSync(ignoreAbs, 'utf8') : undefined
    const ignoreLines = new Set((ignoreText ?? '').split('\n'))
    // Only the lines the file lacks are added; the comment comes with a fresh block and never twice.
    const missing = krudoIgnores.filter((line) => !ignoreLines.has(line))
    let ignoreEntry: InitEntry
    if (ignoreText !== undefined && missing.length === 0) {
      ignoreEntry = { path: relativeTo(root, ignoreAbs), action: 'skipped' }
    } else {
      // Beside what the file holds: nothing of the repository's own is touched.
      const had = ignoreText === undefined ? '' : ignoreText.endsWith('\n') ? ignoreText : `${ignoreText}\n`
      // A comment krudo wrote before, in the words of an earlier version, is the block's comment still.
      const commented = [...ignoreLines].some((line) => line.startsWith('# krudo:'))
      const comment = commented ? '' : `${ignoreText === undefined ? '' : '\n'}${ignoreComment}\n`
      if (!dryRun) writeFileSync(ignoreAbs, `${had}${comment}${missing.join('\n')}\n`, 'utf8')
      ignoreEntry = { path: relativeTo(root, ignoreAbs), action: ignoreText === undefined ? 'created' : 'updated' }
    }

    // --- Output ---
    if (json) {
      out(
        JSON.stringify(
          {
            skills: skillEntries,
            projectRules: projectRulesEntries,
            pointer: pointerEntry,
            claudeMd: claudeEntry ?? null,
            // The Claude Code entry on its own, for callers written before krudo
            // wrote for more than one host.
            mcp: mcpEntries.find((entry) => entry.path === '.mcp.json') ?? null,
            agentHosts: mcpEntries,
            hooks: hooksEntry ?? null,
            gitignore: ignoreEntry
          },
          null,
          2
        )
      )
    } else {
      const all: InitEntry[] = [...skillEntries, ...projectRulesEntries, pointerEntry]
      if (claudeEntry) all.push(claudeEntry)
      all.push(...mcpEntries)
      if (hooksEntry) all.push(hooksEntry)
      all.push(ignoreEntry)
      for (const entry of all) {
        out(`${entry.action.padEnd(8)} ${entry.path}`)
      }
      // A host loads tools when a session opens, so one that is already open
      // does not get them.
      if (mcpEntries.some((entry) => entry.action !== 'skipped')) {
        out('')
        out('Start a new session in your agent host for it to load the krudo tools.')
      }
    }
    return 0
  }
}
