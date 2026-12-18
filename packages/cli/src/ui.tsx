/**
 * Shared Ink components for krudo's terminal UI.
 *
 * All components are purely presentational — they receive data and render it.
 * The --json path never touches this file; it goes straight through emit().
 *
 * Design language:
 *   - bold    headings, section titles
 *   - green   good outcomes, proven claims, assigned codes
 *   - red     failures, errors, bad outcomes
 *   - yellow  cautions, constrained outcomes, pending states, warnings
 *   - cyan    commands to run, file paths in some contexts
 *   - dim     quiet labels, secondary metadata
 */

import React from 'react'
import { Box, Text } from 'ink'

// ---------------------------------------------------------------------------
// Primitives that mirror style.ts, but as JSX props
// ---------------------------------------------------------------------------

/** Bold heading. */
export const Head: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text bold>{children}</Text>
)

/** Dim secondary text. */
export const Quiet: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text dimColor>{children}</Text>
)

/** Cyan command-to-run text. */
export const Cmd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text color="cyan">{children}</Text>
)

/** Green good-outcome text. */
export const Good: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text color="green">{children}</Text>
)

/** Yellow caution text. */
export const Caution: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text color="yellow">{children}</Text>
)

/** Red failure text. */
export const Bad: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text color="red">{children}</Text>
)

// ---------------------------------------------------------------------------
// LintReport — coloured WARN/ERROR rows
// ---------------------------------------------------------------------------

export interface LintResult {
  readonly severity: 'warn' | 'error'
  readonly id: string
  readonly file: string
  readonly message: string
}

export interface LintReportProps {
  readonly results: ReadonlyArray<LintResult>
  readonly warnings: number
  readonly errors: number
}

const SeverityBadge: React.FC<{ severity: 'warn' | 'error' }> = ({ severity }) =>
  severity === 'error' ? (
    <Text color="red" bold>
      {'ERROR'}
    </Text>
  ) : (
    <Text color="yellow" bold>
      {'WARN '}
    </Text>
  )

export const LintReport: React.FC<LintReportProps> = ({ results, warnings, errors }) => {
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
  const summary = `${count(warnings, 'warning')}, ${count(errors, 'error')}`

  if (results.length === 0) {
    return <Text>{summary}</Text>
  }

  return (
    <Box flexDirection="column" gap={1}>
      {results.map((r, i) => (
        <Box key={i} flexDirection="column">
          <Box gap={1}>
            <SeverityBadge severity={r.severity} />
            <Text>{r.id}</Text>
          </Box>
          <Box marginLeft={6} flexDirection="column">
            <Text dimColor>{r.file}</Text>
            <Text>{r.message}</Text>
          </Box>
        </Box>
      ))}
      <Text dimColor>{summary}</Text>
    </Box>
  )
}

// ---------------------------------------------------------------------------
// BriefCard + BriefsList
// ---------------------------------------------------------------------------

export interface BriefSummaryProps {
  readonly id: string
  readonly state: string
  readonly text: string
  readonly openedAt: string
  readonly requirementsAgreed: number
  readonly requirementsTotal: number
  readonly pendingGaps: number
  readonly archived: boolean
  readonly next: string
}

const briefStateColor = (b: BriefSummaryProps): string => {
  if (b.pendingGaps > 0 || b.state === 'requirements') return 'yellow'
  if (b.state === 'proposed') return 'green'
  return 'white' // will render dimly via dimColor below
}

const BriefCard: React.FC<BriefSummaryProps> = (b) => {
  const tag = `[${b.state}${b.archived ? ', archived' : ''}]`
  const isQuietState = b.pendingGaps === 0 && b.state !== 'requirements' && b.state !== 'proposed'

  return (
    <Box flexDirection="column" marginLeft={2}>
      <Box gap={1}>
        <Text dimColor>{b.id}</Text>
        {isQuietState ? (
          <Text dimColor>{tag}</Text>
        ) : (
          <Text color={briefStateColor(b)}>{tag}</Text>
        )}
        <Text>{b.text}</Text>
      </Box>
      <Box marginLeft={6}>
        <Text dimColor>
          {`opened ${b.openedAt.slice(0, 10)}, ${b.requirementsAgreed}/${b.requirementsTotal} requirements agreed, ${b.pendingGaps} gap${b.pendingGaps === 1 ? '' : 's'} pending`}
        </Text>
      </Box>
      <Box marginLeft={6} gap={1}>
        <Text dimColor>next:</Text>
        {b.next.startsWith('krudo') ? <Text color="cyan">{b.next}</Text> : <Text dimColor>{b.next}</Text>}
      </Box>
    </Box>
  )
}

export interface BriefsListProps {
  readonly at: string
  readonly briefs: ReadonlyArray<BriefSummaryProps>
}

export const BriefsList: React.FC<BriefsListProps> = ({ at, briefs }) => {
  if (briefs.length === 0) {
    return (
      <Box flexDirection="column">
        <Text>{`Briefs at ${at}: none yet.`}</Text>
        <Box marginTop={1}>
          <Text dimColor>Start one: </Text>
          <Text color="cyan">{'krudo brief "<what you want>"'}</Text>
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Text bold>{`Briefs at ${at}:`}</Text>
      <Box flexDirection="column" marginTop={1} gap={1}>
        {briefs.map((b) => (
          <BriefCard key={b.id} {...b} />
        ))}
      </Box>
    </Box>
  )
}

// ---------------------------------------------------------------------------
// ClaimsTree — hierarchy: package → system → domain → feature → requirement
// ---------------------------------------------------------------------------

export interface ClaimRow {
  readonly id: string
  readonly code?: string | undefined
  readonly name: string
  readonly feature: string
  readonly domain: string | undefined
  readonly system: string | undefined
  readonly export: string
  readonly file: string
  readonly package: string
  readonly dir: string
  readonly givens: ReadonlyArray<string | null>
  readonly meta: {
    readonly outcome?: 'fulfilled' | 'constrained' | undefined
    readonly tickets?: ReadonlyArray<string> | undefined
  }
  readonly notProven?: ReadonlyArray<{ readonly boundary: string; readonly reason: string; readonly owner: string }> | undefined
}

const OutcomeTag: React.FC<{ outcome: 'fulfilled' | 'constrained' | undefined }> = ({ outcome }) => {
  if (outcome === undefined) return null
  if (outcome === 'constrained') return <Text color="yellow">{` [${outcome}]`}</Text>
  return <Text dimColor>{` [${outcome}]`}</Text>
}

const RequirementRow: React.FC<{ claim: ClaimRow; indent: string }> = ({ claim, indent }) => {
  const givens = claim.givens.map((g) => g ?? '?')
  const givenStr = givens.length === 0 ? '' : `, given ${givens.join(', ')}`
  const tickets = claim.meta.tickets?.length ? ` (${claim.meta.tickets.join(', ')})` : ''

  return (
    <Box flexDirection="column">
      <Box>
        <Text dimColor>{indent}</Text>
        <Text>{claim.name}</Text>
        <OutcomeTag outcome={claim.meta.outcome} />
        {tickets !== '' && <Text dimColor>{tickets}</Text>}
        <Text dimColor>{`  (${claim.export}${givenStr})`}</Text>
      </Box>
      {claim.notProven?.map((np, i) => (
        <Box key={i}>
          <Text dimColor>{`${indent}  not proven at ${np.boundary} (${np.reason}, owner: ${np.owner})`}</Text>
        </Box>
      ))}
    </Box>
  )
}

export interface ClaimsTreeProps {
  readonly root: string
  readonly claims: ReadonlyArray<ClaimRow>
  readonly errors: ReadonlyArray<{ readonly file: string; readonly message: string }>
}

export const ClaimsTree: React.FC<ClaimsTreeProps> = ({ claims, errors }) => {
  // Group by dir (package boundary)
  const byDir = new Map<string, ClaimRow[]>()
  for (const claim of claims) {
    const list = byDir.get(claim.dir) ?? []
    list.push(claim)
    byDir.set(claim.dir, list)
  }

  return (
    <Box flexDirection="column">
      {Array.from(byDir.entries()).map(([dir, dirClaims]) => {
        const pkgName = dirClaims[0]?.package ?? ''
        const header = dir === '' ? pkgName : `${dir}  ${pkgName}`

        // Build tree: system → domain → feature → claims
        type Tree = Map<string | undefined, Map<string | undefined, Map<string, ClaimRow[]>>>
        const tree: Tree = new Map()
        for (const claim of dirClaims) {
          if (!tree.has(claim.system)) tree.set(claim.system, new Map())
          const domMap = tree.get(claim.system)!
          if (!domMap.has(claim.domain)) domMap.set(claim.domain, new Map())
          const featMap = domMap.get(claim.domain)!
          if (!featMap.has(claim.feature)) featMap.set(claim.feature, [])
          featMap.get(claim.feature)!.push(claim)
        }

        return (
          <Box key={dir} flexDirection="column" marginTop={1}>
            <Text bold>{header}</Text>
            {Array.from(tree.entries()).map(([sys, domMap]) => (
              <Box key={sys ?? '_'} flexDirection="column">
                {sys !== undefined && (
                  <Box marginLeft={2}>
                    <Text bold color="blue">{sys}</Text>
                  </Box>
                )}
                {Array.from(domMap.entries()).map(([dom, featMap]) => {
                  const domIndent = sys !== undefined ? '    ' : '  '
                  return (
                    <Box key={dom ?? '_'} flexDirection="column">
                      {dom !== undefined && (
                        <Box>
                          <Text dimColor>{domIndent}</Text>
                          <Text bold>{dom}</Text>
                        </Box>
                      )}
                      {Array.from(featMap.entries()).map(([feat, reqs]) => {
                        const featIndent = dom !== undefined ? domIndent + '  ' : domIndent
                        const reqIndent = featIndent + '  '
                        return (
                          <Box key={feat} flexDirection="column">
                            <Box>
                              <Text dimColor>{featIndent}</Text>
                              <Text color="cyan">{feat}</Text>
                            </Box>
                            {reqs.map((claim) => (
                              <RequirementRow key={claim.id} claim={claim} indent={reqIndent} />
                            ))}
                          </Box>
                        )
                      })}
                    </Box>
                  )
                })}
              </Box>
            ))}
          </Box>
        )
      })}
      {errors.map((e) => (
        <Box key={e.file}>
          <Text color="red">{`  error loading ${e.file}: ${e.message}`}</Text>
        </Box>
      ))}
    </Box>
  )
}

// ---------------------------------------------------------------------------
// DoneReport — boundary result rows per claim
// ---------------------------------------------------------------------------

export interface BoundaryResult {
  readonly name: string
  readonly status: 'passed' | 'failed' | 'not-run'
}

export interface ClaimVerdict {
  readonly id: string
  readonly name: string
  readonly feature: string
  readonly proven: boolean
  readonly boundaries: ReadonlyArray<BoundaryResult>
  readonly notRun: ReadonlyArray<string>
}

export interface DoneReportProps {
  readonly claims: ReadonlyArray<ClaimVerdict>
  readonly evidenceAt: string | undefined
  readonly stale: ReadonlyArray<string>
}

const BoundaryBadge: React.FC<{ status: 'passed' | 'failed' | 'not-run'; name: string }> = ({ status, name }) => {
  if (status === 'passed') return <Text color="green">{`✓ ${name}`}</Text>
  if (status === 'failed') return <Text color="red" bold>{`✗ ${name}`}</Text>
  return <Text dimColor>{`- ${name}`}</Text>
}

export const DoneReport: React.FC<DoneReportProps> = ({ claims, evidenceAt, stale }) => {
  const proven = claims.filter((c) => c.proven).length

  return (
    <Box flexDirection="column" gap={1}>
      {evidenceAt !== undefined && (
        <Text dimColor>{`Evidence: ${evidenceAt}`}</Text>
      )}
      {claims.map((claim) => (
        <Box key={claim.id} flexDirection="column">
          <Box gap={1}>
            {claim.proven ? (
              <Text color="green" bold>{'✓'}</Text>
            ) : (
              <Text color="red" bold>{'✗'}</Text>
            )}
            <Text bold={claim.proven}>{claim.name}</Text>
            <Text dimColor>{claim.feature}</Text>
          </Box>
          <Box marginLeft={4} gap={2}>
            {claim.boundaries.map((b) => (
              <BoundaryBadge key={b.name} status={b.status} name={b.name} />
            ))}
            {claim.notRun.map((nr) => (
              <Text key={nr} dimColor>{`○ ${nr}`}</Text>
            ))}
          </Box>
        </Box>
      ))}
      {stale.length > 0 && (
        <Box flexDirection="column">
          <Text dimColor>{'Stale (registered but not run):'}</Text>
          {stale.map((s) => (
            <Text key={s} dimColor>{`  ${s}`}</Text>
          ))}
        </Box>
      )}
      <Box marginTop={1}>
        <Text bold>{`${proven}/${claims.length} proven`}</Text>
      </Box>
    </Box>
  )
}
