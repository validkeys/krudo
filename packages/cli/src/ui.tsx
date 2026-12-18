/**
 * Shared Ink components for krudo's terminal UI.
 *
 * Design principle: Ink handles structure (vertical stacking, section gaps,
 * spinner animation). Inline colour on a single text line uses ANSI escape
 * codes directly (via style.ts helpers) so lines never wrap unexpectedly.
 * Flexbox row layout is avoided for variable-length text — it causes layout
 * collapse at narrow terminal widths.
 */

import React from 'react'
import { Box, Text } from 'ink'
import { head, quiet, good, bad, caution, cmd } from './style.js'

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

export const LintReport: React.FC<LintReportProps> = ({ results, warnings, errors }) => {
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
  const summary = `${count(warnings, 'warning')}, ${count(errors, 'error')}`

  if (results.length === 0) {
    return <Text>{summary}</Text>
  }

  return (
    <Box flexDirection="column" gap={1}>
      {results.map((r, i) => {
        const badge = r.severity === 'error' ? bad('ERROR') : caution('WARN ')
        return (
          <Box key={i} flexDirection="column">
            <Text>{`${badge} ${r.id}`}</Text>
            <Text>{`      ${quiet(r.file)}`}</Text>
            <Text>{`      ${r.message}`}</Text>
          </Box>
        )
      })}
      <Text>{quiet(summary)}</Text>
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

const briefStateTag = (b: BriefSummaryProps): string => {
  const tag = `[${b.state}${b.archived ? ', archived' : ''}]`
  if (b.pendingGaps > 0 || b.state === 'requirements') return caution(tag)
  if (b.state === 'proposed') return good(tag)
  return quiet(tag)
}

const BriefCard: React.FC<BriefSummaryProps> = (b) => {
  const nextText = b.next.startsWith('krudo') ? cmd(b.next) : quiet(b.next)
  return (
    <Box flexDirection="column">
      <Text>{`  ${quiet(b.id)}  ${briefStateTag(b)} ${b.text}`}</Text>
      <Text>{`      ${quiet(`opened ${b.openedAt.slice(0, 10)}, ${b.requirementsAgreed}/${b.requirementsTotal} requirements agreed, ${b.pendingGaps} gap${b.pendingGaps === 1 ? '' : 's'} pending`)}`}</Text>
      <Text>{`      ${quiet('next:')} ${nextText}`}</Text>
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
        <Text>{`\nStart one: ${cmd('krudo brief "<what you want>"')}`}</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Text>{head(`Briefs at ${at}:`)}</Text>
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

const RequirementRow: React.FC<{ claim: ClaimRow; indent: string }> = ({ claim, indent }) => {
  const givens = claim.givens.map((g) => g ?? '?')
  const givenStr = givens.length === 0 ? '' : `, given ${givens.join(', ')}`
  const tickets = claim.meta.tickets?.length ? ` (${claim.meta.tickets.join(', ')})` : ''
  const outcomeTag =
    claim.meta.outcome === 'constrained'
      ? caution(` [${claim.meta.outcome}]`)
      : claim.meta.outcome === 'fulfilled'
        ? quiet(` [${claim.meta.outcome}]`)
        : ''

  return (
    <Box flexDirection="column">
      <Text>{`${indent}${claim.name}${outcomeTag}${quiet(tickets)}  ${quiet(`(${claim.export}${givenStr})`)}`}</Text>
      {claim.notProven?.map((np, i) => (
        <Text key={i}>{`${indent}  ${quiet(`not proven at ${np.boundary} (${np.reason}, owner: ${np.owner})`)}`}</Text>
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
            <Text>{head(header)}</Text>
            {Array.from(tree.entries()).map(([sys, domMap]) => (
              <Box key={sys ?? '_'} flexDirection="column">
                {sys !== undefined && <Text>{`  ${head(sys)}`}</Text>}
                {Array.from(domMap.entries()).map(([dom, featMap]) => {
                  const domIndent = sys !== undefined ? '    ' : '  '
                  return (
                    <Box key={dom ?? '_'} flexDirection="column">
                      {dom !== undefined && <Text>{`${domIndent}${head(dom)}`}</Text>}
                      {Array.from(featMap.entries()).map(([feat, reqs]) => {
                        const featIndent = dom !== undefined ? domIndent + '  ' : domIndent
                        const reqIndent = featIndent + '  '
                        return (
                          <Box key={feat} flexDirection="column">
                            <Text>{`${featIndent}${cmd(feat)}`}</Text>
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
        <Text key={e.file}>{bad(`  error loading ${e.file}: ${e.message}`)}</Text>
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

export const DoneReport: React.FC<DoneReportProps> = ({ claims, evidenceAt, stale }) => {
  const proven = claims.filter((c) => c.proven).length

  const boundaryStr = (c: ClaimVerdict): string => {
    const parts = [
      ...c.boundaries.map((b) =>
        b.status === 'passed' ? good(`✓ ${b.name}`) : bad(`✗ ${b.name}`)
      ),
      ...c.notRun.map((nr) => quiet(`○ ${nr}`))
    ]
    return parts.length === 0 ? quiet('never run') : parts.join('  ')
  }

  return (
    <Box flexDirection="column" gap={1}>
      {evidenceAt !== undefined && (
        <Text>{quiet(`Evidence: ${evidenceAt}`)}</Text>
      )}
      {claims.map((claim) => (
        <Box key={claim.id} flexDirection="column">
          <Text>{`${claim.proven ? good('✓') : bad('✗')} ${claim.proven ? head(claim.name) : claim.name}  ${quiet(claim.feature)}`}</Text>
          <Text>{`    ${boundaryStr(claim)}`}</Text>
        </Box>
      ))}
      {stale.length > 0 && (
        <Box flexDirection="column">
          <Text>{quiet('Stale (registered but not run):')}</Text>
          {stale.map((s) => <Text key={s}>{quiet(`  ${s}`)}</Text>)}
        </Box>
      )}
      <Text>{head(`${proven}/${claims.length} proven`)}</Text>
    </Box>
  )
}
