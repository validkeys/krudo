// ---------------------------------------------------------------------------
// What every verb needs before it reads a design or a change
// ---------------------------------------------------------------------------

import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import type { KrudoConfig } from '@krudo/core'
import { type Brief, read as readBrief } from './briefstore.js'
import { runEffect } from './command.js'
import { canonical, codeRoot } from './gitrev.js'
import { allowedLanguages, designConfig } from './rulelint.js'
import { resolveAutoSources, sourcesOf, type ConfiguredSource } from './sources.js'
import { type Language } from './syntax.js'
import { resolveWorkspaceIfAny } from './workspace.js'

/** What every verb needs before it reads a design or a change: the krudo root, its config, and what the gates may ask. */
export interface Prepared {
  readonly root: string
  readonly config: KrudoConfig | undefined
  readonly languages: ReadonlyArray<Language> | undefined
  readonly configured: ReadonlyArray<ConfiguredSource>
}

/** Finds the krudo root and reads what the gates need from its config; a message stops the verb before anything else (decision 27). */
export const prepareRoot = async (
  cwd: string,
  rootArg: string | undefined
): Promise<({ readonly ok: true } & Prepared) | { readonly ok: false; readonly message: string }> => {
  const here = canonical(cwd)
  const root = canonical(codeRoot(here, rootArg))
  const allowed = await allowedLanguages(root)
  if (!allowed.ok) return allowed
  const config = await designConfig(root)
  if (!config.ok) return config
  const sources = sourcesOf(config.config)
  if (sources.ok === 'auto') {
    const resolved = await resolveAutoSources(root)
    if (!resolved.ok) return resolved
    return { ok: true, root, config: config.config, languages: allowed.languages, configured: resolved.sources }
  }
  if (!sources.ok) return sources
  return { ok: true, root, config: config.config, languages: allowed.languages, configured: sources.sources }
}

/** The git identity, else the OS username: who made a decision. */
export const actorOf = (root: string): string => {
  try {
    return (
      execFileSync('git', ['config', 'user.name'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim() || userInfo().username
    )
  } catch {
    return userInfo().username
  }
}

/**
 * The brief a design or a change is for, looked for in every package of the
 * workspace and in the krudo root. A root that is no workspace has no briefs;
 * a workspace that cannot be listed rejects, and the message stops the verb.
 */
export const briefOf = async (
  root: string,
  id: string
): Promise<{ readonly ok: true; readonly brief: Brief } | { readonly ok: false; readonly message: string }> => {
  // A root that is no workspace has no briefs; a workspace that cannot be
  // listed is a failure the verb ends with, not "no brief".
  const workspace = await runEffect(resolveWorkspaceIfAny({ start: root }))
  const packages = [...new Set([...(workspace?.packages.map((pkg) => pkg.path) ?? []), root])]
  for (const pkg of packages) {
    const brief = readBrief(pkg, id)
    if (brief !== undefined) return { ok: true, brief }
  }
  return { ok: false, message: `no brief ${id} under the krudo root` }
}
