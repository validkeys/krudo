import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { runRole, healer, renderHealerInput, type HealerInput } from '@krudo/agents'
import { type Command, err, UsageError } from './command.js'
import { emit, type Verb, type VerbResult } from './verb.js'
import { resolveWorkspace } from './workspace.js'
import { read as readBrief, save as saveBrief, archivedNote } from './briefstore.js'
import type { Brief } from './briefstore.js'
import { readLatest, slotKey } from './evidence.js'
import { runTests, type RunRecord } from './prove.js'
import type { DiscoveryReport } from './discover.js'
import { readClaimSource, replaceRange, readGivenSources } from './source.js'
import { roleContext } from './rolecontext.js'
import { modelPort } from './roleport.js'

// ---------------------------------------------------------------------------
// HealDeps — the seam tests inject into
// ---------------------------------------------------------------------------

/** What the run of the claim showed, at each boundary. */
export type HealEvidence = RunRecord

/**
 * The external dependencies makeHeal needs.
 * Tests pass their own; the real deps drive the runner.
 */
export interface HealDeps {
  /** Runs the tests in the workspace and returns what they showed. */
  readonly runClaims: (codes: ReadonlyArray<string>, workspaceRoot: string) => Promise<ReadonlyArray<HealEvidence>>
  /**
   * Optional. When provided and the failing boundary is 'browser',
   * called before the Healer to supply live DOM evidence.
   * Tests omit this field; real deps supply it.
   */
  readonly discoverOf?: (claimCode: string, pkgPath: string, wsRoot: string) => Promise<DiscoveryReport | undefined>
}

// ---------------------------------------------------------------------------
// HealResult
// ---------------------------------------------------------------------------

/** The JSON result of krudo heal. */
export interface HealResult {
  /** The brief id. */
  readonly brief: string
  /** The claim code or id that was healed. */
  readonly claim: string
  /** The executor key that was targeted. */
  readonly executor: string
  /** Whether the change was accepted. */
  readonly accepted: boolean
  /** The diff: what act looked like before and after. */
  readonly diff: { readonly before: string; readonly after: string }
  /** The reason the Healer gave. */
  readonly reason: string
  /** Rule overrides in effect. */
  readonly ruleOverrides: ReadonlyArray<{ rule: string; reason: string }>
  /** The path of the brief file, relative to the krudo root. */
  readonly report: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns an error result. */
const errResult = (
  exit: 1 | 2,
  message: string,
  brief: string,
  claim: string,
  executor: string
): VerbResult<HealResult> => ({
  exit,
  result: {
    brief,
    claim,
    executor,
    accepted: false,
    diff: { before: '', after: '' },
    reason: message,
    ruleOverrides: [],
    report: ''
  },
  text: '',
  diagnostics: [message]
})

/**
 * Finds all claim files under a package's krudo/ directory by scanning the
 * filesystem. Does not import the files, so it works without module resolution.
 */
const findClaimFiles = (pkgPath: string): ReadonlyArray<string> => {
  const krudoDir = join(pkgPath, 'krudo')
  if (!existsSync(krudoDir)) return []
  const files: Array<string> = []
  const visit = (dir: string): void => {
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as typeof entries
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full)
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        files.push(full)
      }
    }
  }
  visit(krudoDir)
  return files
}

/**
 * Finds the claim file for a given code or id by scanning all claim files in
 * the krudo directory and reading their source.
 *
 * Returns `{ filePath, claimSrc }` or `undefined` when not found.
 */
const findClaimInFiles = (pkgPath: string, codeOrId: string): { filePath: string; claimName: string } | undefined => {
  // First, check if there's a file whose name matches the code (e.g. TEST-R.add-item.ts).
  // This is the common case and avoids parsing all files.
  const krudoDir = join(pkgPath, 'krudo')
  const direct = join(krudoDir, `${codeOrId}.ts`)
  if (existsSync(direct)) {
    // Parse it to get the claim name.
    try {
      const text = readFileSync(direct, 'utf8')
      const src = readClaimSource(direct, text)
      if ('claims' in src && src.claims.length > 0) {
        return { filePath: direct, claimName: src.claims[0]!.name }
      }
    } catch {
      // Fall through to full scan.
    }
  }

  // Full scan: parse all .ts files in krudo/ and look for the claim.
  for (const filePath of findClaimFiles(pkgPath)) {
    try {
      const text = readFileSync(filePath, 'utf8')
      const src = readClaimSource(filePath, text)
      if (!('claims' in src)) continue
      for (const c of src.claims) {
        // Match by name or by export name, since we may not know the id.
        if (c.export === codeOrId || c.name === codeOrId) {
          return { filePath, claimName: c.name }
        }
      }
    } catch {
      continue
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// makeHeal
// ---------------------------------------------------------------------------

/**
 * Builds the `krudo heal` command with injected deps.
 * Tests pass their own deps; the real command uses the real runner.
 */
export const makeHeal = (
  deps: HealDeps
): { cmd: Command; run: (args: ReadonlyArray<string>, cwd: string) => Promise<VerbResult<HealResult>> } => {
  const help = `krudo claim heal: change act in one failing test, checked against the original observe

Reads a failed test from the evidence, asks the Healer what act must do now,
and writes the change back to the claim file when the original observe still
passes unchanged and is not vacuous. Calls the model once.

A change to the promise (observe) is refused: it goes to the user as a change
request, numbered under the brief. Approve it with:
  krudo brief agree <brief> change <n>

Usage:
  krudo claim heal <brief> <claim> [--boundary <name>] [--executor <key>] [--request "<what changed>"]
  krudo claim heal --help

Options:
  --boundary <name>   The boundary to heal by evidence name: domain, api, browser (preferred)
  --executor <key>    The executor identifier as written in the claim file, e.g. App, Api, Web
  --request "<text>"  What changed in the product that caused this failure
  --root <path>       The krudo root (resolved from the current directory when absent)
  --discover          Run live DOM discovery before healing and print what the app currently renders
  --json              Print JSON instead of text

Exit codes:
  0  The change was accepted and the test passes
  1  The change was refused, nothing changed, or no failure was found
  2  Usage error

Example:
  krudo claim heal b_abc123def456 CART-R.add-to-cart --boundary api
  krudo claim heal b_abc123def456 CART-R.add-to-cart --executor Web
  (--root is a path relative to the current directory)`

  const run = async (args: ReadonlyArray<string>, cwd: string): Promise<VerbResult<HealResult>> => {
    // Parse args.
    let parsed: {
      values: {
        executor?: string
        boundary?: string
        request?: string
        root?: string
        json?: boolean
        discover?: boolean
      }
      positionals: string[]
    }
    try {
      parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          boundary: { type: 'string' },
          executor: { type: 'string' },
          request: { type: 'string' },
          root: { type: 'string' },
          json: { type: 'boolean' },
          discover: { type: 'boolean' }
        }
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new UsageError({ message: msg })
    }

    const briefId = parsed.positionals[0]
    const claimTarget = parsed.positionals[1]
    // --boundary accepts evidence boundary names (domain, api, browser).
    // --executor accepts the TypeScript identifier as written in the claim (App, Api, Web).
    // --boundary takes precedence when both are given.
    const boundaryFilter = parsed.values.boundary
    const executorKey = parsed.values.executor
    const builderRequest = parsed.values.request
    const shouldDiscover = parsed.values.discover === true

    if (!briefId || !claimTarget) {
      throw new UsageError({ message: 'heal requires <brief> and <claim>' })
    }

    // Resolve workspace.
    const workspace = await Effect.runPromise(
      resolveWorkspace({ start: cwd, root: parsed.values.root }).pipe(
        Effect.mapError((e) => new UsageError({ message: e.message }))
      )
    )

    // Find the package.
    const pkg = workspace.packages[0]
    if (!pkg) {
      return errResult(1, 'krudo: no package found', briefId, claimTarget, executorKey ?? '')
    }
    const pkgPath = pkg.path

    // Read the brief.
    const brief = readBrief(pkgPath, briefId)
    if (!brief) {
      const msg = `krudo: brief ${briefId} not found`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // An archived brief is kept for the record, but krudo never acts on it.
    const archived = archivedNote(brief)
    if (archived !== undefined) {
      return errResult(1, `krudo: ${archived}`, briefId, claimTarget, executorKey ?? '')
    }

    // The brief must be frozen.
    if (brief.state !== 'frozen') {
      const msg = `krudo: brief ${briefId} is in state "${brief.state}" — it must be frozen before healing`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Read the evidence for this claim.
    const evidenceFile = readLatest(workspace.root)
    // Find evidence records matching the claim (by code or id prefix).
    const records = (evidenceFile?.records ?? []).filter(
      (r) =>
        r.code === claimTarget ||
        r.id === claimTarget ||
        r.id.endsWith(`.${claimTarget}`) ||
        // Handle evidence where the code matches the prefix pattern like "TEST-R.add-item"
        (r.code !== undefined && r.code === claimTarget)
    )

    // Find failed records (not vacuous).
    const failedRecords = records.filter((r) => r.status === 'failed' && !r.vacuous)
    if (failedRecords.length === 0) {
      const msg = `krudo: no failed evidence for "${claimTarget}". Run \`krudo run ${claimTarget}\` first`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Pick the target boundary from evidence.
    // --boundary names match evidence record boundary fields (domain, api, browser).
    // --executor names match the TypeScript identifier in the claim source (App, Api, Web).
    // When --boundary is given it takes precedence; when --executor is given it is tried
    // first as a tag match, then as a boundary name fallback.
    // The executor slot of a record; records from evidence written before slots
    // existed read as slot 0. Accepts core Evidence and run records alike.
    const slotOf = (r: { readonly executorIndex?: number | undefined }): number => r.executorIndex ?? 0
    // The compound key one executor slot is read and stored under.
    const slotKey = (boundary: string, slot: number): string => `${boundary}#${slot}`
    const targetBoundary = boundaryFilter ?? failedRecords[0]?.boundary ?? ''

    // Resolve the executor slot to heal. Two executors may share a boundary name and
    // each keeps its own records; without a filter the first failed record decides.
    let targetExecutorIndex = failedRecords[0]?.executorIndex ?? 0
    if (boundaryFilter !== undefined) {
      const matching = failedRecords.filter((r) => r.boundary === targetBoundary)
      const slots = [...new Set(matching.map((r) => slotKey(r.boundary, r.executorIndex)))]
      if (slots.length >= 2) {
        targetExecutorIndex = matching[0]?.executorIndex ?? 0
        err(
          `krudo: ${claimTarget} has ${slots.length} executors at ${targetBoundary}; healing the first failed one (index ${targetExecutorIndex}) — use --executor <tag> to choose`
        )
      } else if (slots.length === 1) {
        targetExecutorIndex = matching[0]?.executorIndex ?? 0
      }
    }
    const failedRecord =
      failedRecords.find((r) => r.boundary === targetBoundary && (r.executorIndex ?? 0) === targetExecutorIndex) ??
      failedRecords[0]!
    const failure = failedRecord.error ?? 'The test failed'

    // Find the claim file.
    const found = findClaimInFiles(pkgPath, claimTarget)
    if (!found) {
      const msg = `krudo: cannot locate source file for claim "${claimTarget}" in ${pkgPath}/krudo/`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }
    const { filePath: claimFilePath, claimName } = found

    const originalText = readFileSync(claimFilePath, 'utf8')

    // Read the source facts.
    const sourceResult = readClaimSource(claimFilePath, originalText)
    if ('error' in sourceResult) {
      const msg = `krudo: could not parse claim file: ${sourceResult.error}`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Find the claim in the source.
    const claimSrc = sourceResult.claims.find(
      (c) => c.name === claimName || c.export === claimTarget || c.name === claimTarget
    )
    if (!claimSrc) {
      const msg = `krudo: could not find claim in its source file`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Find the executor source.
    // Resolution order:
    // 1. If --executor was given:
    //    a. Exact match against tag identifier (e.g. App, Api, Web).
    //    b. Case-insensitive match (e.g. 'api' → 'Api').
    //    c. Treat as a boundary name and fall through to position lookup.
    // 2. Use --boundary or the first failed evidence boundary name, pick the executor
    //    whose position in the claim matches the boundary's position in evidence records.
    // 3. Fall back to the first executor.
    let executorSrc = claimSrc.executors[0]
    if (executorKey) {
      // Try exact match first.
      const byTag = claimSrc.executors.find((e) => e.tag === executorKey)
      if (byTag) {
        executorSrc = byTag
      } else {
        // Try case-insensitive match against tag identifier.
        const byTagCI = claimSrc.executors.find((e) => e.tag.toLowerCase() === executorKey.toLowerCase())
        if (byTagCI) {
          executorSrc = byTagCI
        } else {
          // Treat executorKey as a boundary name: fall through to position lookup.
          // If the boundary name doesn't match any evidence record either, error out.
          // Distinct compound keys in first-appearance order; user input is matched
          // against the plain boundary name with the slot stripped.
          const asBoundary = executorKey.toLowerCase()
          const boundaryOrder: Array<string> = []
          for (const r of records.filter((r) => !r.vacuous)) {
            const slot = slotKey(r.boundary, r.executorIndex)
            if (!boundaryOrder.includes(slot)) boundaryOrder.push(slot)
          }
          const boundaryIdx = boundaryOrder.findIndex(
            (slot) => slot.slice(0, slot.indexOf('#')).toLowerCase() === asBoundary
          )
          if (boundaryIdx !== -1 && boundaryIdx < claimSrc.executors.length) {
            executorSrc = claimSrc.executors[boundaryIdx]!
            // The slot at this position is the one being healed: adopt its index.
            const resolvedSlot = boundaryOrder[boundaryIdx]!
            const resolvedIndex = Number(resolvedSlot.slice(resolvedSlot.indexOf('#') + 1))
            if (resolvedIndex !== targetExecutorIndex) targetExecutorIndex = resolvedIndex
          } else {
            const plainOrder: Array<string> = []
            for (const key of boundaryOrder) {
              const b = plain(key)
              if (!plainOrder.includes(b)) plainOrder.push(b)
            }
            const validTags = claimSrc.executors.map((e) => e.tag).join(', ')
            const validBoundaries =
              boundaryOrder.length > 0
                ? [...new Set(boundaryOrder.map((s) => s.slice(0, s.indexOf('#'))))].join(', ')
                : 'none in evidence'
            const msg = `krudo: "${executorKey}" not found in source of "${claimTarget}". Valid executor tags: ${validTags}. Valid boundary names: ${validBoundaries}`
            return errResult(1, msg, briefId, claimTarget, executorKey)
          }
        }
      }
    } else if (targetBoundary) {
      // Derive executor by boundary position.
      // Collect the executor slots that appear in the evidence for this claim,
      // in the order they first appear (which matches executor registration order).
      const boundaryOrder: Array<string> = []
      for (const r of records.filter((r) => !r.vacuous)) {
        const slot = slotKey(r.boundary, r.executorIndex)
        if (!boundaryOrder.includes(slot)) boundaryOrder.push(slot)
      }
      const boundaryIdx = boundaryOrder.findIndex((slot) => slot.slice(0, slot.indexOf('#')) === targetBoundary)
      if (boundaryIdx !== -1 && boundaryIdx < claimSrc.executors.length) {
        executorSrc = claimSrc.executors[boundaryIdx]!
        // The slot at this position is the one being healed: adopt its index.
        const resolvedSlot = boundaryOrder[boundaryIdx]!
        const resolvedIndex = Number(resolvedSlot.slice(resolvedSlot.indexOf('#') + 1))
        if (resolvedIndex !== targetExecutorIndex) targetExecutorIndex = resolvedIndex
      }
      // If the index approach didn't work, leave executorSrc as executors[0].
    }
    if (!executorSrc) {
      const msg = `krudo: no executor found for boundary "${targetBoundary}" in source of "${claimTarget}"`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }
    // The slot the chosen executor holds in the claim source. For a boundary or
    // default target this is the slot picked above; for an explicit --executor tag
    // it is the tag's position. The confirmation below judges this slot only.
    const resolvedSlot = claimSrc.executors.indexOf(executorSrc)
    if (resolvedSlot >= 0) targetSlot = resolvedSlot
    // An explicit --executor already disambiguated the slot, so the ambiguity
    // warning (which suggests passing --executor) must not claim a wrong slot.
    if (executorKey) ambiguityWarning = undefined

    // Build the Healer input.
    // Collect given source bodies from the claim file itself, then augment
    // with any givens declared in .feature.ts files in the same directory.
    // This ensures that shared givens (e.g. `cart`, `shopper`) are visible
    // alongside private ones (e.g. `shopperWithCart`), so the Healer can see
    // what each given actually sets up.
    const givenSources = new Map(readGivenSources(claimFilePath, originalText))
    const krudoDir = join(claimFilePath, '..')
    try {
      for (const entry of readdirSync(krudoDir)) {
        if (!entry.endsWith('.feature.ts')) continue
        const featurePath = join(krudoDir, entry)
        const featureText = readFileSync(featurePath, 'utf8')
        for (const [name, src] of readGivenSources(featurePath, featureText)) {
          if (!givenSources.has(name)) givenSources.set(name, src)
        }
      }
    } catch {
      // Best effort: if the directory cannot be read, proceed without feature file givens.
    }

    // Discovery: when the failing boundary is browser, get live DOM evidence.
    // Run once — used for --discover diagnostics and for the Healer.
    let discovery: DiscoveryReport | undefined
    if (targetBoundary === 'browser' && deps.discoverOf !== undefined) {
      try {
        discovery = await deps.discoverOf(claimTarget, pkgPath, workspace.root)
      } catch {
        // Discovery failure is non-fatal — heal proceeds without it.
      }
    }

    // Print discovery report when --discover flag was passed.
    if (shouldDiscover && discovery !== undefined) {
      if (discovery.error) {
        err(`krudo: discovery failed: ${discovery.error}`)
      } else {
        err(`krudo: discovery at ${discovery.url}`)
        err(`  selectors: ${discovery.selectors.length > 0 ? discovery.selectors.join(', ') : 'none'}`)
        err(`  buttons/links: ${discovery.roles.length > 0 ? discovery.roles.join(', ') : 'none'}`)
        err(`  headings: ${discovery.text.length > 0 ? discovery.text.join(', ') : 'none'}`)
      }
    }

    const healerInput: HealerInput = {
      claim: { name: claimSrc.name, givens: claimSrc.givens.filter((g): g is string => g !== null) },
      executor: { key: executorSrc.tag, handle: executorSrc.tag },
      failure,
      currentAct: executorSrc.act,
      observe: executorSrc.observe,
      givenSources: givenSources.size > 0 ? givenSources : undefined,
      builderRequest,
      discovery
    }

    // Build a minimal index stub for role context.
    // The Healer is a routine role and doesn't need a full index; we pass an empty-ish one.
    const minimalIndex = {
      root: workspace.root,
      claims: [],
      features: [],
      errors: [],
      systems: [],
      domains: []
    }

    // Build the role context.
    let ctx: Awaited<ReturnType<typeof roleContext>>
    try {
      ctx = await roleContext(
        { index: minimalIndex as any, pkgPath, brief, tags: brief.requirements.map((r) => r.placement.feature) },
        healer
      )
    } catch (e) {
      const msg = `krudo: could not build role context: ${e instanceof Error ? e.message : String(e)}`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Run the Healer. runRole sends only the base prompt to the model and uses
    // the input for its gate, so the input is rendered into the prompt here.
    const proposal = await Effect.runPromise(
      runRole(healer, healerInput, `${ctx.context}\n\n${renderHealerInput(healerInput)}`, modelPort)
    )

    if (proposal.status === 'refused') {
      const msg = `krudo: the Healer refused: ${proposal.reasons.join('; ')}`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    const output = proposal.output!

    if (output.kind === 'refusal') {
      // A change to the promise: create a change request on the brief.
      const newRequirement = output.newRequirement ?? ''
      const changeRequests = Array.isArray(brief.changeRequests) ? [...brief.changeRequests] : []
      const n = changeRequests.length + 1
      const changeRequest = {
        n,
        status: 'pending' as const,
        claim: claimTarget,
        claimName: claimSrc.name,
        newRequirement,
        reason: output.reason,
        refusalKind: output.refusalKind ?? 'new-requirement',
        observeTexts: claimSrc.executors.map((e) => ({ boundary: e.tag, text: e.observe }))
      }
      changeRequests.push(changeRequest)
      const updatedBrief: Brief = { ...brief, changeRequests }
      saveBrief(pkgPath, updatedBrief)

      const msg = [
        `The claim "${claimSrc.name}" needs a product decision before the test can pass.`,
        ``,
        `Decision needed:`,
        `  ${newRequirement}`,
        ``,
        `Technical note (for the builder):`,
        `  ${output.reason}`,
        ``,
        `Approve with: krudo brief agree ${briefId} change ${n}`
      ].join('\n')
      return {
        exit: 1,
        result: {
          brief: briefId,
          claim: claimTarget,
          executor: targetBoundary,
          accepted: false,
          diff: { before: '', after: '' },
          reason: output.reason,
          ruleOverrides: ctx.ruleOverrides,
          report: `krudo/briefs/${briefId}.json`
        },
        text: '',
        diagnostics: [msg]
      }
    }

    // A proposed change to act.
    if (output.act === undefined) {
      // The gate refuses a change with no act, so this cannot be reached; the
      // check keeps the type honest.
      const msg = `krudo: the Healer proposed a change with no act`
      return errResult(1, msg, briefId, claimTarget, targetBoundary)
    }
    const newActText = output.act

    // Build the new file text with the act replaced.
    const newText = replaceRange(originalText, executorSrc.actRange, newActText)

    // Check the fingerprint: name, givens, registrations, and every observe must
    // be byte-for-byte identical.
    const newSourceResult = readClaimSource(claimFilePath, newText)
    if ('error' in newSourceResult) {
      const msg = `krudo: the proposed change produces unparseable source: ${newSourceResult.error}`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    const newClaimSrc = newSourceResult.claims.find((c) => c.name === claimSrc.name)
    if (!newClaimSrc) {
      const msg = `krudo: the proposed change removed the claim from its source file`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Every observe must be byte-for-byte identical.
    for (let i = 0; i < claimSrc.executors.length; i++) {
      const orig = claimSrc.executors[i]!
      const updated = newClaimSrc.executors[i]
      if (!updated || orig.observe !== updated.observe) {
        const msg = `krudo: the proposed change modified observe at executor ${orig.tag} — only act may change`
        return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
      }
    }

    // Check fingerprint: name, givens, registrations must be the same.
    const sameName = claimSrc.name === newClaimSrc.name
    const sameGivens = JSON.stringify(claimSrc.givens) === JSON.stringify(newClaimSrc.givens)
    const sameRegs =
      JSON.stringify(claimSrc.executors.map((e) => e.tag)) === JSON.stringify(newClaimSrc.executors.map((e) => e.tag))

    if (!sameName || !sameGivens || !sameRegs) {
      const msg = `krudo: the proposed change modified the claim name, givens, or registrations`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Write the new file.
    writeFileSync(claimFilePath, newText, 'utf8')

    // Run the claim.
    let runResult: ReadonlyArray<HealEvidence>
    try {
      runResult = await deps.runClaims([claimTarget], workspace.root)
    } catch (e) {
      // Restore the file on run error.
      writeFileSync(claimFilePath, originalText, 'utf8')
      const msg = `krudo: run failed: ${e instanceof Error ? e.message : String(e)}`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Check: the real run must pass and the vacuity run must pass (not vacuous).
    // Note: "vacuous: true, passed: true" means the vacuity check ran and the
    // observe passed even when act does nothing (BAD = vacuous).
    // "vacuous: true, passed: false" means the vacuity check ran and the observe
    // did NOT pass with no-op act (GOOD = not vacuous).
    const targetRecords = runResult.filter(
      (r) => r.boundary === targetBoundary && (r.executorIndex ?? 0) === targetExecutorIndex
    )
    if (targetRecords.length === 0) {
      // Nothing ran, so nothing was shown either way. Put the file back and say
      // that, rather than that the test still fails.
      writeFileSync(claimFilePath, originalText, 'utf8')
      const msg = `krudo: could not confirm the change: nothing ran at ${targetBoundary}. Is a runner configured for this package?`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }
    const mainPassed = targetRecords.some((r) => !r.vacuous && r.passed)
    // vacuityPassed in the evidence means the VACUITY CHECK passed = observe did fail = NOT vacuous.
    // Per done.ts: status = 'vacuous' when last(false).failed OR last(true).failed.
    // A "vacuous" pass means: main passed but vacuity (last(true)) also passed = both pass = vacuous claim.
    // For healing: we need main passed + vacuity run shows NOT vacuous (vacuous record passed: true means NOT vacuous here).
    const vacuityRecord = targetRecords.find((r) => r.vacuous)
    const isVacuous = vacuityRecord !== undefined && !vacuityRecord.passed
    // Per done.ts registration(): vacuous status = last(false)?.status === 'failed' ? 'failed' : last(true)?.status === 'failed' ? 'vacuous' : 'passed'
    // So 'vacuous' status means: main passed, vacuity failed.
    // We want: main passed AND status is NOT vacuous.

    if (!mainPassed || isVacuous) {
      // Restore the file.
      writeFileSync(claimFilePath, originalText, 'utf8')
      const whyFailed = !mainPassed
        ? `the test still fails at ${targetBoundary}`
        : `the observe is vacuous at ${targetBoundary} (passes even when act does nothing)`
      const msg = `krudo: change refused — ${whyFailed}`
      return errResult(1, msg, briefId, claimTarget, executorKey ?? '')
    }

    // Accepted.
    // Remember the lesson in memory.
    try {
      const { memoryOf } = await import('./roleport.js')
      const memory = await memoryOf(workspace.root)
      await memory.remember({
        kind: 'lesson',
        text: `Healer changed act for "${claimSrc.name}" at executor "${targetBoundary}": ${output.reason}`,
        tags: brief.requirements.map((r) => r.placement.feature)
      })
      if (process.env['KRUDO_SESSION'] !== '1') {
        await memory.close()
      }
    } catch {
      // Memory unavailable: skip silently.
    }

    const textResult = `Brief ${briefId}: healed "${claimTarget}" at executor "${targetBoundary}".\n\nact before:\n  ${executorSrc.act}\n\nact after:\n  ${newActText}\n\nReason: ${output.reason}`

    return {
      exit: 0,
      result: {
        brief: briefId,
        claim: claimTarget,
        executor: targetBoundary,
        accepted: true,
        diff: { before: executorSrc.act, after: newActText },
        reason: output.reason,
        ruleOverrides: ctx.ruleOverrides,
        report: `krudo/briefs/${briefId}.json`
      },
      text: textResult,
      diagnostics: ambiguityWarning === undefined ? [] : [ambiguityWarning]
    }
  }

  const main = async (args: ReadonlyArray<string>, cwd: string): Promise<number> => {
    try {
      const result = await run(args, cwd)
      return emit(result, args.includes('--json'))
    } catch (e) {
      if (e instanceof UsageError) {
        err(`krudo: ${e.message}`)
        err(`Run \`krudo claim heal --help\` for usage.`)
        return 2
      }
      err(`krudo: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  // Return both the command and run so the verb calls run directly.
  return {
    cmd: { name: 'heal', summary: 'Change act in one failing test, checked against the original observe', help, main },
    run
  }
}

// ---------------------------------------------------------------------------
// The real command
// ---------------------------------------------------------------------------

/**
 * The real deps: the tests are run through `krudo run`. The command line, the
 * daemon and the MCP door all use these.
 */
export const healDeps: HealDeps = {
  runClaims: (codes, workspaceRoot) => runTests(workspaceRoot, codes.length > 0 ? codes : undefined),
  discoverOf: (claimCode, pkgPath, wsRoot) =>
    import('./discover.js').then((m) => m.discover(claimCode, pkgPath, wsRoot))
}

/** The `krudo heal` verb (for the verb registry). */
export const healVerb: Verb<HealResult> = {
  name: 'heal',
  daemon: 'start',
  run: async (args, cwd, _context) => {
    // Call run() directly so the verb returns the full VerbResult to the
    // daemon and the MCP door, not just an exit code.
    const { run } = makeHeal(healDeps)
    return run([...args], cwd)
  }
}

/** `krudo heal`: exported as a Command for the dispatcher. */
export const heal: Command = makeHeal(healDeps).cmd
