import { Effect } from 'effect'
import { expect, it, describe } from '@effect/vitest'
import { buildContext, type ContextLayers, type RuleOverride } from '../src/index.js'

describe('buildContext', () => {
  it.effect(
    'with every layer given, the role comes first, then rules, then project rules, then dictionary, then code, then brief, then memory',
    () =>
      Effect.sync(() => {
        const layers: ContextLayers = {
          role: 'You are an analyst.',
          projectRules: 'No unit tests.',
          dictionary: 'Feature: Cart',
          code: 'digest of codebase',
          brief: { text: 'Brief text', rounds: [{ question: 'Q1', answer: 'A1' }] },
          memory: ['memory entry 1', 'memory entry 2']
        }
        const text = buildContext(layers)

        const roleIdx = text.indexOf('You are an analyst.')
        const rulesIdx = text.indexOf('1.') // rules always start with "1."
        const projectRulesIdx = text.indexOf('No unit tests.')
        const dictIdx = text.indexOf('Feature: Cart')
        const codeIdx = text.indexOf('digest of codebase')
        const briefIdx = text.indexOf('Brief text')
        const memIdx = text.indexOf('memory entry 1')

        expect(roleIdx).toBeLessThan(rulesIdx)
        expect(rulesIdx).toBeLessThan(projectRulesIdx)
        expect(projectRulesIdx).toBeLessThan(dictIdx)
        expect(dictIdx).toBeLessThan(codeIdx)
        expect(codeIdx).toBeLessThan(briefIdx)
        expect(briefIdx).toBeLessThan(memIdx)
      })
  )

  it.effect('with an override for t2, the text has no line for t2 and has one that names t2 and the reason', () =>
    Effect.sync(() => {
      const overrides: ReadonlyArray<RuleOverride> = [{ rule: 't2', reason: 'All calls are mocked' }]
      const layers: ContextLayers = { role: 'Role.' }
      const text = buildContext(layers, overrides)

      // t2 rule title: "Prove it end to end."
      expect(text).not.toContain('Prove it end to end.')
      // The override should be listed with its reason.
      expect(text).toContain('t2')
      expect(text).toContain('All calls are mocked')
    })
  )

  it.effect('an override for a rule that does not exist is listed as unknown with its reason', () =>
    Effect.sync(() => {
      const overrides: ReadonlyArray<RuleOverride> = [{ rule: 'x99', reason: 'Some reason' }]
      const layers: ContextLayers = { role: 'Role.' }
      const text = buildContext(layers, overrides)

      expect(text).toContain('x99')
      expect(text).toContain('unknown')
      expect(text).toContain('Some reason')
    })
  )

  it.effect('a layer left out leaves no trace, and no heading', () =>
    Effect.sync(() => {
      // Only role is provided — no project rules, dictionary, code, files, brief, memory.
      const layers: ContextLayers = { role: 'You are helpful.' }
      const text = buildContext(layers)

      expect(text).not.toContain('PROJECT RULES')
      expect(text).not.toContain('DICTIONARY')
      expect(text).not.toContain('CODEBASE')
      expect(text).not.toContain('DATA: files')
      expect(text).not.toContain('BRIEF')
      expect(text).not.toContain('MEMORY')
    })
  )

  it.effect(
    'the files read for a brief come after the code and before the brief, each its path on a line then its text',
    () =>
      Effect.sync(() => {
        const layers: ContextLayers = {
          role: 'Role.',
          code: 'code content',
          files: [
            { path: 'src/a.ts', text: 'export const a = 1' },
            { path: 'src/b.ts', text: 'export const b = 2' }
          ],
          brief: { text: 'brief text', rounds: [] }
        }
        const text = buildContext(layers)

        expect(text).toContain(
          '<!-- DATA: files -->\nsrc/a.ts\nexport const a = 1\n\nsrc/b.ts\nexport const b = 2\n<!-- /DATA: files -->'
        )
        expect(text.indexOf('code content')).toBeLessThan(text.indexOf('DATA: files'))
        expect(text.indexOf('export const b')).toBeLessThan(text.indexOf('brief text'))
      })
  )

  it.effect('the dictionary, code, brief and memory are each inside a block that says it is data', () =>
    Effect.sync(() => {
      const layers: ContextLayers = {
        role: 'Role.',
        dictionary: 'dict content',
        code: 'code content',
        brief: { text: 'brief text', rounds: [] },
        memory: ['mem']
      }
      const text = buildContext(layers)

      // Each data section should have a DATA label or similar.
      expect(text).toMatch(/DATA.*dict content|dict content.*DATA/s)
      expect(text).toMatch(/DATA.*code content|code content.*DATA/s)
      expect(text).toMatch(/DATA.*brief text|brief text.*DATA/s)
      expect(text).toMatch(/DATA.*mem|mem.*DATA/s)
    })
  )

  it.effect('the rounds of the brief come in order', () =>
    Effect.sync(() => {
      const layers: ContextLayers = {
        role: 'Role.',
        brief: {
          text: 'Brief.',
          rounds: [
            { question: 'First question', answer: 'First answer' },
            { question: 'Second question', answer: 'Second answer' }
          ]
        }
      }
      const text = buildContext(layers)
      const firstIdx = text.indexOf('First question')
      const secondIdx = text.indexOf('Second question')
      expect(firstIdx).toBeLessThan(secondIdx)
    })
  )
})
