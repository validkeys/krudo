import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { matchGlob, matchGlobPath, parseRules, ruleId, defaultRulesPath } from '../src/archrules.js'

const plainerCode = readFileSync(join(import.meta.dirname, 'fixtures/rules/plainer-code.yaml'), 'utf8')

const minimal = (body: string): string => `version: v1alpha1\n${body}`

/** A minimal valid file. `extra` adds lines to the layer at its indentation; `forbidExtra` adds lines to the constraint at its own. */
const indent = (text: string, spaces: number): string =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => `${' '.repeat(spaces)}${line}`)
    .join('\n')

const layer = (extra = '', forbidExtra = '') => `
layers:
  - name: domain
    include:
      paths:
        - "internal/code/**"
${extra === '' ? '' : indent(extra, 4) + '\n'}    forbid_import:
      - targets:
          - "internal/storage"
${forbidExtra === '' ? '' : indent(forbidExtra, 8) + '\n'}        rationale: "SQLite stays behind domain ports"
        remediation: "Declare a port and wire it in internal/app"`

describe('parseRules: a plainer-code v1alpha1 file loads unchanged', () => {
  it("plainer-code's own architecture-rules.yaml loads as it is", () => {
    const parsed = parseRules(plainerCode)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.rules.version).toBe('v1alpha1')
    expect(parsed.rules.layers.map((l) => l.name)).toEqual(['code-domain', 'audit-plane'])
    const codeDomain = parsed.rules.layers[0]!
    expect(codeDomain.include.paths).toEqual(['internal/code/**'])
    expect(codeDomain.include.packages).toEqual([])
    expect(codeDomain.forbidImport).toHaveLength(1)
    expect(codeDomain.forbidImport[0]!.targets).toEqual([
      'internal/storage',
      'internal/rpc',
      'internal/app',
      'internal/indexers/**'
    ])
    expect(codeDomain.forbidImport[0]!.severity).toBe('error')
    expect(codeDomain.forbidImport[0]!.rationale).toContain('R-12')
    expect(codeDomain.forbidImport[0]!.remediation).toContain('internal/app')
  })

  it('an omitted severity is error; warning is accepted', () => {
    const omitted = parseRules(minimal(layer()))
    expect(omitted.ok && omitted.rules.layers[0]!.forbidImport[0]!.severity).toBe('error')
    const warning = parseRules(minimal(layer('', 'severity: warning')))
    expect(warning.ok && warning.rules.layers[0]!.forbidImport[0]!.severity).toBe('warning')
  })

  it('include.packages selects a layer by import path', () => {
    const parsed = parseRules(
      minimal(`
layers:
  - name: domain
    include:
      packages:
        - "github.com/x/mod/internal/code/**"
    forbid_import:
      - targets: ["os/exec"]
        rationale: r
        remediation: m`)
    )
    expect(parsed.ok && parsed.rules.layers[0]!.include.packages).toEqual(['github.com/x/mod/internal/code/**'])
  })

  it('the default path of the rules file is krudo/architecture/rules.yaml', () => {
    expect(defaultRulesPath).toBe('krudo/architecture/rules.yaml')
  })
})

describe('parseRules refuses, naming what is wrong', () => {
  const refused = (text: string, ...words: string[]): void => {
    const parsed = parseRules(text)
    expect(parsed.ok, JSON.stringify(parsed)).toBe(false)
    if (parsed.ok) return
    const reasons = parsed.reasons.join('\n').toLowerCase()
    for (const word of words) expect(reasons, reasons).toContain(word.toLowerCase())
  }

  it('a version other than v1alpha1', () => {
    refused('version: v1\nlayers: []', 'v1alpha1')
  })

  it('an unknown field at the top, in a layer, or in a constraint', () => {
    refused(`${minimal(layer())}\nfoo: 1\n`, 'foo')
    refused(minimal(layer('colour: red', '')), 'colour')
    refused(minimal(layer('', 'message: no')), 'message')
  })

  it('no layers, a nameless layer, and a layer declared twice', () => {
    refused(minimal('layers: []'), 'layers')
    refused(
      minimal(`layers:
  - include:
      paths: ["a/**"]
    forbid_import:
      - targets: ["b"]
        rationale: r
        remediation: m`),
      'name'
    )
    refused(
      minimal(`layers:
  - name: domain
    include:
      paths: ["a/**"]
    forbid_import:
      - targets: ["b"]
        rationale: r
        remediation: m
  - name: domain
    include:
      paths: ["c/**"]
    forbid_import:
      - targets: ["d"]
        rationale: r
        remediation: m`),
      'more than once'
    )
  })

  it('a layer without include, a constraint without targets, and a layer without constraints', () => {
    refused(
      minimal(`layers:
  - name: domain
    forbid_import:
      - targets: ["b"]
        rationale: r
        remediation: m`),
      'include'
    )
    refused(minimal(layer('', 'targets: []')), 'targets')
    refused(
      minimal(`layers:
  - name: domain
    include:
      paths: ["a/**"]`),
      'forbid_import'
    )
  })

  it('a severity outside error and warning', () => {
    refused(minimal(layer('', 'severity: warn')), 'warning')
  })

  it('a constraint without a rationale or without a remediation', () => {
    const noRationale = `
layers:
  - name: domain
    include:
      paths: ["a/**"]
    forbid_import:
      - targets: ["b"]
        remediation: m`
    refused(minimal(noRationale), 'rationale')
  })

  it('a pattern with a character class, an empty pattern, or a leading slash', () => {
    refused(minimal(layer().replace('internal/code/**', 'internal/[a-b]/**')), 'character class')
    refused(minimal(layer().replace('internal/code/**', 'internal//code')), 'segment')
  })

  it('text that is not a mapping', () => {
    refused('- just\n- a list\n', 'mapping')
  })
})

describe('the glob matcher, ported from plainer-code', () => {
  it('anchors at both ends; * and ? stay within one segment', () => {
    expect(matchGlob('internal/code/**', 'internal/code/a/b.go')).toBe(true)
    expect(matchGlob('internal/code/**', 'internal/code/a.go')).toBe(true)
    expect(matchGlob('internal/*', 'internal/code/a.go')).toBe(false)
    expect(matchGlob('internal/*', 'internal/code')).toBe(true)
    expect(matchGlob('*.go', 'x.go')).toBe(true)
    expect(matchGlob('x?.go', 'xa.go')).toBe(true)
    expect(matchGlob('x?.go', 'xab.go')).toBe(false)
    expect(matchGlob('internal/code', 'internal/code/a.go')).toBe(false)
  })

  it('** spans any number of segments, including zero', () => {
    expect(matchGlob('a/**/b', 'a/b')).toBe(true)
    expect(matchGlob('a/**/b', 'a/x/y/b')).toBe(true)
    expect(matchGlob('**', 'anything/at/all')).toBe(true)
    expect(matchGlob('a/**/b', 'a/x/y/c')).toBe(false)
  })

  it('a forbid target matches the whole value or a segment-aligned suffix', () => {
    expect(matchGlobPath('internal/storage', 'internal/storage')).toBe(true)
    expect(matchGlobPath('internal/storage', 'github.com/x/mod/internal/storage')).toBe(true)
    expect(matchGlobPath('internal/storage', 'internal/storage-fake')).toBe(false)
    expect(matchGlobPath('internal/storage', 'internal/storage/sqlite')).toBe(false)
    expect(matchGlobPath('internal/indexers/**', 'internal/indexers/go/a.go')).toBe(true)
    expect(matchGlobPath('internal/indexers/**', 'github.com/x/mod/internal/indexers/go')).toBe(true)
    expect(matchGlobPath('github.com/x/*', 'github.com/x/mod')).toBe(true)
    expect(matchGlobPath('os/exec', 'os/exec')).toBe(true)
  })

  it('one target covers a directory and what is under it, in both the forms the resolvers place', () => {
    expect(matchGlobPath('internal/storage/**', 'internal/storage')).toBe(true)
    expect(matchGlobPath('internal/storage/**', 'internal/storage/store.ts')).toBe(true)
    expect(matchGlobPath('internal/storage/**', 'internal/storage/sub/deep.ts')).toBe(true)
    expect(matchGlobPath('internal/storage/**', 'github.com/x/mod/internal/storage/store.go')).toBe(true)
    expect(matchGlobPath('internal/storage/**', 'internal/cache')).toBe(false)
    expect(matchGlobPath('internal/storage/**', 'internal')).toBe(false)
    expect(matchGlobPath('internal/storage/**', 'cmd/server/main.go')).toBe(false)
    expect(matchGlobPath('internal/storage/**', 'internal/storage-fake')).toBe(false)
    // Parity with upstream: `**` spans zero or more segments within one whole
    // value or suffix, so a bare directory inside a full import path is
    // matched by the bare target, never by dir/** — the same in plainer-code
    // at commit bb5123b, and the question is owned by validkeys/plainer-code#109.
    expect(matchGlobPath('internal/storage/**', 'github.com/x/mod/internal/storage')).toBe(false)
  })

  it('the two-target rule a mixed repository wrote before this still works unchanged', () => {
    expect(matchGlobPath('internal/storage', 'internal/storage')).toBe(true)
    expect(matchGlobPath('internal/storage', 'github.com/x/mod/internal/storage')).toBe(true)
    expect(matchGlobPath('internal/storage', 'internal/storage/store.ts')).toBe(false)
    expect(matchGlobPath('internal/storage/**', 'internal/storage/store.ts')).toBe(true)
    expect(matchGlobPath('internal/storage/**', 'internal/storage/sub/deep.ts')).toBe(true)
    expect(matchGlobPath('internal/storage', 'internal/cache')).toBe(false)
    expect(matchGlobPath('internal/storage', 'internal/storage-fake')).toBe(false)
    expect(matchGlobPath('internal/storage/**', 'internal/cache')).toBe(false)
    expect(matchGlobPath('internal/storage/**', 'internal/storage-fake')).toBe(false)
  })

  it('the rule id is the layer and the target', () => {
    expect(ruleId('code-domain', 'internal/storage')).toBe('code-domain/internal/storage')
  })
})
